import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCandidates } from "./release.ts";
import { readNotice } from "./update.ts";
import { debugSettings, logsWhenDebugging } from "./testing/debug-gh.ts";
import { isolateGit, spawnGit, tempDirs } from "./testing/git.ts";
import { spawnAsync } from "./testing/spawn.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const commit = "a".repeat(40);
const pin = (tag: string) => ({ tag, commit });
const tags = ["v0.1.0-engine-core", "v1.2.0", "v1.10.0", "v2.0.0", "v01.3.0", "nightly-202612140600", "nightly-202612141200", "nightly-latest"];

test.each([
  ["a first install takes any stable", undefined, undefined, ["v2.0.0", "v1.10.0", "v1.2.0"], []],
  ["an update stays in its major", pin("v1.2.0"), undefined, ["v1.10.0", "v1.2.0"], ["v2.0.0"]],
  ["asking for stable takes a new major", pin("v1.2.0"), "stable", ["v2.0.0", "v1.10.0", "v1.2.0"], []],
  ["an update never goes back", pin("v1.11.0"), undefined, [], ["v2.0.0"]],
  ["a nightly stays on nightly", pin("nightly-202612141200"), undefined, ["nightly-202612141200"], []],
  ["a switch to nightly", pin("v2.0.0"), "nightly", ["nightly-202612141200", "nightly-202612140600"], []],
  ["a switch back to stable", pin("nightly-202612141200"), "stable", ["v2.0.0", "v1.10.0", "v1.2.0"], []],
] as const)("%s", (_, current, asked, candidates, newerMajors) => {
  expect(releaseCandidates(tags, current, asked)).toEqual({ candidates: [...candidates], newerMajors: [...newerMajors] });
});

async function machine(shell: Record<string, string> = {}) {
  const root = temp.make("release-");
  const engine = join(root, "engine");
  const assets = join(root, "assets");
  mkdirSync(join(engine, "packs/base"), { recursive: true });
  writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ schema: 1, name: "base", summary: "Base." }));
  writeFileSync(join(engine, "package.json"), '{"name":"test"}');
  writeFileSync(join(engine, "hedge"), "exit 1\n");
  const git = (...args: string[]) => spawnGit(engine, ...args);
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("commit", "-qm", "old");
  const old = await git("rev-parse", "HEAD");

  const publish = async (tag: string) => {
    writeFileSync(join(engine, "hedge"), `echo "${tag} $*" > "$HOME/applied"\n`);
    await git("commit", "-qam", tag);
    const sha = await git("rev-parse", "HEAD");
    if (tag.startsWith("nightly")) await git("tag", tag);
    else await git("tag", "-a", tag, "-m", tag);
    const dir = join(assets, tag);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest"), `${tag.startsWith("nightly") ? "nightly" : "stable"} ${tag} ${sha}\n`);
    writeFileSync(join(dir, "manifest.sigstore.json"), "signed");
    return sha;
  };
  const stub = (name: string, body: string) => writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("curl", `file="${assets}/\${6#https://github.com/PostHog/hedge/releases/download/}"
[ ! -f "${root}/offline" ] || { echo "curl: (6) no network" >&2; exit 6; }
[ ! -f "${root}/broken" ] && [ ! -f "$file.broken" ] || { printf 503; exit 0; }
if [ -f "$file" ]; then cp "$file" "$5"; printf 200; else printf 404; fi`);
  stub("gh", `[ ! -f "${root}/old-gh" ] || { echo "unknown flag: --signer-digest" >&2; exit 1; }
[ "$GH_HOST" = github.com ] && grep -qx signed manifest.sigstore.json && echo "$*" > "${root}/verified"`);

  await git("remote", "add", "origin", "https://github.com/PostHog/hedge.git");
  await git("config", `url.${engine}.insteadOf`, "https://github.com/PostHog/hedge.git");
  const profile = join(root, "profile");
  mkdirSync(profile);
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "both", settings: {}, workflows: {} }));
  mkdirSync(join(root, ".config/hedge"), { recursive: true });
  writeFileSync(join(root, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: profile }));

  const updateAt = async (cwd: string, ...args: string[]) => {
    const script = `import { main } from ${JSON.stringify(join(import.meta.dir, "cli.ts"))};
      process.exitCode = await main(${JSON.stringify(["update", ...args])}, { home: Bun.env.HOME, engineRoot: process.cwd(), env: {}, platform: "linux", print: console.log });`;
    const { exitCode, stdout, stderr } = await spawnAsync([process.execPath, "-e", script], { cwd, env: { ...Bun.env, ...shell, HOME: root, PATH: `${root}:${Bun.env.PATH}`, GH_HOST: "enterprise.example.invalid" } });
    return { exitCode, output: stdout + stderr };
  };
  const applied = () => (existsSync(join(root, "applied")) ? readFileSync(join(root, "applied"), "utf8").split(" ")[0] : undefined);
  const start = () => git("checkout", "-q", "--detach", old);
  const update = (...args: string[]) => updateAt(engine, ...args);
  return { root, engine, assets, git, old, publish, update, updateAt, applied, start };
}

test.each(["v1.2.0", "nightly-202612140600"])("installing %s transfers only the signed commit", async (tag) => {
  const { root, engine, git, publish, updateAt, applied } = await machine();
  const client = join(root, "client");
  cpSync(engine, client, { recursive: true });
  await git("commit", "-q", "--allow-empty", "-m", "unreleased ancestor");
  const ancestor = await git("rev-parse", "HEAD");
  const released = await publish(tag);
  const channel = tag.startsWith("v") ? "stable" : "nightly";
  expect(await updateAt(client, "--channel", channel)).toMatchObject({ exitCode: 0 });
  expect(await spawnGit(client, "rev-parse", "HEAD")).toBe(released);
  if (channel === "stable") {
    const annotated = await git("rev-parse", tag);
    await expect(spawnGit(client, "cat-file", "-e", annotated)).rejects.toThrow();
  }
  await expect(spawnGit(client, "cat-file", "-e", ancestor)).rejects.toThrow();
  expect(applied()).toBe(tag);
});

test("a machine that asks for stable installs the signed release, records it, and stays on signed releases", async () => {
  const { root, git, publish, update, applied, start } = await machine();
  const first = await publish("v1.2.0");
  await start();
  expect(await update("--channel", "stable")).toMatchObject({ exitCode: 0, output: expect.stringContaining("signed release v1.2.0") });
  expect(await git("rev-parse", "HEAD")).toBe(first);
  expect(await git("config", "hedge.release")).toBe(`v1.2.0 ${first}`);
  expect(applied()).toBe("v1.2.0");
  const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/release.yml"), "utf8")) as { jobs: { stable: { uses: string } } };
  const signer = workflow.jobs.stable.uses.split("@")[1];
  expect(readFileSync(join(root, "verified"), "utf8").trim()).toBe(
    `attestation verify manifest --repo PostHog/hedge --bundle manifest.sigstore.json --signer-workflow PostHog/hedge/.github/workflows/sign-stable.yml --signer-digest ${signer} --source-ref refs/tags/v1.2.0 --source-digest ${first} --deny-self-hosted-runners`,
  );
  await git("switch", "-q", "main");
  await publish("v2.0.0");
  await git("checkout", "-q", "--detach", first);
  expect(await update()).toMatchObject({ exitCode: 0, output: expect.stringContaining("Hedge v2.0.0 is out") });
  expect(await git("rev-parse", "HEAD")).toBe(first);
  expect(await readNotice(root)).toContain("hedge update --channel stable");
  expect((await update("--channel", "stable")).exitCode).toBe(0);
  expect(await readNotice(root)).toBeUndefined();
});

test("a failed newer major lookup warns without blocking a signed patch", async () => {
  const { git, assets, publish, update, applied } = await machine();
  const first = await publish("v1.2.0");
  const patch = await publish("v1.2.1");
  await publish("v2.0.0");
  writeFileSync(join(assets, "v2.0.0", "manifest.broken"), "");
  await git("checkout", "-q", "--detach", first);
  await git("config", "hedge.release", `v1.2.0 ${first}`);
  expect(await update()).toMatchObject({ exitCode: 0, output: expect.stringContaining("503") });
  expect(await git("rev-parse", "HEAD")).toBe(patch);
  expect(applied()).toBe("v1.2.1");
});

test("an interrupted stable checkout repairs its missing release ref", async () => {
  const { git, publish, update } = await machine();
  const first = await publish("v1.2.0");
  await git("checkout", "-q", "--detach", first);
  await git("config", "hedge.release", `v1.2.0 ${first}`);
  expect((await update()).exitCode).toBe(0);
  expect(await git("rev-parse", "--verify", "refs/hedge/releases/v1.2.0")).toBe(first);
});

test("a tag that waits for its approval does not stop updates and is not announced", async () => {
  const { assets, git, publish, update, start } = await machine();
  const released = await publish("v1.2.0");
  for (const waiting of ["v1.3.0", "v2.0.0"]) {
    await publish(waiting);
    rmSync(join(assets, waiting), { recursive: true });
  }
  await start();
  for (const args of [["--channel", "stable"], []]) {
    const { exitCode, output } = await update(...args);
    expect({ exitCode, announced: output.includes("v2.0.0") }).toEqual({ exitCode: 0, announced: false });
    expect(await git("rev-parse", "HEAD")).toBe(released);
  }
});

test("a machine that did not ask for a channel keeps following main without any check", async () => {
  const { root, git, publish, update } = await machine();
  await publish("v1.2.0");
  await git("commit", "-q", "--allow-empty", "-m", "newer main");
  const newest = await git("rev-parse", "main");
  expect(await update()).toMatchObject({ exitCode: 0, output: expect.stringContaining("follows main") });
  expect(await git("rev-parse", "HEAD")).toBe(newest);
  expect(existsSync(join(root, "verified"))).toBe(false);
});

test.each([
  ["the signature is rejected", "manifest.sigstore.json", () => "forged", "attestation verify failed"],
  ["the signature is missing", "manifest.sigstore.json", () => undefined, "has no signature"],
  ["the manifest names another release", "manifest", (text: string) => text.replace("v1.2.0", "v1.2.1"), "Invalid Hedge release manifest"],
  ["the manifest has more than one line", "manifest", (text: string) => text + text, "Invalid Hedge release manifest"],
  ["the manifest disagrees with the release tag", "manifest", (text: string) => text.replace(/[a-f0-9]{40}/, commit), "Unexpected Hedge release commit"],
])("nothing moves or applies when %s", async (_, name, change, message) => {
  const { assets, git, old, publish, update, applied, start } = await machine();
  await publish("v1.2.0");
  await start();
  const file = join(assets, "v1.2.0", name);
  const changed = change(readFileSync(file, "latin1"));
  if (changed === undefined) rmSync(file);
  else writeFileSync(file, changed);
  expect(await update("--channel", "stable")).toMatchObject({ exitCode: 1, output: expect.stringContaining(message) });
  expect(await git("rev-parse", "HEAD")).toBe(old);
  await expect(git("config", "hedge.release")).rejects.toThrow();
  expect(applied()).toBeUndefined();
});

test.each([["offline", "no network"], ["broken", "GitHub answered 503"]])("when GitHub is %s, the update stops instead of taking an older release", async (state, message) => {
  const { root, git, old, publish, update, start } = await machine();
  await publish("v1.2.0");
  await start();
  writeFileSync(join(root, state), "");
  expect(await update("--channel", "stable")).toMatchObject({ exitCode: 1, output: expect.stringContaining(message) });
  expect(await git("rev-parse", "HEAD")).toBe(old);
});

test("an installed release whose commit changed, or a broken pin, stops the update", async () => {
  const { git, old, publish, update, start } = await machine();
  await publish("v1.2.0");
  await start();
  for (const [saved, message] of [[`v1.2.0 ${commit}`, "its commit changed"], ["", "Invalid local Hedge release pin"], ["main", "Invalid local Hedge release pin"]] as const) {
    await git("config", "hedge.release", saved);
    expect(await update()).toMatchObject({ exitCode: 1, output: expect.stringContaining(message) });
    expect(await git("rev-parse", "HEAD")).toBe(old);
  }
});

test("an engine from another repository cannot take signed releases", async () => {
  const { git, old, publish, update, start } = await machine();
  await publish("v1.2.0");
  await start();
  await git("remote", "set-url", "origin", "https://github.com/example/hedge.git");
  expect(await update("--channel", "stable")).toMatchObject({ exitCode: 1, output: expect.stringContaining("come only from PostHog/hedge") });
  expect(await git("rev-parse", "HEAD")).toBe(old);
});

test("a GitHub CLI without the signer flags stops the update and names the flag", async () => {
  const { root, git, old, publish, update, start } = await machine();
  await publish("v1.2.0");
  await start();
  writeFileSync(join(root, "old-gh"), "");
  expect(await update("--channel", "stable")).toMatchObject({ exitCode: 1, output: expect.stringContaining("unknown flag: --signer-digest") });
  expect(await git("rev-parse", "HEAD")).toBe(old);
});

test.each(debugSettings)("a refused signature names gh's error, not its debug log, when the shell sets %o", async (debug) => {
  const { root, publish, update, start } = await machine(debug);
  await publish("v1.2.0");
  await start();
  writeFileSync(join(root, "old-gh"), "");
  logsWhenDebugging(join(root, "gh"));
  expect((await update("--channel", "stable")).output).toContain("gh attestation verify failed. unknown flag: --signer-digest");
});

test("a machine stopped in the middle of its first signed update stays on signed releases", async () => {
  const { engine, root, git, old, publish, update, start } = await machine();
  const released = await publish("v1.2.0");
  await git("commit", "-q", "--allow-empty", "-m", "newer main");
  await start();
  const hook = join(engine, ".git/hooks/post-checkout");
  mkdirSync(join(engine, ".git/hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ngit config hedge.release > "${root}/pinned"\n`, { mode: 0o755 });
  await update("--channel", "stable");
  expect(readFileSync(join(root, "pinned"), "utf8")).toBe(`v1.2.0 ${released}\n`);
  rmSync(hook);
  await git("checkout", "-q", "--detach", old);
  expect((await update()).exitCode).toBe(0);
  expect(await git("rev-parse", "HEAD")).toBe(released);
});

test("a failed install that changed a tracked file leaves no local changes behind", async () => {
  const { engine, git, old, publish, update, start } = await machine();
  writeFileSync(join(engine, "package.json"), JSON.stringify({ name: "test", scripts: { postinstall: "echo broken > hedge; exit 1" } }));
  await publish("v1.2.0");
  await start();
  expect((await update("--channel", "stable")).exitCode).toBe(1);
  expect(await git("rev-parse", "HEAD")).toBe(old);
  expect(await git("status", "--porcelain")).toBe("");
});

test("a release that cannot be installed restores the earlier engine and pin", async () => {
  const { engine, git, old, publish, update } = await machine();
  const first = await publish("v1.2.0");
  writeFileSync(join(engine, "package.json"), '{"name":"test","dependencies":{"missing":"file:./missing"}}');
  await publish("v1.3.0");
  for (const [from, saved] of [[old, undefined], [first, `v1.2.0 ${first}`]] as const) {
    await git("checkout", "-q", "--detach", from);
    if (saved) await git("config", "hedge.release", saved);
    expect((await update(...(saved ? [] : ["--channel", "stable"]))).exitCode).toBe(1);
    expect(await git("rev-parse", "HEAD")).toBe(from);
    expect(await git("config", "--default", "", "hedge.release")).toBe(saved ?? "");
  }
});

test("hedge update refuses any other channel or argument", async () => {
  const { update } = await machine();
  for (const args of [["--channel"], ["--channel", "main"], ["--channel", "stable", "extra"], ["stable"]])
    expect(await update(...args)).toMatchObject({ exitCode: 2, output: expect.stringContaining("Usage: hedge update") });
});

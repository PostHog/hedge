import { spawnAsync } from "./testing/spawn.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chooseRelease, installRelease } from "./release.ts";
import { isolateGit, spawnGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const legacy = "63f454e6e7136221cce4a87a7448abcde76dbd68\trefs/tags/v0.1.0-engine-core\nbc992b8d07685eda62e5e72fb88db20176960847\trefs/tags/v1.0.0\n";
const commit = "a".repeat(40);
const tags = (...names: string[]) => names.map((tag) => commit + "\trefs/tags/" + tag + "\n").join("");
const available = legacy + tags("v1.2.0", "v1.10.0", "v2.0.0", "nightly-202612141200", "nightly-202612140600");
const pin = (tag: string) => ({ tag, commit });

test("legacy installs take the newest stable, then stay on the same major until an explicit switch", () => {
  expect(() => chooseRelease(legacy)).toThrow("No eligible");
  expect(chooseRelease(available, pin("v1.10.0"), undefined, "v1.2.0").tag).toBe("v1.10.0");
  expect(chooseRelease(available, pin("nightly-202612140600"), undefined, "v1.2.0").tag).toBe("nightly-202612141200");
  expect(chooseRelease(available).tag).toBe("v2.0.0");
  expect(chooseRelease(available, pin("v1.2.0"))).toMatchObject({ tag: "v1.10.0", newMajor: "v2.0.0" });
  expect(chooseRelease(available, pin("v1.2.0"), "stable").tag).toBe("v2.0.0");
  expect(chooseRelease(available, pin("v1.2.0"), "nightly").tag).toBe("nightly-202612141200");
  expect(chooseRelease(available, pin("nightly-202612140600")).tag).toBe("nightly-202612141200");
  expect(chooseRelease(available, pin("nightly-202612140600"), "stable").tag).toBe("v2.0.0");
});

test("a shared profile on an older major cannot undo a local major upgrade", () => {
  expect(chooseRelease(available, pin("v2.0.0"), undefined, "v1.2.0").tag).toBe("v2.0.0");
});

test("missing, ambiguous, moved or older releases cannot replace an installed release", () => {
  for (const list of ["", legacy, tags("v1.1.1"), tags("v1.2.0", "v1.2.0"), tags("v1.2.0").replace(commit, "b".repeat(40))])
    expect(() => chooseRelease(list, pin("v1.2.0"))).toThrow();
  expect(() => chooseRelease(available, pin("nightly-202612141800"))).toThrow();
  for (const ref of ["main", "", "v1.2.0\n", "v1.02.0", "v1.2.0-rc.1", "nightly-202612141200", "v１.2.0", "v1.2.0/other", "v1.2.0".repeat(500)])
    expect(() => chooseRelease(available, undefined, ref)).toThrow();
});

async function fixture(directory = ".local/share/hedge/engine") {
  const root = temp.make("release-");
  const engine = join(root, directory);
  const assets = join(root, "assets");
  mkdirSync(join(engine, "packs/base"), { recursive: true });
  writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ schema: 1, name: "base", summary: "Base." }));
  mkdirSync(assets);
  const git = (...args: string[]) => spawnGit(engine, ...args);
  await git("init", "-q", "-b", "main");
  writeFileSync(join(engine, "hedge"), `echo "$*" > "$HOME/applied"\nexit 0\n`);
  writeFileSync(join(engine, "package.json"), '{"name":"test"}');
  await git("add", ".");
  await git("commit", "-qm", "old");
  const old = await git("rev-parse", "HEAD");
  writeFileSync(join(engine, "hedge"), `echo "$*" > "$HOME/applied"\n`);
  await git("commit", "-qam", "new");
  const sha = await git("rev-parse", "HEAD");
  const bundle = join(assets, "hedge.bundle");
  await git("bundle", "create", bundle, "HEAD");
  await git("checkout", "-q", "--detach", old);
  const digest = createHash("sha256").update(readFileSync(bundle)).digest("hex");
  const manifest = `stable v1.2.3 ${sha} ${digest}\n`;
  const write = (line: string) => writeFileSync(join(assets, "manifest"), line);
  write(manifest);
  const stub = (name: string, body: string) => writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  stub("curl", 'cp "' + assets + '/${2##*/}" "$4"');
  stub("gh", '[ "$3" != --help ] || { echo "--bundle --signer-workflow --signer-digest --source-ref --source-digest --deny-self-hosted-runners"; exit 0; }\necho "$*" > "' + root + '/verify"\ntest -s manifest.sigstore.json');
  await git("tag", "v1.2.3", sha);
  await git("config", `url.${engine}.insteadOf`, "https://github.com/PostHog/hedge.git");
  const env = { ...Bun.env, HOME: root, PATH: root + ":" + Bun.env.PATH };
  const run = () => installRelease(engine, undefined, undefined, env);
  const signature = join(assets, "manifest.sigstore.json");
  writeFileSync(signature, "fixture");
  return { run, root, git, write, manifest, old, sha, signature, bundle, engine, env };
}

test("install binds the workflow, source and bundle to the selected tag before it records a pin", async () => {
  const { run, root, git, sha } = await fixture();
  expect(await run()).toMatchObject({ tag: "v1.2.3", commit: sha });
  const args = readFileSync(join(root, "verify"), "utf8");
  expect(args).toContain("attestation verify manifest --repo PostHog/hedge --bundle manifest.sigstore.json");
  expect(args).toContain("--signer-workflow PostHog/hedge/.github/workflows/sign-stable.yml --signer-digest 2fba9c2c37d023d2397a06e34feef6678cd5c9e5");
  expect(args).toContain("--source-ref refs/heads/main --source-digest " + sha + " --deny-self-hosted-runners");
  expect(await git("rev-parse", "HEAD")).toBe(sha);
  expect(await git("config", "--local", "hedge.release")).toBe("v1.2.3 " + sha);
});

test("official attestations use github.com even when the default host is an enterprise server", async () => {
  const { root, engine, env, sha } = await fixture();
  const gh = join(root, "gh");
  writeFileSync(gh, readFileSync(gh, "utf8").replace("#!/bin/sh", '#!/bin/sh\n[ "$GH_HOST" = github.com ] || exit 1'));
  const release = await installRelease(engine, undefined, undefined, { ...env, GH_HOST: "enterprise.example.invalid" });
  expect(release.commit).toBe(sha);
});

test("a GitHub CLI without signer digest support stops the update before checkout", async () => {
  const { run, root, git, old } = await fixture();
  writeFileSync(join(root, "gh"), "#!/bin/sh\necho --bundle --signer-workflow\n");
  await expect(run()).rejects.toThrow("GitHub CLI lacks --signer-digest");
  expect(await git("rev-parse", "HEAD")).toBe(old);
});

test("malformed or mismatched manifests, rejected attestations and changed bytes leave HEAD unchanged", async () => {
  const { run, git, write, manifest, sha, old, signature, bundle } = await fixture();
  for (const line of ["", manifest.trim(), manifest + manifest, manifest.replace(" ", "  "), manifest.replace("stable", "nightly"), manifest.replace("v1.2.3", "v1.2.4"), manifest.replace(sha, old), manifest + "\0"]) {
    write(line);
    await expect(run()).rejects.toThrow("manifest");
    expect(await git("rev-parse", "HEAD")).toBe(old);
  }
  write(manifest);
  writeFileSync(signature, "");
  await expect(run()).rejects.toThrow("attestation");
  writeFileSync(signature, "fixture");
  writeFileSync(bundle, "changed");
  await expect(run()).rejects.toThrow("checksum");
  expect(await git("rev-parse", "HEAD")).toBe(old);
  await expect(git("config", "--local", "hedge.release")).rejects.toThrow();
});

test("an interrupted pin write restores the earlier checkout and a retry can finish", async () => {
  const { run, root, git, old, sha } = await fixture();
  const lock = join(root, ".local/share/hedge/engine/.git/config.lock");
  writeFileSync(lock, "");
  await expect(run()).rejects.toThrow("git config");
  expect(await git("rev-parse", "HEAD")).toBe(old);
  await Bun.file(lock).delete();
  expect((await run()).commit).toBe(sha);
  expect(await git("rev-parse", "HEAD")).toBe(sha);
});

test("an empty or duplicate local pin cannot turn into a fresh install", async () => {
  const { run, git, old } = await fixture();
  await git("config", "hedge.release", "");
  await expect(run()).rejects.toThrow("Invalid local");
  await git("config", "--add", "hedge.release", "v1.2.0 " + old);
  await expect(run()).rejects.toThrow("Invalid local");
  expect(await git("rev-parse", "HEAD")).toBe(old);
});

async function client(directory?: string) {
  const { git, root, engine, env, manifest, write, sha } = await fixture(directory);
  await git("remote", "add", "origin", "https://github.com/PostHog/hedge.git");
  const profile = join(root, "profile");
  mkdirSync(profile);
  const answers = JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "both", settings: {}, workflows: {} });
  writeFileSync(join(profile, "hedge.json"), answers);
  mkdirSync(join(root, ".config/hedge"), { recursive: true });
  writeFileSync(join(root, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: profile }));
  const cli = (args: string[], cwd = engine, configured?: string) => spawnAsync([process.execPath, "-e", `import { main } from ${JSON.stringify(join(import.meta.dir, "cli.ts"))};
    process.exitCode = await main(${JSON.stringify(args)}, { home: Bun.env.HOME, engineRoot: process.cwd(), env: { HEDGE_ENGINE_DIR: ${JSON.stringify(configured)} }, platform: "linux", print: console.log });`], { cwd, env });
  return { root, engine, cli, git, sha, manifest, write, answers, profile };
}

const customEngine = "old install's engine";

async function installedClient() {
  const instance = await client(customEngine);
  const bin = join(instance.root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hedge"), `#!/bin/sh\n# Hedge\nexec sh '${instance.root}/old install'\\''s engine/hedge' "$@"\n`);
  return instance;
}

test.each(["default", "custom"])("the legacy handoff migrates the %s installation before applying the saved profile", async (kind) => {
  const { root, cli, git, profile, sha } = kind === "default" ? await client() : await installedClient();
  expect(await cli(["apply", "--profile", profile])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("migrated to verified v1.2.3") });
  expect(await git("config", "--local", "hedge.release")).toBe("v1.2.3 " + sha);
  expect(readFileSync(join(root, "applied"), "utf8")).toBe("apply --profile " + profile + "\n");
});

test("a custom engine stops before apply when no signed release is available", async () => {
  const { root, cli, git, profile } = await installedClient();
  const before = await git("rev-parse", "HEAD");
  await git("tag", "-d", "v1.2.3");
  const result = await cli(["apply", "--profile", profile]);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("No eligible");
  expect(await git("rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(root, "applied"))).toBe(false);
});

test.each(["working branch", "other origin", "other profile"])("the legacy handoff skips migration for a different context: %s", async (kind) => {
  const { root, cli, git, profile, answers } = await installedClient();
  if (kind === "working branch") await git("switch", "-q", "-c", "dev");
  if (kind === "other origin") await git("remote", "set-url", "origin", "https://github.com/example/hedge.git");
  const target = kind === "other profile" ? join(root, "other") : profile;
  if (target !== profile) {
    mkdirSync(target);
    writeFileSync(join(target, "hedge.json"), answers);
  }
  const before = await git("rev-parse", "HEAD");
  const result = await cli(["apply", "--profile", target]);
  expect(result.exitCode).toBe(0);
  expect(await git("rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(root, "verify"))).toBe(false);
});

test("an explicitly configured engine can migrate without a launcher", async () => {
  const { engine, cli, git, profile, sha } = await client(customEngine);
  expect((await cli(["apply", "--profile", profile], engine, engine)).exitCode).toBe(0);
  expect(await git("config", "--local", "hedge.release")).toBe("v1.2.3 " + sha);
});

test("apply in an unrelated detached clone does not move it to a release", async () => {
  const { root, cli, git, profile } = await client("dev");
  const before = await git("rev-parse", "HEAD");
  expect((await cli(["apply", "--profile", profile])).exitCode).toBe(0);
  expect(await git("rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(root, "verify"))).toBe(false);
});

test("apply in a linked worktree leaves the installed engine and worktree alone", async () => {
  const { root, cli, git, profile } = await installedClient();
  const worktree = join(root, "worktree");
  await git("worktree", "add", "-q", "--detach", worktree, "HEAD");
  const before = await git("rev-parse", "HEAD");
  expect((await cli(["apply", "--profile", profile], worktree, worktree)).exitCode).toBe(0);
  expect(await spawnGit(worktree, "rev-parse", "HEAD")).toBe(before);
  expect(await git("rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(root, "verify"))).toBe(false);
});

test("the updater refuses main as a channel", async () => {
  const { cli } = await client();
  expect((await cli(["update", "--channel", "main"])).exitCode).toBe(2);
});

test("an unsigned release alone cannot trigger apply through update or the legacy handoff", async () => {
  const { cli, git, root, profile } = await client();
  const before = await git("rev-parse", "HEAD");
  await git("tag", "-d", "v1.2.3");
  await git("tag", "v1.0.0");
  for (const args of [["update"], ["apply", "--profile", profile]]) {
    const result = await cli(args);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("No eligible");
    expect(existsSync(join(root, "applied"))).toBe(false);
    expect(await git("rev-parse", "HEAD")).toBe(before);
  }
});

test("a legacy release profile keeps its major on the first update", async () => {
  const { cli, git, profile, answers, sha } = await client();
  writeFileSync(join(profile, "hedge.json"), answers.replace('"track"', '"release"').replace('"main"', '"v1.0.0"'));
  await git("tag", "v2.0.0", sha);
  expect(await cli(["update"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("verified v1.2.3") });
  expect(await git("config", "hedge.release")).toBe("v1.2.3 " + sha);
});

test("the bootstrap selects the exact tag and refuses unavailable or unsigned versions", async () => {
  const { engine, env, git, sha, old } = await fixture();
  await git("tag", "v1.2.4", sha);
  await git("tag", "v1.0.0", old);
  const run = (...args: string[]) => spawnAsync([process.execPath, join(import.meta.dir, "release.ts"), engine, ...args], { cwd: engine, env });
  for (const ref of ["v1.0.0", "v1.2.2", "v1.2.03", "v1.2.3-rc.1", "v1.2.3\n", ""]) {
    expect((await run(ref)).exitCode).not.toBe(0);
    expect(await git("rev-parse", "HEAD")).toBe(old);
  }
  for (const args of [["--profile-ref"], ["--profile-ref", ""], ["v1.2.3", "v1.2.4"], ["--profile-ref", "v1.2.3", "extra"]]) {
    expect((await run(...args)).exitCode).not.toBe(0);
    expect(await git("rev-parse", "HEAD")).toBe(old);
  }
  expect(await run("v1.2.3")).toMatchObject({ exitCode: 0, stdout: "v1.2.3\n" });
  expect(await git("config", "hedge.release")).toBe("v1.2.3 " + sha);
});

test("an exact tag cannot replace a newer or moved local pin", () => {
  expect(() => chooseRelease(available, pin("v1.10.0"), { exact: "v1.2.0" })).toThrow("older");
  expect(() => chooseRelease(available, { tag: "v1.2.0", commit: "b".repeat(40) }, { exact: "v1.2.0" })).toThrow("changed");
});

test("a bootstrap profile floor admits newer patches but never an unrequested major", async () => {
  const { engine, env, git, sha } = await fixture();
  await git("tag", "v2.0.0", sha);
  const args = [process.execPath, join(import.meta.dir, "release.ts"), engine, "--profile-ref", "v1.0.0"];
  expect(await spawnAsync(args, { cwd: engine, env })).toMatchObject({ exitCode: 0, stdout: "v1.2.3\n" });
});

test("the first stable release requires the dedicated source branch", async () => {
  const { cli, git, sha, root, manifest, write } = await client();
  await git("tag", "-d", "v1.2.3");
  await git("tag", "v1.1.0", sha);
  write(manifest.replace("v1.2.3", "v1.1.0"));
  expect((await cli(["update"])).exitCode).toBe(0);
  expect(readFileSync(join(root, "verify"), "utf8")).toContain("--source-ref refs/heads/first-stable");
});

test("switching channels checks the signer and leaves the shared profile unchanged", async () => {
  const { cli, root, git, sha, answers, profile, write, manifest } = await client();
  expect((await cli(["update"])).exitCode).toBe(0);
  const tag = "nightly-202612140600";
  await git("tag", tag, sha);
  expect((await cli(["update", "--channel", "nightly"])).exitCode).toBe(1);
  expect(await git("config", "hedge.release")).toBe("v1.2.3 " + sha);
  write(manifest.replace("stable v1.2.3", "nightly " + tag));
  expect((await cli(["update", "--channel", "nightly"])).exitCode).toBe(0);
  expect(readFileSync(join(root, "verify"), "utf8")).toContain("sign-nightly.yml");
  expect((await cli(["update"])).stdout).toContain("verified " + tag);
  write(manifest);
  expect((await cli(["update", "--channel", "stable"])).exitCode).toBe(0);
  expect(await git("config", "hedge.release")).toBe("v1.2.3 " + sha);
  expect(readFileSync(join(profile, "hedge.json"), "utf8")).toBe(answers);
});

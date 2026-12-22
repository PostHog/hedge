import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProfileFile } from "./pack/types.ts";
import { isolateGit, servedOnlyThroughWrapper, spawnGit, template, tempDirs } from "./testing/git.ts";
import { spawnAsync } from "./testing/spawn.ts";
import { noticePath, readNotice, update } from "./update.ts";
import { main } from "./cli.ts";
import { spawnRunner, type CommandRunner } from "./adapters/run.ts";
import { engineRoot, fakeMachine, pushedAnswers, scripted } from "./setup/testing.ts";
import { getShHarness } from "./testing/get-sh.ts";
import type { Terminal } from "./setup/terminal.ts";

isolateGit();
const { sandbox } = getShHarness();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const engineRemotes = new Map<string, (target: string) => Promise<string>>();

function engineRemote(tags: string[]) {
  const key = tags.join(" ");
  const built = engineRemotes.get(key) ?? template(async (dir) => {
    await spawnGit(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "engine" }));
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    mkdirSync(join(dir, "templates/profile"), { recursive: true });
    copyFileSync(join(engineRoot, "templates/profile/install.sh"), join(dir, "templates/profile/install.sh"));
    mkdirSync(join(dir, "packs/base"), { recursive: true });
    writeFileSync(join(dir, "packs/base/pack.json"), JSON.stringify({ schema: 1, name: "base", summary: "Base." }));
    writeFileSync(join(dir, "hedge"), `[ "$1" = apply ] || { echo "$@" > "$HOME/asked"; exit 64; }\ncat "$(dirname "$0")/VERSION" > "$HOME/applied"\n[ ! -f "$HOME/apply.sh" ] || exec sh "$HOME/apply.sh" "$@"\n`);
    for (const tag of tags) {
      writeFileSync(join(dir, "VERSION"), tag);
      await spawnGit(dir, "add", ".");
      await spawnGit(dir, "commit", "-q", "-m", tag);
      await spawnGit(dir, "tag", tag);
    }
    writeFileSync(join(dir, "VERSION"), "main");
    await spawnGit(dir, "commit", "-q", "-am", "main");
  });
  engineRemotes.set(key, built);
  return built(temp.make("engine-remote-"));
}

async function engineCheckout(remote: string, ref: string) {
  const dir = temp.make("engine-");
  await spawnGit(dir, "init", "-q");
  await spawnGit(dir, "remote", "add", "origin", remote);
  await spawnGit(dir, "fetch", "-q", "--depth", "1", "origin", ref);
  await spawnGit(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
  return dir;
}

async function onGithub(engineDir: string, slug: string, remote: string) {
  const url = `https://github.com/${slug}.git`;
  await spawnGit(engineDir, "remote", "set-url", "origin", url);
  await spawnGit(engineDir, "config", `url.${remote}.insteadOf`, url);
  return url;
}

async function pinSavedBySetup(engineDir: string) {
  const home = temp.make("home-");
  const box = fakeMachine(home);
  const io = scripted(["", ""]);
  const code = await main(["setup", "--plan", "claude"], { home, engineRoot: engineDir, platform: "linux", print: io.terminal.print, terminal: io.terminal, apply: async () => 0, setup: { machine: box.machine, clock: box.clock, doctor: async () => 0, env: { DO_NOT_TRACK: "1" }, timeZone: "UTC" } });
  if (code !== 0) throw new Error(`hedge setup failed:\n${io.output()}`);
  return (await pushedAnswers(home)).engine;
}

const originOf = async (engineDir: string) => (await spawnGit(engineDir, "config", "--get", "remote.origin.url")).trim();

async function releaseWithDependency(remote: string, version: string) {
  mkdirSync(join(remote, "dep"));
  writeFileSync(join(remote, "dep", "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
  writeFileSync(join(remote, "dep", "says"), "dep 1.0.0\n");
  writeFileSync(join(remote, "hedge"), `[ "$1" = apply ] || exit 64\nengine=$(dirname "$0")\n{ cat "$engine/VERSION" && echo && cat "$engine/node_modules/dep/says"; } > "$HOME/applied"\n`);
  writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", dependencies: { dep: "file:./dep" } }));
  expect((await spawnAsync([process.execPath, "install"], { cwd: remote })).exitCode).toBe(0);
  writeFileSync(join(remote, "VERSION"), version);
  await spawnGit(remote, "add", ".");
  await spawnGit(remote, "commit", "-q", "-m", version);
  await spawnGit(remote, "tag", version);
}

async function profileBehindItsRemote() {
  const profileRemote = temp.make("profile-remote-");
  await spawnGit(profileRemote, "init", "-q", "-b", "main");
  writeFileSync(join(profileRemote, "hedge.json"), "{}\n");
  await spawnGit(profileRemote, "add", ".");
  await spawnGit(profileRemote, "commit", "-q", "-m", "start");
  const profileDir = temp.make("profile-");
  await spawnGit(profileDir, "clone", "-q", profileRemote, ".");
  writeFileSync(join(profileRemote, "hedge.json"), '{"plan":"claude"}\n');
  await spawnGit(profileRemote, "commit", "-q", "-am", "answers");
  return { profileRemote, profileDir };
}

async function run(engineDir: string, engine: ProfileFile["engine"], profileDir = temp.make("profile-"), home = temp.make("home-")) {
  const lines: string[] = [];
  let applied = 0;
  let appliedProfile: string | undefined;
  const runApply = async () => {
    applied++;
    const answers = join(profileDir, "hedge.json");
    appliedProfile = existsSync(answers) ? readFileSync(answers, "utf8") : undefined;
    return 0;
  };
  const code = await update({ home, engineDir, profileDir, engine, print: (line) => lines.push(line), runApply });
  return { code, home, applied, appliedProfile, output: lines.join("\n"), version: await Bun.file(join(engineDir, "VERSION")).text() };
}

test("a scheduled update holds the engine through apply, then releases it", async () => {
  const remote = await engineRemote(["v0.1.0"]);
  const engineDir = await engineCheckout(remote, "v0.1.0");
  const engine = { repo: remote, ref: "main", channel: "track" } as const;
  const home = temp.make("home-");
  const profileDir = temp.make("profile-");
  const code = await update({
    home, engineDir, profileDir, engine, print: () => {},
    runApply: async () => {
      const nested = await cliUpdate(engineDir, engine, home, ["--channel", "stable"]);
      expect(nested.code).toBe(1);
      expect(nested.output).toContain("Another Hedge operation");
      return 0;
    },
  });
  expect(code).toBe(0);
  expect((await run(engineDir, engine)).code).toBe(0);
});

test("a signed machine does not send other machines to the old release channel during setup", async () => {
  const engineDir = await engineCheckout(await engineRemote(["v0.1.0"]), "v0.1.0");
  const commit = await spawnGit(engineDir, "rev-parse", "HEAD");
  await spawnGit(engineDir, "update-ref", "refs/hedge/releases/v0.1.0", commit);
  await spawnGit(engineDir, "config", "hedge.release", `v0.1.0 ${commit}`);
  expect(await pinSavedBySetup(engineDir)).toEqual({ repo: "PostHog/hedge", ref: "main", channel: "track" });
});

async function updateOnMac(engineRoot: string, profile?: object | string) {
  const home = temp.make("home-");
  if (profile !== undefined) {
    const profileDir = temp.make("profile-");
    writeFileSync(join(profileDir, "hedge.json"), typeof profile === "string" ? profile : JSON.stringify(profile));
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", profileDir }));
  }
  const lines: string[] = [];
  const code = await main(["update"], { home, engineRoot, platform: "darwin", env: {}, print: (line) => lines.push(line) });
  return { code, output: lines.join("\n") };
}

async function cliUpdate(engineDir: string, engine: ProfileFile["engine"], home = temp.make("home-"), args: string[] = [], terminal?: Terminal) {
  const profileDir = temp.make("profile-");
  writeFileSync(join(profileDir, "hedge.json"), JSON.stringify({ schema: 1, engine, sources: [], packs: [], plan: "both", settings: {}, workflows: {} }));
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", profileDir }));
  const lines: string[] = [];
  const code = await main(["update", ...args], { home, engineRoot: engineDir, platform: "linux", env: {}, print: (line) => lines.push(line), ...(terminal ? { terminal } : {}) });
  return { code, output: lines.join("\n"), applied: existsSync(join(home, "applied")), version: await Bun.file(join(engineDir, "VERSION")).text() };
}

describe("hedge update", () => {
  test("asks the pack upgrade through the new engine only when a person is at the terminal, and fails the update when the answer fails", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engine = { repo: remote, ref: "v0.1.0", channel: "release" } as const;
    const quiet = temp.make("home-");
    expect((await cliUpdate(await engineCheckout(remote, "v0.1.0"), engine, quiet)).code).toBe(0);
    expect(existsSync(join(quiet, "asked"))).toBe(false);
    const home = temp.make("home-");
    const asked = await cliUpdate(await engineCheckout(remote, "v0.1.0"), engine, home, [], scripted([]).terminal);
    expect(asked).toMatchObject({ code: 64, applied: true, version: "v0.1.1" });
    expect(readFileSync(join(home, "asked"), "utf8")).toBe("packs --upgrade\n");
  });
  test.each([["--help", 0], ["-h", 0], ["--dry-run", 2], ["--help --dry-run", 2]])("hedge update %s prints the usage, exits %d, and neither moves the engine nor applies", async (flags, exitCode) => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const head = await spawnGit(engineDir, "rev-parse", "HEAD");
    const newer = await spawnGit(remote, "rev-parse", "v0.1.1^{commit}");

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, undefined, flags.split(" "));

    expect(result).toMatchObject({ code: exitCode, applied: false, version: "v0.1.0" });
    expect(result.output).toContain("Usage: hedge update");
    expect(await spawnGit(engineDir, "rev-parse", "HEAD")).toBe(head);
    await expect(spawnGit(engineDir, "cat-file", "-e", newer)).rejects.toThrow();
  });

  test.each(["PostHog/fleet-engine", "Silthus/fleet-engine", "https://github.com/PostHog/fleet-engine"])("keeps the Hedge origin when the profile still names %s, this engine's repository from before the rename", async (repo) => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const hedge = await onGithub(engineDir, "PostHog/hedge", remote);

    const result = await run(engineDir, { repo, ref: "v0.1.0", channel: "release" });

    expect(result.code).toBe(0);
    expect(result.version).toBe("v0.1.1");
    expect(await originOf(engineDir)).toBe(hedge);
  });

  test.each(["only a fleet launcher", "a folder named hedge", "a link named hedge that leads nowhere"])("refuses a release whose commit has no hedge launcher file, with %s, before the checkout moves, and records nothing and leaves the update notice", async (kind) => {
    const remote = await engineRemote(["v0.1.0"]);
    const old = temp.make("old-");
    await spawnGit(old, "clone", "-q", remote, ".");
    await spawnGit(old, "mv", "hedge", "fleet");
    if (kind === "a folder named hedge") mkdirSync(join(old, "hedge")), writeFileSync(join(old, "hedge/README"), "not a launcher\n"), await spawnGit(old, "add", "hedge");
    if (kind === "a link named hedge that leads nowhere") symlinkSync("missing-launcher", join(old, "hedge")), await spawnGit(old, "add", "hedge");
    writeFileSync(join(old, "VERSION"), "v0.1.2");
    await spawnGit(old, "commit", "-q", "-am", "only the Fleet launcher");
    await spawnGit(old, "tag", "v0.1.2");
    const engineDir = await engineCheckout(old, "v0.1.0");
    const head = await spawnGit(engineDir, "rev-parse", "HEAD");
    const engineBefore = await triageEngineLine(engineDir);
    const home = temp.make("home-");
    mkdirSync(dirname(noticePath(home)), { recursive: true });
    writeFileSync(noticePath(home), JSON.stringify({ newMajor: "v9.0.0" }) + "\n");

    const result = await cliUpdate(engineDir, { repo: old, ref: "v0.1.0", channel: "release" }, home);

    expect(await readNotice(home)).toContain("Hedge v9.0.0 is out.");
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge update: v0.1.2 has no hedge launcher, so it is an engine from before the rename. The engine stays where it is.");
    expect(await spawnGit(engineDir, "rev-parse", "HEAD")).toBe(head);
    expect(result.version).toBe("v0.1.0");
    expect(existsSync(join(engineDir, "hedge"))).toBe(true);
    expect(await triageEngineLine(engineDir)).toBe(engineBefore);
    expect(result.applied).toBe(false);
  });

  test("follows a fork that the profile names, such as Acme/fleet-engine, away from the Hedge origin", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const fork = temp.make("fork-");
    await spawnGit(fork, "clone", "-q", remote, ".");
    writeFileSync(join(fork, "VERSION"), "v0.1.3");
    await spawnGit(fork, "commit", "-q", "-am", "fork release");
    await spawnGit(fork, "tag", "v0.1.3");
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await onGithub(engineDir, "PostHog/hedge", remote);
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");

    const result = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(result.output).toContain("The engine now comes from Acme/fleet-engine.");
    expect(result.code).toBe(0);
    expect(result.version).toBe("v0.1.3");
    expect(await originOf(engineDir)).toBe("https://github.com/Acme/fleet-engine.git");
  });

  async function hedgeReleaseWithOlderFork() {
    const remote = await engineRemote(["v0.1.0", "v0.1.5"]);
    const fork = temp.make("fork-");
    await spawnGit(fork, "clone", "-q", await engineRemote(["v0.1.0"]), ".");
    writeFileSync(join(fork, "VERSION"), "fork v0.1.2");
    await spawnGit(fork, "commit", "-q", "-am", "fork release");
    await spawnGit(fork, "tag", "v0.1.2");
    const engineDir = await engineCheckout(remote, "v0.1.5");
    await spawnGit(engineDir, "fetch", "-q", "--tags", "origin");
    await onGithub(engineDir, "PostHog/hedge", remote);
    return { engineDir, fork };
  }

  test("follows a fork whose newest release is older than the Hedge release it ran", async () => {
    const { engineDir, fork } = await hedgeReleaseWithOlderFork();
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");

    const result = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(result.output).toContain("The engine now comes from Acme/fleet-engine.");
    expect(result.code).toBe(0);
    expect(result.version).toBe("fork v0.1.2");
  });

  test("after the fork cannot be fetched, keeps the Hedge origin, and the next update still moves to the fork's release", async () => {
    const { engineDir, fork } = await hedgeReleaseWithOlderFork();
    const hedge = await originOf(engineDir);
    await spawnGit(engineDir, "config", `url.${join(fork, "gone")}.insteadOf`, "https://github.com/Acme/fleet-engine.git");

    const failed = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(failed).toMatchObject({ code: 1, version: "v0.1.5" });
    expect(await originOf(engineDir)).toBe(hedge);

    await spawnGit(engineDir, "config", "--remove-section", `url.${join(fork, "gone")}`);
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");
    const retried = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(retried).toMatchObject({ code: 0, version: "fork v0.1.2" });
    expect(await originOf(engineDir)).toBe("https://github.com/Acme/fleet-engine.git");
  });

  test("after the fork's packages do not install, keeps the Hedge origin, and the next update moves to the fork's fixed release", async () => {
    const { engineDir, fork } = await hedgeReleaseWithOlderFork();
    const hedge = await originOf(engineDir);
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");
    const forkRelease = async (version: string, packageJson: object) => {
      writeFileSync(join(fork, "package.json"), JSON.stringify(packageJson));
      writeFileSync(join(fork, "VERSION"), `fork ${version}`);
      await spawnGit(fork, "commit", "-q", "-am", version);
      await spawnGit(fork, "tag", version);
    };
    await forkRelease("v0.1.3", { name: "engine", dependencies: { missing: "file:./missing" } });

    const failed = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(failed).toMatchObject({ code: 1, version: "v0.1.5", output: expect.stringContaining("so the update was rolled back") });
    expect(await originOf(engineDir)).toBe(hedge);

    await forkRelease("v0.1.4", { name: "engine" });
    const retried = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(retried).toMatchObject({ code: 0, version: "fork v0.1.4" });
    expect(await originOf(engineDir)).toBe("https://github.com/Acme/fleet-engine.git");
  });

  test("leaves a tag the user made with the name of the release it moves to on the user's commit, and hedge setup saves that release as the engine pin", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const users = await spawnGit(engineDir, "rev-parse", "HEAD");
    await spawnGit(engineDir, "tag", "v0.1.1");

    const result = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });
    const again = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });

    expect(result).toMatchObject({ code: 0, version: "v0.1.1" });
    expect(await spawnGit(engineDir, "rev-parse", "refs/tags/v0.1.1")).toBe(users);
    expect(await pinSavedBySetup(engineDir)).toEqual({ repo: "PostHog/hedge", ref: "v0.1.1", channel: "release" });
    expect(again.output).toContain("Engine is at v0.1.1.");
  });

  test("after a fork's release with the same version does not install, hedge setup still saves the release that stays installed", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await onGithub(engineDir, "PostHog/hedge", remote);
    expect(await run(engineDir, { repo: "PostHog/hedge", ref: "v0.1.0", channel: "release" })).toMatchObject({ code: 0, version: "v0.1.1" });
    const fork = temp.make("fork-");
    await spawnGit(fork, "clone", "-q", remote, ".");
    writeFileSync(join(fork, "package.json"), JSON.stringify({ name: "engine", dependencies: { missing: "file:./missing" } }));
    writeFileSync(join(fork, "VERSION"), "fork v0.1.1");
    await spawnGit(fork, "commit", "-q", "-am", "fork v0.1.1");
    await spawnGit(fork, "tag", "-f", "v0.1.1");
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");

    const failed = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(failed).toMatchObject({ code: 1, version: "v0.1.1", output: expect.stringContaining("so the update was rolled back") });
    expect(await pinSavedBySetup(engineDir)).toEqual({ repo: "PostHog/hedge", ref: "v0.1.1", channel: "release" });
  });

  test("after a ref lock stops hedge update from recording the release, the next update records it, and hedge setup saves that release as the engine pin", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const lock = join(engineDir, ".git/refs/hedge/releases/v0.1.1.lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "");

    const failed = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });

    expect(failed).toMatchObject({ code: 1, applied: 0, version: "v0.1.1", output: expect.stringMatching(/could not record that release: .*\. Run hedge update again to finish the update\.$/) });
    rmSync(lock);
    const retried = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });

    expect(retried).toMatchObject({ code: 0, applied: 1, version: "v0.1.1" });
    expect(await pinSavedBySetup(engineDir)).toEqual({ repo: "PostHog/hedge", ref: "v0.1.1", channel: "release" });
  });

  test("after hedge update cannot save the fork as the engine's origin, the next update saves it before it reports success", async () => {
    const { engineDir, fork } = await hedgeReleaseWithOlderFork();
    const hedge = await originOf(engineDir);
    await spawnGit(engineDir, "config", `url.${fork}.insteadOf`, "https://github.com/Acme/fleet-engine.git");
    const lock = join(engineDir, ".git/config.lock");
    writeFileSync(lock, "");

    const failed = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(failed).toMatchObject({ code: 1, version: "fork v0.1.2", output: expect.stringMatching(/the engine's packages are installed, but could not point the engine at .*\. Run hedge update again to finish the update\.$/) });
    expect(await originOf(engineDir)).toBe(hedge);
    rmSync(lock);
    const retried = await run(engineDir, { repo: "Acme/fleet-engine", ref: "v0.1.0", channel: "release" });

    expect(retried).toMatchObject({ code: 0, version: "fork v0.1.2" });
    expect(await originOf(engineDir)).toBe("https://github.com/Acme/fleet-engine.git");
  });

  async function withFetchRightAfterHedgesFetch<T>(competing: string, work: () => Promise<T>) {
    const realGit = Bun.which("git")!;
    const bin = temp.make("bin-");
    writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = -C ] && [ "$3" = fetch ] && mkdir "${bin}/raced" 2>/dev/null; then "${realGit}" "$@"; status=$?; "${realGit}" -C "$2" fetch -q origin ${competing}; exit $status; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      return await work();
    } finally {
      process.env.PATH = path;
    }
  }

  test("a fetch that lands right after the release fetch, before hedge update reads it, does not change the release that hedge update installs, and hedge setup saves that release as the engine pin", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");

    const result = await withFetchRightAfterHedgesFetch("main", () => run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }));

    expect(await spawnGit(engineDir, "rev-parse", "FETCH_HEAD^{commit}")).toBe(await spawnGit(remote, "rev-parse", "main^{commit}"));
    expect(result).toMatchObject({ code: 0, version: "v0.1.1" });
    expect(await pinSavedBySetup(engineDir)).toEqual({ repo: "PostHog/hedge", ref: "v0.1.1", channel: "release" });
  });

  test("on the track channel, a fetch that lands right after the fetch of main, before hedge update reads it, does not change the commit that hedge update installs", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");

    const result = await withFetchRightAfterHedgesFetch("v0.1.0", () => run(engineDir, { repo: remote, ref: "main", channel: "track" }));

    expect(await spawnGit(engineDir, "rev-parse", "FETCH_HEAD^{commit}")).toBe(await spawnGit(remote, "rev-parse", "v0.1.0^{commit}"));
    expect(result).toMatchObject({ code: 0, version: "main" });
  });

  test("a second update stops during fetch, triage names the fetched release, and a retry can update", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const original = await spawnGit(remote, "rev-parse", "v0.1.1^{commit}");
    const realGit = Bun.which("git")!;
    const bin = temp.make("bin-");
    const fetched = join(bin, "fetched");
    const resume = join(bin, "resume");
    await spawnAsync(["mkfifo", fetched, resume]);
    const held = [openSync(fetched, constants.O_RDWR), openSync(resume, constants.O_RDWR)];
    writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = -C ] && [ "$3" = fetch ] && mkdir "${bin}/paused" 2>/dev/null; then "${realGit}" "$@"; status=$?; echo > "${fetched}"; read _ < "${resume}"; exit $status; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const first = run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });
    try {
      expect((await spawnAsync(["head", "-n", "1", fetched], { signal: AbortSignal.timeout(3_000) })).exitCode).toBe(0);
      writeFileSync(join(remote, "VERSION"), "v0.1.1 retagged");
      await spawnGit(remote, "commit", "-q", "-am", "v0.1.1 retagged");
      await spawnGit(remote, "tag", "-f", "v0.1.1");

      const second = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });
      expect(second).toMatchObject({ code: 1, output: expect.stringContaining("Another Hedge operation") });
      expect(await spawnGit(engineDir, "rev-parse", "HEAD")).toBe(await spawnGit(remote, "rev-parse", "v0.1.0^{commit}"));

      writeSync(held[1]!, "\n");
      expect(await first).toMatchObject({ code: 0, version: "v0.1.1" });
    } finally {
      process.env.PATH = path;
      writeSync(held[1]!, "\n");
      await first.catch(() => undefined);
      held.forEach((fd) => closeSync(fd));
    }
    expect(await spawnGit(engineDir, "rev-parse", "HEAD")).toBe(original);
    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.1");
    await spawnGit(remote, "tag", "-f", "v0.1.1", original);
    await spawnGit(remote, "tag", "v0.1.2");
    const retry = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });
    expect(retry).toMatchObject({ code: 0, applied: 1, version: "v0.1.1 retagged" });
    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.2");
  });

  async function triageEngineLine(engineDir: string) {
    const io = scripted([]);
    const capture: CommandRunner = async (command, options) => (command[0] === "git" && command[2] === engineDir ? spawnRunner(command, options) : { code: 1, stdout: "", stderr: "not found" });
    const code = await main(["triage", "--print"], { home: temp.make("home-"), engineRoot: engineDir, platform: "linux", env: {}, print: io.terminal.print, terminal: io.terminal, capture, hostname: () => "box", run: async () => 0 });
    expect(code).toBe(0);
    return io.output().split("\n").find((line) => line.startsWith("- Engine: "));
  }

  test("hedge triage --print names the release that hedge update installed", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    expect(await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" })).toMatchObject({ code: 0, version: "v0.1.1" });

    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.1");
  });

  test("hedge triage --print marks the release that hedge update installed as -dirty when the engine checkout has local changes", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    expect(await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" })).toMatchObject({ code: 0, version: "v0.1.1" });
    writeFileSync(join(engineDir, "VERSION"), "patched");

    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.1-dirty");
  });

  test("hedge triage --print names an engine without a Hedge release ref by git describe, with its -dirty marker", async () => {
    const engineDir = await engineCheckout(await engineRemote(["v0.1.0"]), "v0.1.0");
    await spawnGit(engineDir, "tag", "v0.1.0");
    writeFileSync(join(engineDir, "VERSION"), "patched");

    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.0-dirty");
  });

  test("keeps a tag the user made in the engine checkout when it moves to a newer release", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await spawnGit(engineDir, "tag", "my-notes");

    const result = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });

    expect(result).toMatchObject({ code: 0, version: "v0.1.1" });
    expect(await spawnGit(engineDir, "tag", "--list", "my-notes")).toBe("my-notes");
  });

  test("moves the release channel to the newest tag of its major and reports a new major", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1", "v0.2.0", "v1.0.0"]);
    const result = await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "v0.1.0", channel: "release" });
    expect(result).toMatchObject({ code: 0, applied: 1 });
    expect(result.version).toBe("v0.2.0");
    expect(result.output).toContain("Hedge v1.0.0 is out. It is a new major version, so this update stays on v0.");
    expect(await readNotice(result.home)).toStartWith("Hedge v1.0.0 is out.");
  });

  test("clears the notice when no new major exists", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1"]);
    const result = await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "v0.1.0", channel: "release" });
    expect(result.version).toBe("v0.1.1");
    expect(existsSync(noticePath(result.home))).toBe(false);
  });

  test("moves the track channel to main", async () => {
    const remote = await engineRemote(["v0.1.0", "v1.0.0"]);
    const result = await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "main", channel: "track" });
    expect(result.version).toBe("main");
    expect(result.applied).toBe(1);
  });

  test("fast-forwards the profile before it applies", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const { profileDir } = await profileBehindItsRemote();
    await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "v0.1.0", channel: "release" }, profileDir);
    expect(await Bun.file(join(profileDir, "hedge.json")).text()).toBe('{"plan":"claude"}\n');
  });

  test.each([
    ["the SSH command the machine sets, such as the gitssh wrapper of a Coder devbox", "inherited"],
    ["the SSH command the machine's Git config sets, as Hedge sets it for cron on a Coder devbox", "git-config"],
  ] as const)("fast-forwards the profile through %s", async (_, route) => {
    const remote = await engineRemote(["v0.1.0"]);
    const { profileRemote, profileDir } = await profileBehindItsRemote();
    const served = await servedOnlyThroughWrapper(profileRemote, temp.make("ssh-"), route);
    try {
      await spawnGit(profileDir, "remote", "set-url", "origin", served.url);
      const result = await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "v0.1.0", channel: "release" }, profileDir);
      expect(result).toMatchObject({ code: 0, appliedProfile: '{"plan":"claude"}\n' });
    } finally {
      served.restore();
    }
  });

  test("applies the last profile but fails when the profile does not fast-forward", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const profileRemote = temp.make("profile-remote-");
    await spawnGit(profileRemote, "init", "-q", "-b", "main");
    writeFileSync(join(profileRemote, "hedge.json"), "{}\n");
    await spawnGit(profileRemote, "add", ".");
    await spawnGit(profileRemote, "commit", "-q", "-m", "start");
    const profileDir = temp.make("profile-");
    await spawnGit(profileDir, "clone", "-q", profileRemote, ".");
    writeFileSync(join(profileRemote, "hedge.json"), '{"plan":"claude"}\n');
    await spawnGit(profileRemote, "commit", "-q", "-am", "answers");
    writeFileSync(join(profileDir, "hedge.json"), '{"plan":"local"}\n');
    await spawnGit(profileDir, "commit", "-q", "-am", "local answers");
    const result = await run(await engineCheckout(remote, "v0.1.0"), { repo: remote, ref: "v0.1.0", channel: "release" }, profileDir);
    expect(result).toMatchObject({ code: 1, appliedProfile: '{"plan":"local"}\n', output: expect.stringContaining("your profile did not fast-forward") });
  });

  test("does not apply when the engine cannot be fetched", async () => {
    const engineDir = await engineCheckout(await engineRemote(["v0.1.0"]), "v0.1.0");
    await spawnGit(engineDir, "remote", "set-url", "origin", join(temp.make(), "gone"));
    const result = await run(engineDir, { repo: "gone", ref: "v0.1.0", channel: "release" });
    expect(result).toMatchObject({ code: 1, applied: 0 });
    expect(result.output).toContain("could not fetch the engine");
  });

  test("refuses an engine checkout with local changes", async () => {
    const engineDir = await engineCheckout(await engineRemote(["v0.1.0", "v0.1.1"]), "v0.1.0");
    writeFileSync(join(engineDir, "VERSION"), "patched");
    const result = await run(engineDir, { repo: "unused", ref: "v0.1.0", channel: "release" });
    expect(result).toMatchObject({ code: 1, applied: 0, output: expect.stringContaining("has local changes") });
    expect(result.version).toBe("patched");
  });

  test("follows the profile's engine repository", async () => {
    const original = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(original, "v0.1.0");
    const moved = temp.make("engine-moved-");
    await spawnGit(moved, "clone", "-q", original, ".");
    writeFileSync(join(moved, "VERSION"), "v0.2.0");
    await spawnGit(moved, "commit", "-q", "-am", "v0.2.0");
    await spawnGit(moved, "tag", "v0.2.0");
    const result = await run(engineDir, { repo: moved, ref: "v0.1.0", channel: "release" });
    expect(result.output).toContain(`The engine now comes from ${moved}.`);
    expect(result.version).toBe("v0.2.0");
  });

  test("keeps a token in the profile's engine URL out of its messages when it follows that repository", async () => {
    const original = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(original, "v0.1.0");
    const moved = temp.make("engine-moved-");
    await spawnGit(moved, "clone", "-q", original, ".");
    writeFileSync(join(moved, "VERSION"), "v0.2.0");
    await spawnGit(moved, "commit", "-q", "-am", "v0.2.0");
    await spawnGit(moved, "tag", "v0.2.0");
    const withToken = "https://hedge:s3cret-token@git.example.invalid/engine.git";
    await spawnGit(engineDir, "config", `url.${moved}.insteadOf`, withToken);
    const result = await run(engineDir, { repo: withToken, ref: "v0.1.0", channel: "release" });
    expect(result.version).toBe("v0.2.0");
    expect(result.output).toContain("The engine now comes from https://git.example.invalid/engine.git.");
    expect(result.output).not.toContain("s3cret-token");
  });

  test("never moves an engine that is not on a release back to one", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const result = await run(await engineCheckout(remote, "main"), { repo: remote, ref: "v0.1.0", channel: "release" });
    expect(result).toMatchObject({ code: 0, applied: 1, output: expect.stringContaining("is not a release, so hedge update does not move it back. Set engine.channel to track to follow main, or run get.sh --ref v0.1.0.") });
    expect(result.version).toBe("main");
  });

  const fleetsOwn = "fleet's own\n";
  const stateUnder = (home: string) => () => readdirSync(join(home, ".local/state"), { recursive: true, withFileTypes: true }).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return `${path} ${entry.isSymbolicLink() ? `-> ${readlinkSync(path)}` : entry.isFile() ? readFileSync(path, "utf8") : "folder"}`;
  }).sort();

  const applyThatWritesState = `[ "$1" = apply ] || exit 64
for folder in .local .local/state .local/state/hedge; do
  [ ! -L "$HOME/$folder" ] || exit 1
  [ ! -e "$HOME/$folder" ] || [ -d "$HOME/$folder" ] || exit 1
done
mkdir -p "$HOME/.local/state/hedge" || exit 1
cat "$(dirname "$0")/VERSION" > "$HOME/.local/state/hedge/state.json" || exit 1
cat "$(dirname "$0")/VERSION" > "$HOME/applied"
`;

  async function releaseThatReadsState(remote: string, version: string, scripts?: Record<string, string>) {
    writeFileSync(join(remote, "hedge"), applyThatWritesState);
    if (scripts) writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", scripts }));
    writeFileSync(join(remote, "VERSION"), version);
    await spawnGit(remote, "add", ".");
    await spawnGit(remote, "commit", "-q", "-m", version);
    await spawnGit(remote, "tag", version);
  }

  const stateFolderCases: Array<[string, (home: string) => string]> = [
    ["links into Fleet's, and Fleet's notice is a file", (home) => {
      writeFileSync(join(home, ".local/state/fleet/update.json"), fleetsOwn);
      symlinkSync(join(home, ".local/state/fleet"), join(home, ".local/state/hedge"));
      return join(home, ".local/state/hedge");
    }],
    ["links into Fleet's, and Fleet's notice links out of that folder", (home) => {
      symlinkSync(join(temp.make("outside-"), "notice.json"), join(home, ".local/state/fleet/update.json"));
      symlinkSync(join(home, ".local/state/fleet"), join(home, ".local/state/hedge"));
      return join(home, ".local/state/hedge");
    }],
    ["is a file", (home) => {
      writeFileSync(join(home, ".local/state/hedge"), "not a folder\n");
      return join(home, ".local/state/hedge");
    }],
    ["is a real folder behind a link at .local/state", (home) => {
      const elsewhere = join(temp.make("state-elsewhere-"), "state");
      renameSync(join(home, ".local/state"), elsewhere);
      mkdirSync(join(elsewhere, "hedge"));
      symlinkSync(elsewhere, join(home, ".local/state"));
      return join(home, ".local/state");
    }],
  ];

  test.each(stateFolderCases)("refuses before the engine moves when Hedge's state folder %s, which the new engine's apply cannot read, and exits 1, applies nothing and writes no file in Fleet's state", async (_kind, arrange) => {
    const remote = await engineRemote(["v0.1.0", "v1.0.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await releaseThatReadsState(remote, "v0.1.1");
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/fleet"), { recursive: true });
    const notReal = arrange(home);
    const state = stateUnder(home);
    const before = state();

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result).toMatchObject({ code: 1, applied: false, version: "v0.1.0" });
    expect(result.output).toContain(`hedge update: Parent is not a real directory: ${notReal}. hedge apply keeps its state in ${join(home, ".local/state/hedge")}`);
    expect(result.output).toContain("so hedge update changed nothing.");
    expect(state()).toEqual(before);
  });

  test("updates and applies through a release whose apply reads Hedge's state folder when that folder is absent", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await releaseThatReadsState(remote, "v0.1.1");

    const home = temp.make("home-");

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result).toMatchObject({ code: 0, applied: true, version: "v0.1.1" });
    expect(readFileSync(join(home, ".local/state/hedge/state.json"), "utf8")).toBe("v0.1.1");
  });

  const swaps: Array<[string, (home: string, other: string) => string]> = [
    ["Hedge's state folder with a link to another folder", (home, other) => `rm -rf '${home}/.local/state/hedge' && ln -s '${other}' '${home}/.local/state/hedge'`],
    [".local/state with a link to another folder that holds a hedge folder", (home, other) => `mkdir -p '${other}/hedge' && rm -rf '${home}/.local/state' && ln -s '${other}' '${home}/.local/state'`],
  ];

  test.each(swaps)("skips the update notice with a warning when something replaces %s after the early check, leaves that folder's update.json as it was, and goes on to record the release", async (_kind, swap) => {
    const remote = await engineRemote(["v0.1.0", "v1.0.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const home = temp.make("home-");
    const other = temp.make("other-");
    writeFileSync(join(other, "update.json"), fleetsOwn);
    mkdirSync(join(other, "hedge"));
    writeFileSync(join(other, "hedge/update.json"), fleetsOwn);
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    await releaseThatReadsState(remote, "v0.1.1", { postinstall: swap(home, other) });

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result.version).toBe("v0.1.1");
    expect(result.output).toContain(`hedge update: warning: could not save the new major notice in ${noticePath(home)}, so hedge doctor may name the wrong release: Parent is not a real directory: `);
    expect([readFileSync(join(other, "update.json"), "utf8"), readFileSync(join(other, "hedge/update.json"), "utf8")]).toEqual([fleetsOwn, fleetsOwn]);
    expect(await triageEngineLine(engineDir)).toBe("- Engine: v0.1.1");
  });

  const noticeCases: Array<[string, string[], (home: string, outside: string) => string]> = [
    ["Hedge's state folder is real but its update.json links to Fleet's notice", ["v0.1.0", "v0.1.1", "v1.0.0"], (home) => {
      writeFileSync(join(home, ".local/state/fleet/update.json"), fleetsOwn);
      mkdirSync(join(home, ".local/state/hedge"));
      symlinkSync(join(home, ".local/state/fleet/update.json"), noticePath(home));
      return `${noticePath(home)} is in a Fleet path from before the rename, so Hedge does not write there.`;
    }],
    ["Hedge's state folder is real but its update.json links to an absent notice in Fleet's state", ["v0.1.0", "v0.1.1", "v1.0.0"], (home) => {
      mkdirSync(join(home, ".local/state/hedge"));
      symlinkSync(join(home, ".local/state/fleet/update.json"), noticePath(home));
      return `${noticePath(home)} is a link, so Hedge does not write the update notice there.`;
    }],
    ["Hedge's state folder is real but its update.json links out of it", ["v0.1.0", "v0.1.1"], (home, outside) => {
      mkdirSync(join(home, ".local/state/hedge"));
      symlinkSync(outside, noticePath(home));
      return `${noticePath(home)} is a link, so Hedge does not write the update notice there.`;
    }],
  ];

  test.each(noticeCases)("skips the update notice with a warning when %s, and hedge update still moves the engine, applies and exits 0, and writes no file in Fleet's state", async (_kind, tags, arrange) => {
    const remote = await engineRemote(tags);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    const home = temp.make("home-");
    const outside = join(temp.make("outside-"), "notice.json");
    writeFileSync(outside, fleetsOwn);
    mkdirSync(join(home, ".local/state/fleet"), { recursive: true });
    const reason = arrange(home, outside);
    const state = stateUnder(home);
    const before = state();

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result).toMatchObject({ code: 0, applied: true, version: "v0.1.1" });
    expect(result.output).toContain(`hedge update: warning: could not ${tags.includes("v1.0.0") ? "save" : "clear"} the new major notice in ${noticePath(home)}, so hedge doctor may name the wrong release: `);
    expect(result.output).toContain(reason);
    expect(state()).toEqual(before);
    expect(readFileSync(outside, "utf8")).toBe(fleetsOwn);
  });

  test("warns when it cannot write the update notice, and still installs the packages, applies and exits 0", async () => {
    const remote = await engineRemote(["v0.1.0", "v0.1.1", "v1.0.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await releaseWithDependency(remote, "v0.2.0");
    const home = temp.make("home-");
    mkdirSync(noticePath(home), { recursive: true });

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result).toMatchObject({ code: 0, version: "v0.2.0" });
    expect(existsSync(join(engineDir, "node_modules", "dep", "package.json"))).toBe(true);
    expect(readFileSync(join(home, "applied"), "utf8")).toBe("v0.2.0\ndep 1.0.0\n");
    expect(result.output).toContain(`hedge update: warning: could not save the new major notice in ${noticePath(home)}, so hedge doctor may name the wrong release:`);
  });

  test("leaves the update notice as it was when the new engine's packages do not install and the update rolls back", async () => {
    const remote = await engineRemote(["v0.1.0", "v1.0.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await spawnGit(remote, "checkout", "-q", "v0.1.0");
    writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", dependencies: { missing: "file:./missing" } }));
    writeFileSync(join(remote, "VERSION"), "v0.2.0");
    await spawnGit(remote, "commit", "-q", "-am", "v0.2.0");
    await spawnGit(remote, "tag", "v0.2.0");
    const home = temp.make("home-");
    mkdirSync(dirname(noticePath(home)), { recursive: true });
    writeFileSync(noticePath(home), JSON.stringify({ newMajor: "v9.0.0" }) + "\n");

    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);

    expect(result).toMatchObject({ code: 1, applied: false, version: "v0.1.0" });
    expect(result.output).toContain("so the update was rolled back");
    expect(await readNotice(home)).toContain("Hedge v9.0.0 is out.");
  });

  test("installs the packages the new engine needs before it applies, so the new engine's apply uses them", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    await releaseWithDependency(remote, "v0.2.0");
    const home = temp.make("home-");
    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" }, home);
    expect(result).toMatchObject({ code: 0, applied: true, version: "v0.2.0" });
    expect(readFileSync(join(home, "applied"), "utf8")).toBe("v0.2.0\ndep 1.0.0\n");
    expect(await spawnGit(engineDir, "status", "--porcelain")).toBe("");
  });

  test("stops before apply when the engine's packages do not install", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", dependencies: { missing: "file:./missing" } }));
    writeFileSync(join(remote, "VERSION"), "v0.2.0");
    await spawnGit(remote, "commit", "-q", "-am", "v0.2.0");
    await spawnGit(remote, "tag", "v0.2.0");
    const before = await spawnGit(engineDir, "rev-parse", "HEAD");
    const result = await run(engineDir, { repo: remote, ref: "v0.1.0", channel: "release" });
    expect(result).toMatchObject({ code: 1, applied: 0, version: "v0.1.0" });
    expect(await spawnGit(engineDir, "rev-parse", "HEAD")).toBe(before);
    expect(result.output).toContain(`could not install the engine's packages in ${engineDir}, so the update was rolled back. The engine stays at ${before.slice(0, 7)}.\n`);
  });

  test("an update that cannot repair the engine names get.sh, on a Mac as on Linux", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", dependencies: { missing: "file:./missing" } }));
    await spawnGit(remote, "commit", "-q", "-am", "v0.1.1");
    await spawnGit(remote, "tag", "v0.1.1");
    const engineDir = await engineCheckout(remote, "v0.1.1");
    writeFileSync(join(remote, "VERSION"), "v0.2.0");
    await spawnGit(remote, "commit", "-q", "-am", "v0.2.0");
    await spawnGit(remote, "tag", "v0.2.0");
    const onMac = await updateOnMac(engineDir, { schema: 1, engine: { repo: remote, ref: "v0.1.1", channel: "release" }, sources: [], packs: [], plan: "both", settings: {}, workflows: {} });
    expect(onMac.code).toBe(1);
    const stays = (await spawnGit(engineDir, "rev-parse", "HEAD")).slice(0, 7);
    expect(onMac.output).toContain(`so the update was rolled back. The engine stays at ${stays}. Its packages did not install either, so run get.sh again to repair it.\n`);
    const onLinux = await run(engineDir, { repo: remote, ref: "v0.1.1", channel: "release" });
    expect(onLinux.code).toBe(1);
    expect(onLinux.output).toContain(`so the update was rolled back. The engine stays at ${stays}. Its packages did not install either, so run get.sh again to repair it.\n`);
  });

  test("puts back the old engine's packages when the new engine's install fails halfway, and hedge update does not apply", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const release = async (version: string, dep: string, scripts?: Record<string, string>) => {
      mkdirSync(join(remote, "dep"), { recursive: true });
      writeFileSync(join(remote, "dep", "package.json"), JSON.stringify({ name: "dep", version: dep }));
      writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", dependencies: { dep: "file:./dep" }, ...(scripts ? { scripts } : {}) }));
      expect((await spawnAsync([process.execPath, "install", "--ignore-scripts"], { cwd: remote })).exitCode).toBe(0);
      writeFileSync(join(remote, "VERSION"), version);
      await spawnGit(remote, "add", ".");
      await spawnGit(remote, "commit", "-q", "-m", version);
      await spawnGit(remote, "tag", version);
    };
    await release("v0.1.1", "1.0.0");
    await release("v0.2.0", "2.0.0", { postinstall: "exit 1" });
    const engineDir = await engineCheckout(remote, "v0.1.1");
    expect((await spawnAsync([process.execPath, "install", "--frozen-lockfile", "--production"], { cwd: engineDir })).exitCode).toBe(0);
    const installed = () => JSON.parse(readFileSync(join(engineDir, "node_modules", "dep", "package.json"), "utf8")).version;
    expect(installed()).toBe("1.0.0");
    const result = await cliUpdate(engineDir, { repo: remote, ref: "v0.1.1", channel: "release" });
    expect(result).toMatchObject({ code: 1, applied: false, version: "v0.1.1", output: expect.stringContaining("so the update was rolled back") });
    expect(installed()).toBe("1.0.0");
  });

  test("stops before apply when the track checkout fails", async () => {
    const remote = await engineRemote(["v0.1.0"]);
    const engineDir = await engineCheckout(remote, "v0.1.0");
    writeFileSync(join(engineDir, ".git", "index.lock"), "");
    const result = await run(engineDir, { repo: remote, ref: "main", channel: "track" });
    expect(result).toMatchObject({ code: 1, applied: 0, output: expect.stringContaining("could not check out main") });
    expect(result.version).toBe("v0.1.0");
  });
});

describe("what changed in Hedge", () => {
  const changelog = (...entries: string[]) => `# Changelog\n\n## Unreleased\n\n${entries.join("\n")}`;
  const entry = (title: string, ...bullets: string[]) => `### ${title}\n\n${bullets.map((bullet) => `- ${bullet}\n`).join("")}\n`;
  const reviewLevel = entry("A review level sets how far the review loop goes", "`hedge proof level` prints the review level.");
  const mergeCard = entry("A merge card asks once", "The merge hook checks a merge card first.");
  const pushWaits = entry("A push waits for its review round", "The guard holds the push.");

  async function commitChangelog(remote: string, text: string) {
    writeFileSync(join(remote, "CHANGELOG.md"), text);
    await spawnGit(remote, "add", "CHANGELOG.md");
    await spawnGit(remote, "commit", "-q", "-m", "changelog");
  }

  async function engineOn(text: string) {
    const remote = await engineRemote(["v0.1.0"]);
    await commitChangelog(remote, text);
    return { remote, engineDir: await engineCheckout(remote, "main"), home: temp.make("home-") };
  }

  const updateTrack = (engineDir: string, remote: string, home: string) => run(engineDir, { repo: remote, ref: "main", channel: "track" }, undefined, home);

  const startSession = async (engineDir: string, home: string, source = "startup", env: Record<string, string> = {}) => {
    const { whatsNewHook } = await import("../packs/base/hooks/whats-new.ts");
    const result = await whatsNewHook(engineDir, env)("claude", async () => JSON.stringify({ session_id: "s1", source }), home);
    return result.stdout ? (JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }).hookSpecificOutput : undefined;
  };

  test("hedge update prints the headings of the changelog entries that the new engine adds", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));

    const result = await updateTrack(engineDir, remote, home);

    expect(result.code).toBe(0);
    expect(result.output).toContain("What changed in Hedge:\n- A merge card asks once");
    expect(result.output).not.toContain("A review level");
  });

  test("every new session names a pending pack upgrade, and says to ask only in a thread the person writes in, until the profile answers it", async () => {
    const home = temp.make("home-");
    const profileDir = join(home, "profile");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    mkdirSync(profileDir);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir }));
    const saveProfile = (extra: Record<string, unknown>) => writeFileSync(join(profileDir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: ["pull-requests"], plan: "claude", settings: {}, workflows: {}, ...extra }));
    saveProfile({});
    for (const _ of [1, 2]) {
      const said = (await startSession(engineRoot, home))?.additionalContext ?? "";
      expect(said).toContain("A pack upgrade waits for the person's answer: it turns on Orchestration, Communication and Guards, and asks about Memory apart.");
      expect(said).toContain("Ask it only in a thread the person writes in, never in a scheduled or delegated session.");
      expect(said).toContain("hedge packs --upgrade");
    }
    saveProfile({ catalog: 1 });
    const afterFirst = (await startSession(engineRoot, home))?.additionalContext ?? "";
    expect(afterFirst).toContain("A pack upgrade waits for the person's answer: it turns on Guards.");
    expect(afterFirst).not.toContain("Memory");
    saveProfile({ catalog: 2 });
    expect((await startSession(engineRoot, home))?.additionalContext ?? "").not.toContain("pack upgrade");
  });

  test("after hedge update, the next new session tells the agent what changed, once", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    expect(await startSession(engineDir, home)).toBeUndefined();
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));
    await updateTrack(engineDir, remote, home);

    const context = await startSession(engineDir, home);

    expect(context?.hookEventName).toBe("SessionStart");
    expect(context?.additionalContext).toContain("- A merge card asks once");
    expect(context?.additionalContext).toContain(join(engineDir, "CHANGELOG.md"));
    expect(context?.additionalContext).not.toContain("A review level");
    expect(await startSession(engineDir, home)).toBeUndefined();
  });

  test("the first session on a machine starts the list and names nothing, and hedge update leaves the list alone", async () => {
    const { remote, engineDir, home } = await engineOn(changelog());
    await commitChangelog(remote, changelog(reviewLevel));
    await updateTrack(engineDir, remote, home);

    expect(existsSync(join(home, ".local/state/hedge/announced-changelog.md"))).toBe(false);
    expect(await startSession(engineDir, home)).toBeUndefined();
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));
    await updateTrack(engineDir, remote, home);
    const context = (await startSession(engineDir, home))?.additionalContext;
    expect(context).toContain("- A merge card asks once");
    expect(context).not.toContain("A review level");
  });

  test("Hedge's own headless agent runs leave what changed for the next session a person starts", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    await startSession(engineDir, home);
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));
    await updateTrack(engineDir, remote, home);

    expect(await startSession(engineDir, home, "startup", { HEDGE_HEADLESS: "1" })).toBeUndefined();
    expect((await startSession(engineDir, home))?.additionalContext).toContain("- A merge card asks once");
  });

  test("with a linked state folder, hedge update changes nothing and a session writes no changelog through the link", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    const elsewhere = temp.make("fleet-state-");
    mkdirSync(join(home, ".local/state"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".local/state/hedge"));
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));

    const result = await updateTrack(engineDir, remote, home);
    const session = await startSession(engineDir, home);

    expect(result.code).toBe(1);
    expect(result.output).toContain("so hedge update changed nothing");
    expect(readFileSync(join(engineDir, "CHANGELOG.md"), "utf8")).not.toContain("A merge card asks once");
    expect(session).toBeUndefined();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a linked announced changelog is neither read nor written", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    const fleetCopy = join(temp.make("fleet-state-"), "announced-changelog.md");
    writeFileSync(fleetCopy, changelog(mergeCard, reviewLevel));
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    symlinkSync(fleetCopy, join(home, ".local/state/hedge/announced-changelog.md"));
    await commitChangelog(remote, changelog(pushWaits, reviewLevel));

    expect((await updateTrack(engineDir, remote, home)).code).toBe(0);
    expect(await startSession(engineDir, home)).toBeUndefined();
    expect(readFileSync(fleetCopy, "utf8")).toBe(changelog(mergeCard, reviewLevel));
  });

  test("hedge update prints the entries of the commit it installed, even when another run moves the engine during the package install", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    await spawnGit(remote, "checkout", "-q", "-b", "other");
    await commitChangelog(remote, changelog(pushWaits, reviewLevel));
    await spawnGit(remote, "checkout", "-q", "main");
    writeFileSync(join(remote, "package.json"), JSON.stringify({ name: "engine", scripts: { postinstall: "git fetch -q origin other && git checkout -q --detach FETCH_HEAD" } }));
    await spawnGit(remote, "add", "package.json");
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));

    const result = await updateTrack(engineDir, remote, home);

    expect(result.output).toContain("What changed in Hedge:\n- A merge card asks once");
    expect(result.output).not.toContain("A push waits");
  });

  test("on the release channel, hedge update prints the headings that the newer release adds", async () => {
    const { remote, home } = await engineOn(changelog(reviewLevel));
    await spawnGit(remote, "tag", "v0.1.1");
    const engineDir = await engineCheckout(remote, "v0.1.1");
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));
    await spawnGit(remote, "tag", "v0.1.2");

    const result = await run(engineDir, { repo: remote, ref: "v0.1.1", channel: "release" }, undefined, home);

    expect(result.output).toContain("Engine is at v0.1.2.\nWhat changed in Hedge:\n- A merge card asks once");
    expect(result.output).not.toContain("A review level");
  });

  test("a folder where the announced changelog belongs keeps the session quiet and leaves no temporary file behind", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    const state = join(home, ".local/state/hedge");
    mkdirSync(join(state, "announced-changelog.md"), { recursive: true });
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));

    expect((await updateTrack(engineDir, remote, home)).code).toBe(0);
    expect(await startSession(engineDir, home)).toBeUndefined();
    expect(readdirSync(state).sort()).toEqual(["announced-changelog.md"]);
  });

  test("a resumed or compacted session, or a start without a known source, leaves what changed for the next new session, and a fork or a clear is a new one", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    await startSession(engineDir, home);
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));
    await updateTrack(engineDir, remote, home);

    expect(await startSession(engineDir, home, "resume")).toBeUndefined();
    expect(await startSession(engineDir, home, "compact")).toBeUndefined();
    expect(await startSession(engineDir, home, "")).toBeUndefined();
    expect(await startSession(engineDir, home, 42 as unknown as string)).toBeUndefined();
    expect(await startSession(engineDir, home, "a later kind of start")).toBeUndefined();
    expect((await startSession(engineDir, home, "fork"))?.additionalContext).toContain("- A merge card asks once");
    await commitChangelog(remote, changelog(pushWaits, mergeCard, reviewLevel));
    await updateTrack(engineDir, remote, home);
    expect((await startSession(engineDir, home, "clear"))?.additionalContext).toContain("- A push waits for its review round");
  });

  test("changes from two updates before the next session reach that session together", async () => {
    const { remote, engineDir, home } = await engineOn(changelog());
    expect(await startSession(engineDir, home)).toBeUndefined();
    await commitChangelog(remote, changelog(reviewLevel));
    await updateTrack(engineDir, remote, home);
    await commitChangelog(remote, changelog(mergeCard, reviewLevel));

    const second = await updateTrack(engineDir, remote, home);

    expect(second.output).toContain("What changed in Hedge:\n- A merge card asks once");
    expect(second.output).not.toContain("A review level");
    expect((await startSession(engineDir, home))?.additionalContext).toContain("- A merge card asks once\n- A review level sets how far the review loop goes");
  });

  test("an entry that a release moves under its version, or that grows, is not new, and a repeated heading in a new release is", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel, pushWaits));
    const grown = entry("A review level sets how far the review loop goes", "`hedge proof level` prints the review level.", "Low runs one read.");
    await commitChangelog(remote, `# Changelog\n\n## Unreleased\n\n${pushWaits}\n## v0.2.0\n\n${grown}${pushWaits}`);

    const result = await updateTrack(engineDir, remote, home);

    expect(result.output).toContain("What changed in Hedge:\n- A push waits for its review round");
    expect(result.output).not.toContain("A review level");
  });

  test("a fresh engine and an update without a new entry leave the session quiet", async () => {
    const { remote, engineDir, home } = await engineOn(changelog(reviewLevel));
    expect(await startSession(engineDir, home)).toBeUndefined();
    writeFileSync(join(remote, "VERSION"), "newer");
    await spawnGit(remote, "commit", "-q", "-am", "no changelog entry");

    const result = await updateTrack(engineDir, remote, home);

    expect(result).toMatchObject({ code: 0, version: "newer" });
    expect(result.output).not.toContain("What changed in Hedge");
    expect(await startSession(engineDir, home)).toBeUndefined();
  });
});

describe("hedge update with a profile in a Fleet path", () => {
  const pulledAboutMe = "Only the pulled answers say this.\n";
  async function machine(withCopy: boolean) {
    const home = temp.make("home-");
    const remote = await engineRemote(["v0.1.0"]);
    const profileRemote = temp.make("profile-remote-");
    await spawnGit(profileRemote, "init", "-q", "-b", "main");
    writeFileSync(join(profileRemote, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: remote, ref: "v0.1.0", channel: "release" }, sources: [], packs: [], plan: "both", settings: {}, workflows: {} }));
    await spawnGit(profileRemote, "add", ".");
    await spawnGit(profileRemote, "commit", "-q", "-m", "start");
    const old = join(home, ".local/share/fleet/profile");
    const copy = join(home, ".local/share/hedge/profile");
    for (const dir of withCopy ? [old, copy] : [old]) mkdirSync(dir, { recursive: true }), await spawnGit(dir, "clone", "-q", profileRemote, ".");
    writeFileSync(join(profileRemote, "about-me.md"), pulledAboutMe);
    await spawnGit(profileRemote, "add", ".");
    await spawnGit(profileRemote, "commit", "-q", "-m", "newer answers");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: old }));
    const box = sandbox("Linux");
    writeFileSync(join(home, "apply.sh"), `exec env -i HOME="$HOME" PATH="${box.bin}" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "${process.execPath}" "${join(engineRoot, "src/cli.ts")}" "$@"\n`);
    const read = (name: string) => (existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim() : undefined);
    const head = async (dir: string) => (await spawnAsync(["git", "-C", dir, "rev-parse", "HEAD"])).stdout.trim();
    const lines: string[] = [];
    const code = await main(["update"], { home, engineRoot: await engineCheckout(remote, "v0.1.0"), platform: "linux", env: {}, print: (line) => lines.push(line) });
    return { code, output: lines.join("\n"), old: await head(old), copy: withCopy ? await head(copy) : undefined, newest: await head(profileRemote), applied: read("applied"), rules: read(".claude/rules/hedge.md") };
  }

  test("pulls the Hedge copy, and the real apply installs the managed file that only the pulled answers have, exits 0, and leaves the old profile as it was", async () => {
    const result = await machine(true);
    expect(result.code).toBe(0);
    expect(result.rules).toContain(pulledAboutMe.trim());
    expect(result.copy).toBe(result.newest);
    expect(result.old).not.toBe(result.newest);
  });

  test("refuses before it pulls when the profile has no Hedge copy", async () => {
    const result = await machine(false);
    expect(result.code).toBe(1);
    expect(result.output).toContain("is in a Fleet path from before the rename, so Hedge does not use it.");
    expect(result.applied).toBeUndefined();
    expect(result.rules).toBeUndefined();
    expect(result.old).not.toBe(result.newest);
  });
});

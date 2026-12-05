import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { filesAdapter } from "../reconciler/apply.ts";
import { isolateGit, spawnGit, template, tempDirs } from "../testing/git.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoRoot = join(import.meta.dir, "../..");

const machineTemplates = new Map<string, (target: string) => Promise<string>>();

function machineTemplate(profileFields: Record<string, unknown>, enginePacks: string[]) {
  const key = JSON.stringify([profileFields, enginePacks]);
  const built = machineTemplates.get(key) ?? template(async (root) => {
    const engine = join(root, "engine");
    for (const pack of ["base", ...enginePacks]) cpSync(join(repoRoot, "packs", pack), join(engine, "packs", pack), { recursive: true });
    cpSync(join(import.meta.dir, "fixtures/placed"), join(engine, "packs/placed"), { recursive: true });
    const home = join(root, "home");
    mkdirSync(home);
    const remote = join(home, "remote.git");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", remote);
    const profile = join(home, "profile");
    await spawnGit(home, "clone", "-q", remote, profile);
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["placed"], plan: "claude", settings: {}, workflows: {}, ...profileFields }, null, 2) + "\n");
    await spawnGit(profile, "add", "hedge.json");
    await spawnGit(profile, "commit", "-q", "-m", "Start");
    await spawnGit(profile, "push", "-q", "-u", "origin", "main");
  });
  machineTemplates.set(key, built);
  return built;
}

async function hedgeMachine(profileFields: Record<string, unknown> = {}, machineFields: Record<string, unknown> = {}, enginePacks: string[] = [], env: Record<string, string> = {}) {
  const root = await machineTemplate(profileFields, enginePacks)(temp.make("hub-machine-"));
  const engine = join(root, "engine");
  const home = join(root, "home");
  const remote = join(home, "remote.git");
  const profile = join(home, "profile");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: profile, ...machineFields }));
  const hedge = async (args: string[], host = "hub-1", platform: NodeJS.Platform = "linux") => {
    const lines: string[] = [];
    const code = await main(args, { home, engineRoot: engine, platform, env, print: (line) => lines.push(line), run: async () => 0, adapters: () => [filesAdapter], hostname: () => host });
    return { code, output: lines.join("\n") };
  };

  return {
    home,
    remote,
    profile,
    hedge,
    changeRemote: async (fields: Record<string, unknown>) => {
      const clone = temp.make("other-clone-");
      await spawnGit(clone, "clone", "-q", remote, "profile");
      const file = join(clone, "profile/hedge.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...fields }, null, 2) + "\n");
      await spawnGit(join(clone, "profile"), "commit", "-qam", "Change on another machine");
      await spawnGit(join(clone, "profile"), "push", "-q");
    },
    machineFile: () => JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")),
    pushed: async () => JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json")),
  };
}


const hubless = "Note: Your profile lists devboxes but names no hub, so this machine leaves out 1 item that runs on the hub. Run hedge hub here on the machine that should be the hub.";

const coderWorkspace = (name: string) => ({ CODER: "true", CODER_AGENT_URL: "https://coder.example.com", CODER_WORKSPACE_NAME: name });

describe("hedge hub here", () => {
  test("in a Coder workspace, names the hub by the SSH name coder config-ssh gives it, so every machine reaches it by that name", async () => {
    const { home, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["coder.hedge-node-1"] }, {}, [], coderWorkspace("hedge-hub"));
    const named = await hedge(["hub", "here"], "hedge-hub");
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, coder.hedge-hub, on Linux, in your profile and pushed it.");
    expect(await pushed()).toMatchObject({ hub: "coder.hedge-hub", systems: { "coder.hedge-hub": "linux" } });
    expect(machineFile()).toMatchObject({ name: "coder.hedge-hub", role: "hub" });
  });

  test("in a Coder workspace from the box pool, keeps the box's own name", async () => {
    const { hedge } = await hedgeMachine({}, {}, [], coderWorkspace("box-a1b2"));
    expect((await hedge(["hub", "status"], "box-a1b2")).output).toStartWith("This machine: box-a1b2,");
  });

  test("names this machine the hub in the profile, pushes it, and the hub's items run here", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 2, output: "hedge run: placed/placed-worker does not run here: your profile names no hub. Run hedge hub here on the machine that should be the hub." });
    const before = await hedge(["doctor"]);
    expect(before.output).toContain(hubless);

    const named = await hedge(["hub", "here"]);
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, hub-1, on Linux, in your profile and pushed it.");
    expect(named.output).toContain("This machine has it now. Your other machines pick it up at their next hedge update.");
    expect(await pushed()).toMatchObject({ hub: "hub-1", devboxes: ["node-2"] });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(await spawnGit(profile, "status", "--porcelain")).toBe("");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });

    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 0, output: "placed-worker ran" });
    expect((await hedge(["doctor"])).output).not.toContain("names no hub");
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: hub-1, the hub.\nThe hub: hub-1." });
  });

  test("on a Mac, records the hub's system beside its name, and keeps what the profile records for other machines", async () => {
    const { home, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"], systems: { "node-2": "linux" } });
    const named = await hedge(["hub", "here", "my-mac"], "my-mac", "darwin");
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, my-mac, on macOS, in your profile and pushed it.");
    expect(await pushed()).toMatchObject({ hub: "my-mac", systems: { "node-2": "linux", "my-mac": "darwin" } });
    expect(machineFile()).toMatchObject({ name: "my-mac", role: "hub" });
  });

  test("takes the SSH name the other nodes use when the host name differs", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine();
    expect((await hedge(["hub", "here", "my-hub"], "ip-10-0-0-1")).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
    expect(machineFile()).toMatchObject({ name: "my-hub", role: "hub" });
  });

  test("refuses a name that is not an SSH host name, and changes nothing", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine();
    expect(await hedge(["hub", "here", "not a host"])).toEqual({ code: 2, output: "hedge hub: usage: hedge hub here [<ssh name>] [--branch <branch>] [--repo <owner/name>] [--from <ssh name>], hedge hub place <ssh name>, or hedge hub status" });
    expect(await hedge(["hub"])).toEqual({ code: 2, output: "hedge hub: usage: hedge hub here [<ssh name>] [--branch <branch>] [--repo <owner/name>] [--from <ssh name>], hedge hub place <ssh name>, or hedge hub status" });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
  });

  test("with --branch, places the hub when the profile tracks that branch", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const named = await hedge(["hub", "here", "my-hub", "--branch", "main"]);
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, my-hub, on Linux, in your profile and pushed it.");
    expect((await pushed()).hub).toBe("my-hub");
    expect(machineFile()).toMatchObject({ name: "my-hub", role: "hub" });
  });

  test("with --branch, refuses a profile that tracks another branch, says how to switch, and changes nothing", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "push", "-q", "origin", "main:team");
    const saved = machineFile();
    expect(await hedge(["hub", "here", "my-hub", "--branch", "team"])).toEqual({ code: 1, output: `✗ ${profile} tracks main on origin, not team on origin, so hedge hub here would name the hub on another branch than your other machines read. Switch it with git -C ${profile} switch team, then run hedge hub place my-hub again on the machine you placed the hub from. Nothing changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "team:hedge.json")).hub).toBeUndefined();
  });

  test("with --branch, pushes the hub to that branch of origin, even when git push would pick another", async () => {
    const { home, remote, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await spawnGit(profile, "switch", "-q", "-c", "staging", "--track", "origin/main");
    await spawnGit(profile, "config", "push.default", "current");
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main"])).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
    expect(await spawnGit(home, "--git-dir", remote, "branch", "--list", "staging")).toBe("");
  });

  test("with --branch, accepts a branch name that holds characters a shell treats as special", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await spawnGit(profile, "push", "-q", "-u", "origin", "main:team+x");
    await spawnGit(profile, "switch", "-q", "-c", "team+x", "--track", "origin/team+x");
    expect((await hedge(["hub", "here", "my-hub", "--branch", "team+x"])).code).toBe(0);
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "team+x:hedge.json")).hub).toBe("my-hub");
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json")).hub).toBeUndefined();
  });

  test("with --branch, refuses a profile that tracks the branch on another remote, and changes nothing", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await spawnGit(profile, "remote", "add", "mirror", remote);
    await spawnGit(profile, "fetch", "-q", "mirror");
    await spawnGit(profile, "branch", "-q", "--set-upstream-to", "mirror/main");
    const saved = machineFile();
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ ${profile} tracks main on mirror, not main on origin, so hedge hub here would name the hub on another branch than your other machines read. Point it at origin with git -C ${profile} branch --set-upstream-to origin/main, then run hedge hub place my-hub again on the machine you placed the hub from. Nothing changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, refuses an origin that pushes to another address than it fetches from, and changes nothing", async () => {
    const { home, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const elsewhere = join(home, "elsewhere.git");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", elsewhere);
    await spawnGit(profile, "remote", "set-url", "--push", "origin", elsewhere);
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ origin in ${profile} pushes to more than one address, or to another address than it fetches from, so hedge hub here cannot tell where the hub would land. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect(await spawnGit(home, "--git-dir", elsewhere, "branch", "--list")).toBe("");
  });

  test("with --branch, refuses an origin that pushes to its own address and to a second one, and the second gets nothing", async () => {
    const { home, remote, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const mirror = join(home, "mirror.git");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", mirror);
    await spawnGit(profile, "config", "--add", "remote.origin.pushurl", remote);
    await spawnGit(profile, "config", "--add", "remote.origin.pushurl", mirror);
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main"])).output).toStartWith(`✗ origin in ${profile} pushes to more than one address`);
    expect((await pushed()).hub).toBeUndefined();
    expect(await spawnGit(home, "--git-dir", mirror, "branch", "--list")).toBe("");
  });

  async function onGithub(home: string, remote: string, profile: string) {
    const github = join(home, "github");
    const repo = join(github, "nora/nora-hedge.git");
    await spawnGit(home, "clone", "-q", "--bare", remote, repo);
    await spawnGit(profile, "config", `url.${github}/.insteadOf`, "https://github.com/");
    await spawnGit(profile, "config", "--add", `url.${github}/.insteadOf`, "git@github.com:");
    await spawnGit(profile, "remote", "set-url", "origin", "https://github.com/nora/nora-hedge.git");
    await spawnGit(profile, "fetch", "-q");
    return async () => JSON.parse(await spawnGit(home, "--git-dir", repo, "show", "main:hedge.json"));
  }

  test("with --branch, a push address that Git rewrites to the very address it fetches from places the hub", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const pushed = await onGithub(home, remote, profile);
    await spawnGit(profile, "remote", "set-url", "--push", "origin", "git@github.com:nora/nora-hedge.git");
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/nora-hedge"])).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
  });

  test("with --branch, two push addresses refuse, even when both reach the same repository", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const pushed = await onGithub(home, remote, profile);
    await spawnGit(profile, "remote", "set-url", "--push", "origin", "https://github.com/nora/nora-hedge.git");
    await spawnGit(profile, "remote", "set-url", "--add", "--push", "origin", "https://github.com/nora/nora-hedge.git");
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/nora-hedge"])).toEqual({ code: 1, output: `✗ origin in ${profile} pushes to more than one address, or to another address than it fetches from, so hedge hub here cannot tell where the hub would land. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --repo, an insteadOf rule that sends the profile's address to another GitHub repository refuses before any pull", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const pushed = await onGithub(home, remote, profile);
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    await spawnGit(profile, "config", "url.git@github.com:nora/other-hedge.git.insteadOf", "https://github.com/nora/nora-hedge.git");
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/nora-hedge"])).toEqual({ code: 1, output: `✗ ${profile} holds the profile nora/other-hedge, not nora/nora-hedge, so hedge hub here would name the hub in another profile. Nothing changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, a pushInsteadOf rule that sends the push to another repository refuses, and changes nothing", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const pushed = await onGithub(home, remote, profile);
    await spawnGit(profile, "config", "url.https://github.com/nora/mirror.git.pushInsteadOf", "https://github.com/nora/nora-hedge.git");
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/nora-hedge"])).toEqual({ code: 1, output: `✗ origin in ${profile} pushes to more than one address, or to another address than it fetches from, so hedge hub here cannot tell where the hub would land. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --repo, places the hub only in that profile repository, and names no address it cannot read as a GitHub repository", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/nora-hedge"])).toEqual({ code: 1, output: `✗ origin in ${profile} is not a GitHub repository that Hedge can name, so hedge hub here cannot tell which profile it holds. Nothing changed.` });
    const pushed = await onGithub(home, remote, profile);
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/other-hedge"])).toEqual({ code: 1, output: `✗ ${profile} holds the profile nora/nora-hedge, not nora/other-hedge, so hedge hub here would name the hub in another profile. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "nora/x?token=1"])).code).toBe(2);
    expect((await hedge(["hub", "here", "my-hub", "--repo", "nora/nora-hedge"])).code).toBe(2);
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main", "--repo", "Nora/Nora-Hedge"])).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
  });

  test("with --branch, a machine that another machine takes out of the profile while the placement runs gets no hub", async () => {
    const { remote, profile, hedge, pushed, changeRemote } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await changeRemote({ devboxes: ["my-hub", "node-9"] });
    const other = join(temp.make("racing-clone-"), "profile");
    await spawnGit(profile, "clone", "-q", remote, other);
    writeFileSync(join(other, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(other, "hedge.json"), "utf8")), devboxes: ["node-9"] }, null, 2) + "\n");
    await spawnGit(other, "commit", "-qam", "Take my-hub out");
    const marker = join(other, ".raced");
    writeFileSync(join(profile, ".git/hooks/reference-transaction"), `#!/bin/sh\n[ "$1" = committed ] && [ ! -e '${marker}' ] && : > '${marker}' && env -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE git -C '${other}' push -q\nexit 0\n`, { mode: 0o755 });
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ ${profile} changed while hedge hub here ran. Run hedge hub place my-hub again on the machine you placed the hub from.` });
    expect(await pushed()).toMatchObject({ devboxes: ["node-9"] });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, refuses a machine that the pulled profile does not list, and changes nothing", async () => {
    const { profile, hedge, pushed, changeRemote, machineFile } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await changeRemote({ devboxes: [] });
    const saved = machineFile();
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ The profile on main does not list my-hub among your machines, so hedge hub here names no hub. Add my-hub with hedge machine add my-hub first. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, refuses on a machine that holds another name than the one asked for, and changes nothing", async () => {
    const { profile, hedge, pushed, machineFile } = await hedgeMachine({ devboxes: ["my-hub", "node-3"] }, { name: "node-3" });
    const saved = machineFile();
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ This machine's file names it node-3, not my-hub, so hedge hub here names no hub here. Check which machine the SSH name my-hub reaches. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, refuses a machine whose file saves no name, even when its host name matches, and changes nothing", async () => {
    const { profile, hedge, pushed, machineFile } = await hedgeMachine({ devboxes: ["hub-1"] });
    const saved = machineFile();
    expect(await hedge(["hub", "here", "hub-1", "--branch", "main"])).toEqual({ code: 1, output: `✗ This machine's file names no machine, not hub-1, so hedge hub here names no hub here. Check which machine the SSH name hub-1 reaches. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, each refusal before the placement names hedge hub place as the retry, never a bare hedge hub here", async () => {
    const { profile, hedge, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const retry = "then run hedge hub place my-hub again on the machine you placed the hub from.";
    writeFileSync(join(profile, "hedge.json"), readFileSync(join(profile, "hedge.json"), "utf8") + " ");
    const unsaved = (await hedge(["hub", "here", "my-hub", "--branch", "main"])).output;
    expect(unsaved).toContain(`Commit or discard them, ${retry}`);
    await spawnGit(profile, "checkout", "-q", "--", "hedge.json");
    await spawnGit(profile, "commit", "-q", "--allow-empty", "-m", "Not pushed");
    const ahead = (await hedge(["hub", "here", "my-hub", "--branch", "main"])).output;
    expect(ahead).toContain(`reset --keep @{upstream}, ${retry}`);
    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    await spawnGit(profile, "branch", "--unset-upstream");
    const noUpstream = (await hedge(["hub", "here", "my-hub", "--branch", "main"])).output;
    expect(noUpstream).toContain(retry);
    for (const output of [unsaved, ahead, noUpstream]) expect(output).not.toContain("run hedge hub here again");
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --from, refuses when the profile does not list the machine you placed the hub from, and places when it does", async () => {
    const { profile, hedge, pushed, changeRemote, machineFile } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const saved = machineFile();
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--from", "home-1"])).toEqual({ code: 1, output: `✗ The profile on main does not list home-1, the machine you placed the hub from, so a hub here would leave home-1 without the hub's work. To keep it, make home-1 the hub: run hedge hub here home-1 on home-1. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
    await changeRemote({ devboxes: ["home-1", "my-hub"] });
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main", "--from", "home-1"])).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
  });

  test("with --from, a machine you placed the hub from that another machine takes out of the profile while the placement runs leaves the hub unplaced", async () => {
    const { remote, profile, hedge, pushed, changeRemote } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await changeRemote({ devboxes: ["home-1", "my-hub"] });
    const other = join(temp.make("racing-clone-"), "profile");
    await spawnGit(profile, "clone", "-q", remote, other);
    writeFileSync(join(other, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(other, "hedge.json"), "utf8")), devboxes: ["my-hub"] }, null, 2) + "\n");
    await spawnGit(other, "commit", "-qam", "Take home-1 out");
    const marker = join(other, ".raced");
    writeFileSync(join(profile, ".git/hooks/reference-transaction"), `#!/bin/sh\n[ "$1" = committed ] && [ ! -e '${marker}' ] && : > '${marker}' && env -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE git -C '${other}' push -q\nexit 0\n`, { mode: 0o755 });
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main", "--from", "home-1"])).toEqual({ code: 1, output: `✗ ${profile} changed while hedge hub here ran. Run hedge hub place my-hub again on the machine you placed the hub from.` });
    expect(await pushed()).toMatchObject({ devboxes: ["my-hub"] });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, a devboxes field that is a string holding the name is no listing", async () => {
    const { hedge, pushed, changeRemote } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    await changeRemote({ devboxes: "old-my-hub" });
    expect((await hedge(["hub", "here", "my-hub", "--branch", "main"])).code).toBe(1);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, refuses a profile below the top of its repository, and changes nothing", async () => {
    const { home, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const lower = join(profile, "lower");
    mkdirSync(lower);
    cpSync(join(profile, "hedge.json"), join(lower, "hedge.json"));
    await spawnGit(profile, "add", "lower");
    await spawnGit(profile, "commit", "-q", "-m", "Keep a profile in a lower folder");
    await spawnGit(profile, "push", "-q");
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: lower }));
    expect(await hedge(["hub", "here", "my-hub", "--branch", "main"])).toEqual({ code: 1, output: `✗ ${lower} is not the top folder of its Git repository, so hedge hub here cannot tell which profile your other machines read. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("with --branch, keeps a branch name whose last character is a no-break space", async () => {
    const { home, remote, profile, hedge } = await hedgeMachine({ devboxes: ["my-hub"] }, { name: "my-hub" });
    const branch = "team\u00a0";
    await spawnGit(profile, "push", "-q", "-u", "origin", `main:${branch}`);
    await spawnGit(profile, "switch", "-q", "-c", branch, "--track", `origin/${branch}`);
    await spawnGit(remote, "branch", "team", "main");
    expect((await hedge(["hub", "here", "my-hub", "--branch", branch])).code).toBe(0);
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", `${branch}:hedge.json`)).hub).toBe("my-hub");
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "team:hedge.json")).hub).toBeUndefined();
  });

  test("with --branch, pulls nothing into a profile that tracks another branch", async () => {
    const { profile, hedge, changeRemote } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "push", "-q", "origin", "main:team");
    await changeRemote({ settings: { changed: true } });
    const before = await spawnGit(profile, "rev-parse", "HEAD");
    expect((await hedge(["hub", "here", "my-hub", "--branch", "team"])).code).toBe(1);
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(before);
  });

  test("refuses a --branch without a branch name, or with one that is not a branch name, and changes nothing", async () => {
    const { hedge, pushed } = await hedgeMachine();
    for (const args of [["my-hub", "--from", "home-1"], ["my-hub", "--branch", "main", "--from", "my-hub"], ["my-hub", "--branch", "main", "--from", "not a host"], ["--branch"], ["my-hub", "--branch"], ["my-hub", "--branch", "-x"], ["my-hub", "--branch", "a..b"], ["my-hub", "--branch", "main", "--branch", "main"], ["my-hub", "--branch", "a b"], ["my-hub", "--branch", "a~b"]]) expect(await hedge(["hub", "here", ...args])).toEqual({ code: 2, output: "hedge hub: usage: hedge hub here [<ssh name>] [--branch <branch>] [--repo <owner/name>] [--from <ssh name>], hedge hub place <ssh name>, or hedge hub status" });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("never writes the machine file through a file planted at a temporary name", async () => {
    const { home, hedge, machineFile } = await hedgeMachine();
    const path = join(home, ".config/hedge/machine.json");
    writeFileSync(join(home, "victim"), "keep\n");
    for (const pid of [process.pid, process.pid + 1]) symlinkSync(join(home, "victim"), `${path}.${pid}.partial`);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(readFileSync(join(home, "victim"), "utf8")).toBe("keep\n");
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(machineFile().role).toBe("hub");
  });
});

describe("hedge hub here places a first hub", () => {
  const rejectPushes = (remote: string) => {
    writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
  };

  test("refuses while the profile names another hub, since moving an existing hub is not supported yet, and changes nothing", async () => {
    const { home, profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: `✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ role: "linux", name: "new-hub" });
  });

  test("refuses while the Hub pack's hub.alias names another hub and the profile names none, and changes nothing", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "old-hub" } }, {}, ["hub"]);
    expect(await hedge(["hub", "here", "new-hub"])).toEqual({ code: 1, output: `✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
    expect((await hedge(["settings"])).output).toMatch(/hub\.alias\s.*old-hub/);
  });

  const mayHold = (profile: string, range = "origin/main..HEAD") => `The push failed, but the remote may hold the commit anyway, because git can report a failure after the remote takes a push. ${profile} holds a commit that names hub-1 the hub. See it with git -C ${profile} log ${range}.`;
  const drop = (profile: string) => `drop the commit with git -C ${profile} reset --keep @{upstream}, which also takes its changes out of the files, and run hedge hub here again, which pulls the remote and checks the hub again`;
  const waysOut = (profile: string, range = "origin/main..HEAD", push = "origin HEAD:refs/heads/main") => `${mayHold(profile, range)} Then take one of two ways out: ${drop(profile)}; or fix what stopped the push, push the commit with git -C ${profile} push ${push}, and run hedge apply, which saves the hub role. When the remote has changes that ${profile} lacks, take the first way: its rerun checks the hub again, and a pull would not.`;
  const namedNotHub = (profile: string) => `✗ The profile names hub-1 the hub already, and this machine's file does not hold the hub role. If this is hub-1 and a hedge hub here stopped after its push, run hedge apply; it saves the role. The pull brought ${profile} up to date, and nothing else changed.`;

  const failTrackingRefUpdate = (profile: string) => {
    const failing = join(profile, ".git/hooks/reference-transaction");
    writeFileSync(join(profile, ".git/hooks/pre-push"), `#!/bin/sh\nprintf '#!/bin/sh\\n[ "$1" = prepared ] && grep -q refs/remotes/origin/main && exit 1\\nexit 0\\n' > '${failing}'\nchmod +x '${failing}'\nrm "$0"\n`);
    chmodSync(join(profile, ".git/hooks/pre-push"), 0o755);
  };

  test("with --branch, a rejected push names ways out that keep the branch, even when git push would pick another", async () => {
    const { remote, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["hub-1"] }, { name: "hub-1" });
    await spawnGit(profile, "switch", "-q", "-c", "staging", "--track", "origin/main");
    await spawnGit(profile, "config", "push.default", "current");
    rejectPushes(remote);
    const output = (await hedge(["hub", "here", "hub-1", "--branch", "main"])).output;
    expect(output).toEndWith(`Fix what stopped the push, drop the commit with git -C ${profile} reset --keep @{upstream}, which also takes its changes out of the files, then run hedge hub place hub-1 again on the machine you placed the hub from. It checks the hub, the branch and the profile again.`);
    expect(output).not.toContain(" push origin");
    expect((await pushed()).hub).toBeUndefined();
  });

  test("a push that the remote rejects keeps the hub's commit, and the message names both ways out", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const saved = machineFile();
    rejectPushes(remote);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile}: could not push answers: remote: protected branch. ${waysOut(profile)}` });
    expect(JSON.parse(await spawnGit(profile, "show", "HEAD:hedge.json")).hub).toBe("hub-1");
    expect((await spawnGit(home, "--git-dir", remote, "rev-list", "main")).split("\n")).not.toContain(await spawnGit(profile, "rev-parse", "HEAD"));
    expect(machineFile()).toEqual({ ...saved, name: "hub-1" });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("after a rejected push, a plain rerun refuses, and dropping the commit then running hedge hub here again places the hub", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    rejectPushes(remote);
    expect((await hedge(["hub", "here"])).code).toBe(1);
    rmSync(join(remote, "hooks/pre-receive"));
    expect((await hedge(["hub", "here"])).output).toBe(`✗ ${profile} has 1 commit that its remote lacks. Check it with git -C ${profile} log @{upstream}..HEAD; to drop it, run git -C ${profile} reset --keep @{upstream}, then run hedge hub here again. The pull brought ${profile} up to date, and nothing else changed.`);

    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")).hub).toBeUndefined();
    const placed = await hedge(["hub", "here"]);
    expect(placed.code).toBe(0);
    expect(placed.output).toContain("✓ Saved the hub, hub-1, on Linux, in your profile and pushed it.");
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(profile, "rev-list", "--count", "@{upstream}..HEAD")).toBe("0");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("after a rejected push, pushing the commit by hand then running hedge apply places the hub", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    rejectPushes(remote);
    expect((await hedge(["hub", "here"])).code).toBe(1);
    const commit = await spawnGit(profile, "rev-parse", "HEAD");
    rmSync(join(remote, "hooks/pre-receive"));

    await spawnGit(profile, "push", "-q");
    expect((await hedge(["apply"])).code).toBe(0);
    expect(await spawnGit(home, "--git-dir", remote, "rev-parse", "main")).toBe(commit);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: hub-1, the hub.\nThe hub: hub-1." });
  });

  test("a push that the remote takes before git reports a failure says the remote may hold the commit, and pushing by hand then hedge apply places the hub", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    failTrackingRefUpdate(profile);
    const failed = await hedge(["hub", "here"]);
    expect(failed.code).toBe(1);
    expect(failed.output).toStartWith(`✗ ${profile}: could not push answers: fatal: `);
    expect(failed.output).toEndWith(`. ${waysOut(profile)}`);
    const commit = await spawnGit(profile, "rev-parse", "HEAD");
    expect(await spawnGit(home, "--git-dir", remote, "rev-parse", "main")).toBe(commit);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile().role).toBe("linux");
    rmSync(join(profile, ".git/hooks/reference-transaction"));

    await spawnGit(profile, "push", "-q");
    expect((await hedge(["apply"])).code).toBe(0);
    expect(await spawnGit(home, "--git-dir", remote, "rev-parse", "main")).toBe(commit);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push that the remote takes before git reports a failure: dropping the commit and running hedge hub here again pulls it back and points to hedge apply, which places the hub", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    failTrackingRefUpdate(profile);
    expect((await hedge(["hub", "here"])).code).toBe(1);
    const commit = await spawnGit(profile, "rev-parse", "HEAD");
    rmSync(join(profile, ".git/hooks/reference-transaction"));

    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ The profile names hub-1 the hub already, and this machine's file does not hold the hub role. If this is hub-1 and a hedge hub here stopped after its push, run hedge apply; it saves the role. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(commit);
    expect((await hedge(["apply"])).code).toBe(0);
    expect(await spawnGit(home, "--git-dir", remote, "rev-parse", "main")).toBe(commit);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push that the remote turns down because another machine changed hedge.json names both ways out without the pull hint, and dropping the commit then the rerun takes that change and places the hub", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const other = temp.make("other-machine-");
    writeFileSync(join(profile, ".git/hooks/pre-push"), `#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE\nmkdir '${other}/ran' 2>/dev/null || exit 0\ngit clone -q '${remote}' '${other}/profile' && cd '${other}/profile' && sed 's/"node-2"/"node-2", "node-3"/' hedge.json > next.json && mv next.json hedge.json && git commit -qam 'Add a devbox' && git push -q\n`);
    chmodSync(join(profile, ".git/hooks/pre-push"), 0o755);
    const failed = await hedge(["hub", "here"]);
    expect(failed.code).toBe(1);
    expect(failed.output).toStartWith(`✗ ${profile}: could not push answers: `);
    expect(failed.output).toEndWith(`${profile} and its remote both have changes the other lacks. ${waysOut(profile)}`);
    expect(failed.output).not.toContain("pull --rebase");
    expect((await pushed()).hub).toBeUndefined();

    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(await pushed()).toMatchObject({ hub: "hub-1", devboxes: ["node-2", "node-3"] });
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push whose branch the remote takes while it turns down a tag names both ways out, and dropping the commit then the rerun points to hedge apply, which places the hub", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "config", "push.followTags", "true");
    await spawnGit(profile, "tag", "-a", "-m", "Start", "start");
    writeFileSync(join(remote, "hooks/update"), "#!/bin/sh\ncase \"$1\" in refs/tags/*) echo 'tags are protected' >&2; exit 1;; esac\n");
    chmodSync(join(remote, "hooks/update"), 0o755);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile}: could not push answers: remote: tags are protected. ${waysOut(profile)}` });
    const commit = await spawnGit(profile, "rev-parse", "HEAD");
    expect(await spawnGit(home, "--git-dir", remote, "rev-parse", "main")).toBe(commit);

    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: namedNotHub(profile) });
    expect((await hedge(["apply"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push whose branch the remote takes while it turns down a tag, then another machine drops the hub: dropping the commit and the rerun place the hub again", async () => {
    const { remote, profile, hedge, changeRemote, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "config", "push.followTags", "true");
    await spawnGit(profile, "tag", "-a", "-m", "Start", "start");
    writeFileSync(join(remote, "hooks/update"), "#!/bin/sh\ncase \"$1\" in refs/tags/*) echo 'tags are protected' >&2; exit 1;; esac\n");
    chmodSync(join(remote, "hooks/update"), 0o755);
    expect((await hedge(["hub", "here"])).code).toBe(1);
    await changeRemote({ hub: undefined, systems: undefined });
    expect((await pushed()).hub).toBeUndefined();

    rmSync(join(remote, "hooks/update"));
    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push that a second push URL takes while the fetched remote turns it down names both ways out, not hedge apply alone", async () => {
    const { remote, profile, hedge, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const mirror = join(temp.make("mirror-"), "mirror.git");
    await spawnGit(profile, "clone", "-q", "--bare", remote, mirror);
    await spawnGit(profile, "remote", "set-url", "--add", "--push", "origin", remote);
    await spawnGit(profile, "remote", "set-url", "--add", "--push", "origin", mirror);
    rejectPushes(remote);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile}: could not push answers: remote: protected branch. ${waysOut(profile)}` });
    expect(JSON.parse(await spawnGit(profile, "--git-dir", mirror, "show", "main:hedge.json")).hub).toBe("hub-1");
    expect((await pushed()).hub).toBeUndefined();
  });

  test("pushes only the branch the profile tracks, so a diverged other branch under push.default matching stops nothing, and places the hub", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "config", "push.default", "matching");
    await spawnGit(profile, "push", "-q", "origin", "main:side");
    const other = temp.make("other-clone-");
    await spawnGit(other, "clone", "-q", "-b", "side", remote, "profile");
    await spawnGit(join(other, "profile"), "commit", "-q", "--allow-empty", "-m", "Move side on");
    await spawnGit(join(other, "profile"), "push", "-q");
    const side = await spawnGit(remote, "rev-parse", "side");
    await spawnGit(profile, "branch", "-q", "side", "main");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(remote, "rev-parse", "side")).toBe(side);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("pushes to the tracked branch by name, so a local branch with another name under push.default current publishes the hub where the other machines read it", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "switch", "-q", "-c", "staging", "--track", "origin/main");
    await spawnGit(profile, "config", "push.default", "current");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect((await spawnGit(remote, "branch", "--format=%(refname:short)")).split("\n")).toEqual(["main"]);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a checkout that tracks a local branch pushes as git push does, so remote.pushDefault still publishes the hub on origin", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "branch", "-q", "profile-base", "main");
    await spawnGit(profile, "branch", "-q", "--set-upstream-to", "profile-base", "main");
    await spawnGit(profile, "config", "remote.pushDefault", "origin");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push that the remote turns down for a protected profile branch names both ways out, and once the cause is fixed the drop and rerun place the hub", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeFileSync(join(remote, "hooks/update"), "#!/bin/sh\n[ \"$1\" = refs/heads/main ] && { echo 'main is protected' >&2; exit 1; }\nexit 0\n");
    chmodSync(join(remote, "hooks/update"), 0o755);
    const failed = await hedge(["hub", "here"]);
    expect(failed.code).toBe(1);
    expect(failed.output).toEndWith(`main is protected. ${waysOut(profile)}`);
    expect((await pushed()).hub).toBeUndefined();

    rmSync(join(remote, "hooks/update"));
    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a push that the remote turns down because another machine named a hub meanwhile says to take the first way, and its rerun keeps the other hub", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const other = temp.make("other-machine-");
    writeFileSync(join(profile, ".git/hooks/pre-push"), `#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE\nmkdir '${other}/ran' 2>/dev/null || exit 0\ngit clone -q '${remote}' '${other}/profile' && cd '${other}/profile' && sed 's/"devboxes"/"hub": "other-hub",\\n  "devboxes"/' hedge.json > next.json && mv next.json hedge.json && git commit -qam 'Name a hub' && git push -q\n`);
    chmodSync(join(profile, ".git/hooks/pre-push"), 0o755);
    const failed = await hedge(["hub", "here"]);
    expect(failed.code).toBe(1);
    expect(failed.output).toEndWith(`${profile} and its remote both have changes the other lacks. ${waysOut(profile)}`);
    expect((await pushed()).hub).toBe("other-hub");

    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ other-hub is the hub already, and moving an existing hub is not supported yet. The hub stays other-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBe("other-hub");
    expect(machineFile().role).toBe("linux");
  });

  test("a run with an explicit SSH name that stops right after its push recovers through hedge apply, which saves the hub role", async () => {
    const { home, remote, hedge, machineFile, pushed } = await hedgeMachine({}, { name: "old-name" });
    const machinePath = join(home, ".config/hedge/machine.json");
    const atStop = join(home, "machine-at-stop.json");
    writeFileSync(join(remote, "hooks/post-receive"), `#!/bin/sh\ncp '${machinePath}' '${atStop}'\n`);
    chmodSync(join(remote, "hooks/post-receive"), 0o755);
    expect((await hedge(["hub", "here", "new-name"])).code).toBe(0);
    expect((await pushed()).hub).toBe("new-name");
    expect(JSON.parse(readFileSync(atStop, "utf8"))).toMatchObject({ name: "new-name", role: "linux" });

    writeFileSync(machinePath, readFileSync(atStop));
    rmSync(join(remote, "hooks/post-receive"));
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "new-name", role: "hub" });
  });

  test("a change to the machine file while the push runs survives the saved hub role", async () => {
    const { home, remote, hedge, machineFile } = await hedgeMachine({ devboxes: ["node-2"] });
    const machinePath = join(home, ".config/hedge/machine.json");
    const progressed = join(home, "machine-with-progress.json");
    writeFileSync(progressed, JSON.stringify({ ...machineFile(), setup: { done: ["devbox"] } }));
    writeFileSync(join(remote, "hooks/pre-receive"), `#!/bin/sh\ncp '${progressed}' '${machinePath}'\n`);
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub", setup: { done: ["devbox"] } });
  });

  test("a machine file that still names a Fleet-path profile places the hub through its Hedge copy and then names the copy", async () => {
    const { home, remote, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const legacy = join(home, ".local/share/fleet/profile");
    const copy = join(home, ".local/share/hedge/profile");
    await spawnGit(home, "clone", "-q", remote, legacy);
    await spawnGit(home, "clone", "-q", remote, copy);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(), profileDir: legacy }));
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub", profileDir: copy });
  });

  test("a failed push names the configured remote and branch, quoted, in the command that shows the commit", async () => {
    const { remote, profile, hedge } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "remote", "rename", "origin", "home-remote");
    await spawnGit(profile, "checkout", "-q", "-b", "x;id$(id)");
    await spawnGit(profile, "push", "-q", "-u", "home-remote", "x;id$(id)");
    rejectPushes(remote);
    expect((await hedge(["hub", "here"])).output).toEndWith(waysOut(profile, "'home-remote/x;id$(id)..HEAD'", "home-remote 'HEAD:refs/heads/x;id$(id)'"));
  });

  test("refuses a profile branch without an upstream before it pulls, names how to set one, and changes nothing", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "branch", "--unset-upstream");
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    const saved = machineFile();
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile} has no upstream branch, so hedge hub here cannot tell what its remote holds. Set one with git -C ${profile} branch --set-upstream-to origin/main, then run hedge hub here again. Nothing changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
    expect(await spawnGit(remote, "rev-list", "--count", "main")).toBe("1");
  });

  test("a profile branch without an upstream names the configured remote, not origin, in the printed command", async () => {
    const { profile, hedge } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "remote", "rename", "origin", "home-remote");
    await spawnGit(profile, "branch", "--unset-upstream");
    expect((await hedge(["hub", "here"])).output).toBe(`✗ ${profile} has no upstream branch, so hedge hub here cannot tell what its remote holds. Set one with git -C ${profile} branch --set-upstream-to home-remote/main, then run hedge hub here again. Nothing changed.`);
  });

  test("an untracked hedge.json beside a committed legacy fleet.json that names a hub refuses before the pull, and changes nothing", async () => {
    const { home, remote, profile, hedge, machineFile } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "hub-1" });
    await spawnGit(profile, "mv", "hedge.json", "fleet.json");
    await spawnGit(profile, "commit", "-q", "-m", "The legacy name");
    await spawnGit(profile, "push", "-q");
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "fleet.json"), "utf8")), hub: undefined }, null, 2) + "\n");
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile} holds profile files that are untracked or not committed: hedge.json. Commit or discard them, then run hedge hub here again. Nothing changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:fleet.json")).hub).toBe("old-hub");
    expect(await spawnGit(home, "--git-dir", remote, "ls-tree", "--name-only", "main")).toBe("fleet.json");
    expect(machineFile().role).toBe("linux");
  });

  test("a changed hedge.json that is not committed refuses, and the hub stays", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "hub-1" });
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")), hub: undefined }, null, 2) + "\n");
    const refused = await hedge(["hub", "here"]);
    expect([refused.code, refused.output]).toEqual([1, expect.stringContaining("has changes that are not committed")]);
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile().role).toBe("linux");
  });

  test("a profile branch without an upstream whose name holds shell characters is quoted in the printed command", async () => {
    const { profile, hedge, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    await spawnGit(profile, "checkout", "-q", "-b", "x;id$(id)`id`");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ ${profile} has no upstream branch, so hedge hub here cannot tell what its remote holds. Set one with git -C ${profile} branch --set-upstream-to 'origin/x;id$(id)\`id\`', then run hedge hub here again. Nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("a machine that only the Hub pack's hub.alias names, without the hub role, refuses without a hedge apply hint, since apply cannot give it the role", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "hub-1" } }, { name: "hub-1" }, ["hub"]);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ The Hub pack's hub.alias names hub-1 the hub already, and this machine's file does not hold the hub role. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "linux" });
  });

  test("a machine named like the profile's hub, without the hub role, cannot name another machine the hub", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "old-hub" });
    expect(await hedge(["hub", "here", "new-hub"], "old-hub")).toEqual({ code: 1, output: `✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ name: "old-hub", role: "linux" });
  });

  test("another machine cannot take the profile's hub by asking for its name", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    expect(await hedge(["hub", "here", "old-hub"], "new-hub")).toEqual({ code: 1, output: `✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ name: "new-hub", role: "linux" });
  });

  test("refuses while the profile checkout holds commits its remote lacks, such as one that drops the hub, and changes nothing", async () => {
    const { remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")), hub: undefined }, null, 2) + "\n");
    await spawnGit(profile, "commit", "-qam", "Drop the hub here");
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    const saved = machineFile();
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: `✗ ${profile} has 1 commit that its remote lacks. Check it with git -C ${profile} log @{upstream}..HEAD; to drop it, run git -C ${profile} reset --keep @{upstream}, then run hedge hub here again. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBe("old-hub");
    expect(await spawnGit(remote, "rev-list", "--count", "main")).toBe("1");
  });

  test("a profile in a folder whose name starts with a space places the hub in that folder's file on the remote, and reads that folder, not a sibling without the space", async () => {
    const { home, remote, profile, hedge, machineFile } = await hedgeMachine({ devboxes: ["node-2"] }, { name: "hub-1" });
    for (const folder of [" team", "team"]) mkdirSync(join(profile, folder));
    cpSync(join(profile, "hedge.json"), join(profile, " team/hedge.json"));
    writeFileSync(join(profile, "team/hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")), hub: "hub-1" }, null, 2) + "\n");
    await spawnGit(profile, "add", " team/hedge.json", "team/hedge.json");
    await spawnGit(profile, "commit", "-q", "-m", "Two team profiles");
    await spawnGit(profile, "push", "-q");
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(), profileDir: join(profile, " team") }));
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main: team/hedge.json")).hub).toBe("hub-1");
    expect(await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main")).toBe("3");
  });

  test("on the hub that the profile already names, such as after a run that stopped once its apply failed, runs again without a new commit", async () => {
    const { home, remote, hedge, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    expect((await hedge(["hub", "here"])).code).toBe(0);
    const commits = await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main")).toBe(commits);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a machine named like the profile's hub whose machine file is not the hub refuses, and changes nothing", async () => {
    const { home, remote, profile, hedge, machineFile, pushed } = await hedgeMachine({ hub: "hub-1", systems: { "hub-1": "linux" }, devboxes: ["node-2"] });
    const commits = await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main");
    const before = machineFile();
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ The profile names hub-1 the hub already, and this machine's file does not hold the hub role. If this is hub-1 and a hedge hub here stopped after its push, run hedge apply; it saves the role. The pull brought ${profile} up to date, and nothing else changed.` });
    expect(machineFile()).toEqual(before);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main")).toBe(commits);
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a hub.alias that the Hub pack left behind after it was turned off names no hub, so the first hub is placed", async () => {
    const { home, hedge, pushed } = await hedgeMachine({ devboxes: ["node-2"], settings: { "hub.alias": "old-hub" } });
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a pull that lands after the CLI loads the profile, drops its hub and leaves the Hub pack's hub.alias on another machine, refuses and pushes nothing", async () => {
    const owned = { hub: "hub-1", systems: { "hub-1": "linux" }, devboxes: ["node-2"], packs: ["placed", "hub"], settings: { "hub.alias": "old-hub" } };
    const { home, remote, profile, hedge, changeRemote, machineFile, pushed } = await hedgeMachine(owned, { name: "hub-1" }, ["hub"]);
    await changeRemote({ devboxes: ["node-2", "node-3"] });
    const gap = join(home, "gap");
    const hook = join(profile, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] && grep -q refs/remotes/origin/main || exit 0\nunset GIT_DIR GIT_INDEX_FILE\nmkdir '${gap}' 2>/dev/null || exit 0\ngit clone -q '${remote}' '${gap}/profile' && cd '${gap}/profile' && grep -v '"hub": "hub-1",' hedge.json > kept.json && mv kept.json hedge.json && git commit -qam 'Drop the hub' && git push -q\n`);
    chmodSync(hook, 0o755);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"))).toMatchObject({ devboxes: ["node-2", "node-3"], settings: { "hub.alias": "old-hub" } });
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")).hub).toBeUndefined();
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(machineFile().role).toBe("linux");
  });

  test("a profile in a folder of its repository gets the hub in that folder's hedge.json, and the repository's own hedge.json stays as it was", async () => {
    const { home, remote, profile, hedge, machineFile } = await hedgeMachine({ devboxes: ["node-2"] });
    mkdirSync(join(profile, "team"));
    cpSync(join(profile, "hedge.json"), join(profile, "team/hedge.json"));
    await spawnGit(profile, "add", "team/hedge.json");
    await spawnGit(profile, "commit", "-q", "-m", "A team profile");
    await spawnGit(profile, "push", "-q");
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(), profileDir: join(profile, "team") }));
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:team/hedge.json")).hub).toBe("hub-1");
    expect(JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json")).hub).toBeUndefined();
  });

  test("signs the hub's commit when the profile checkout signs its commits, and refuses when it cannot sign", async () => {
    const { home, remote, profile, hedge, pushed } = await hedgeMachine();
    await spawnGit(profile, "config", "commit.gpgSign", "true");
    await spawnGit(profile, "config", "gpg.program", "false");
    const refused = await hedge(["hub", "here"]);
    expect([refused.code, refused.output]).toEqual([1, expect.stringContaining(`✗ ${profile}: could not commit answers`)]);
    expect((await pushed()).hub).toBeUndefined();
    const key = join(home, "signing-key");
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]).exitCode).toBe(0);
    writeFileSync(join(home, "allowed-signers"), `test@example.com ${readFileSync(`${key}.pub`, "utf8")}`);
    await spawnGit(profile, "config", "gpg.format", "ssh");
    await spawnGit(profile, "config", "user.signingKey", key);
    await spawnGit(profile, "reset", "-q", "--hard");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    await spawnGit(home, "--git-dir", remote, "-c", `gpg.ssh.allowedSignersFile=${join(home, "allowed-signers")}`, "verify-commit", "main");
  });
});

describe("the profile names the hub", () => {
  test("the profile wins over a saved role: a machine it does not name leaves the hub's items out, and apply saves its own role", async () => {
    const { hedge, machineFile } = await hedgeMachine({ hub: "hub-1" }, { role: "hub", name: "node-2" });
    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 2, output: "hedge run: placed/placed-worker does not run here: not on a linux" });
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: node-2, a linux.\nThe hub: hub-1." });
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ role: "linux", name: "node-2" });
  });

  test("the machine it names is the hub without a saved role", async () => {
    const { hedge, machineFile } = await hedgeMachine({ hub: "hub-1" }, { name: "hub-1" });
    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 0, output: "placed-worker ran" });
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ role: "hub", name: "hub-1" });
  });

  test("a profile without a hub or devboxes keeps today's placement: the only machine runs the hub's items", async () => {
    const { hedge } = await hedgeMachine();
    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 0, output: "placed-worker ran" });
    expect((await hedge(["doctor"])).output).not.toContain("names no hub");
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: hub-1, a linux.\nThe hub: not named. Run hedge hub here on the machine that should be the hub." });
  });

  test("apply saves the host name as this machine's name once, and keeps a saved name", async () => {
    const { hedge, machineFile } = await hedgeMachine();
    expect((await hedge(["apply"], "box-a")).code).toBe(0);
    expect(machineFile().name).toBe("box-a");
    expect((await hedge(["apply"], "box-b")).code).toBe(0);
    expect(machineFile().name).toBe("box-a");
  });

  test("the profile's hub wins over the Hub pack's hub.alias, so the pack on a hub saved before hedge hub here reaches the name it gave", async () => {
    const { hedge } = await hedgeMachine({ hub: "new-hub", packs: ["placed", "hub"], settings: { "hub.alias": "old-name" } }, { role: "hub", name: "new-hub" }, ["hub"]);
    expect((await hedge(["settings"], "new-hub")).output).toMatch(/hub\.alias\s.*new-hub/);
  });

  test("a hub that the Hub pack's hub.alias named under another SSH name refuses to take the profile's hub under a new name, and changes nothing", async () => {
    const { profile, hedge, machineFile, pushed } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "old-name" } }, { role: "hub" }, ["hub"]);
    expect(await hedge(["hub", "here", "new-hub"])).toEqual({ code: 1, output: `✗ old-name is the hub already, and moving an existing hub is not supported yet. The hub stays old-name. The pull brought ${profile} up to date, and nothing else changed.` });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("hub");
  });

  test("a hub that the Hub pack's hub.alias names by this machine's name takes the profile's hub", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "hub-1" } }, { role: "hub", name: "hub-1" }, ["hub"]);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a hub that is not an SSH host name fails to load the profile", async () => {
    const { hedge } = await hedgeMachine({ hub: "two words" });
    const result = await hedge(["doctor"]);
    expect(result.code).toBe(1);
    expect(result.output).toEndWith("hedge.json: hub must be the SSH name of a machine");
  });
});

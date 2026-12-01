import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { main } from "../cli.ts";
import type { CommandRunner } from "../adapters/run.ts";
import { filesAdapter } from "../reconciler/apply.ts";
import { isolateGit, spawnGit, template, tempDirs } from "../testing/git.ts";
import { sshHosts } from "../testing/ssh-hosts.ts";
import { movedCode, readLedger } from "../hub/ledger.ts";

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
  const hosts = sshHosts(temp.make("ssh-"));
  const before: { ssh: (line: string) => Promise<void> } = { ssh: async () => {} };
  const capture: CommandRunner = async (command, options) => (await before.ssh(command.at(-1)!), hosts.runner(command, options));
  const hedge = async (args: string[], host = "hub-1", platform: NodeJS.Platform = "linux") => {
    const lines: string[] = [];
    const code = await main(args, { home, engineRoot: engine, platform, env, print: (line) => lines.push(line), run: async () => 0, adapters: () => [filesAdapter], hostname: () => host, capture });
    return { code, output: lines.join("\n") };
  };
  const otherMachine = (name: string, ledger?: string) => {
    const other = temp.make(`${name}-`);
    if (ledger !== undefined) writeLedger(other, ledger);
    mkdirSync(join(other, ".local/share/hedge/engine"), { recursive: true });
    writeFileSync(join(other, ".local/share/hedge/engine/hedge"), 'printf "%s\\n" "$*" >> "$HOME/hedge-runs.log"\n');
    hosts.up(name, other);
    return other;
  };
  return {
    home,
    remote,
    profile,
    hedge,
    hosts,
    before,
    otherMachine,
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

function writeLedger(home: string, text: string) {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), text);
}

const ledgerOf = (home: string) => readFileSync(join(home, ".local/state/hedge/decisions.jsonl"), "utf8");
const stateFiles = (home: string) => existsSync(join(home, ".local/state/hedge")) ? readdirSync(join(home, ".local/state/hedge")).filter((name) => name.includes("decisions")).sort() : [];
const gateEvent = (pr: number) => JSON.stringify({ type: "gate", repository: "example/product", pr, commit: "a".repeat(40), passed: true, machine: "node-2", at: "2026-11-30T12:00:00.000Z" });
const clientOn = (home: string, line: string) => spawnSync("sh", ["-c", line], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
const stoppedFor = (home: string) => {
  const read = clientOn(home, readLedger());
  if (read.status === movedCode) return read.stdout.trim();
  return clientOn(home, 'f="$HOME/.local/state/hedge/decisions.jsonl"; [ ! -e "$f" ] || : >> "$f"').status === 0 ? "writes" : "refuses";
};
const oldClientRead = 'f="$HOME/.local/state/hedge/decisions.jsonl"; [ ! -e "$f" ] || cat "$f"';
const events = [gateEvent(1), gateEvent(2), '{"type":"ga'].join("\n");

const hubless = "Note: Your profile lists devboxes but names no hub, so this machine leaves out 1 item that runs on the hub. Run hedge hub here on the machine that should be the hub.";

const coderWorkspace = (name: string) => ({ CODER: "true", CODER_AGENT_URL: "https://coder.example.com", CODER_WORKSPACE_NAME: name });

describe("hedge hub here", () => {
  test("in a Coder workspace, names the hub by the SSH name coder config-ssh gives it, so every machine reaches it by that name", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["coder.hedge-node-1"] }, {}, [], coderWorkspace("hedge-hub"));
    otherMachine("coder.hedge-node-1");
    hosts.up("coder.hedge-hub", home);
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
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 2, output: "hedge run: placed/placed-worker does not run here: your profile names no hub. Run hedge hub here on the machine that should be the hub." });
    const before = await hedge(["doctor"]);
    expect(before.output).toContain(hubless);

    const named = await hedge(["hub", "here"]);
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, hub-1, on Linux, in your profile and pushed it.");
    expect(named.output).toContain("This machine has it now. Your other machines pick it up at their next hedge update.");
    expect(await pushed()).toMatchObject({ hub: "hub-1", devboxes: ["node-2"] });
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });

    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 0, output: "placed-worker ran" });
    expect((await hedge(["doctor"])).output).not.toContain("names no hub");
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: hub-1, the hub.\nThe hub: hub-1." });
  });

  test("records the hub's system beside its name, and keeps what the profile records for other machines", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub", systems: { "old-hub": "linux" } });
    otherMachine("old-hub");
    hosts.up("my-mac", home);
    const named = await hedge(["hub", "here", "my-mac"], "my-mac", "darwin");
    expect(named.code).toBe(0);
    expect(named.output).toContain("✓ Saved the hub, my-mac, on macOS, in your profile and pushed it.");
    expect(await pushed()).toMatchObject({ hub: "my-mac", systems: { "old-hub": "linux", "my-mac": "darwin" } });
  });

  test("takes the SSH name the other nodes use when the host name differs", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine();
    expect((await hedge(["hub", "here", "my-hub"], "ip-10-0-0-1")).code).toBe(0);
    expect((await pushed()).hub).toBe("my-hub");
    expect(machineFile()).toMatchObject({ name: "my-hub", role: "hub" });
  });

  test("refuses a name that is not an SSH host name, and changes nothing", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine();
    expect(await hedge(["hub", "here", "not a host"])).toEqual({ code: 2, output: "hedge hub: usage: hedge hub here [<ssh name>], or hedge hub status" });
    expect(await hedge(["hub"])).toEqual({ code: 2, output: "hedge hub: usage: hedge hub here [<ssh name>], or hedge hub status" });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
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

describe("hedge hub here moves the decision ledger before it names the hub", () => {
  test("copies the hub's ledger here as it is, has the hub read the copy and write a probe through this machine, then names this machine the hub", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.output).toStartWith("✓ Copied the decision ledger from old-hub.\n✓ old-hub read the copy and wrote a probe through new-hub.\n✓ old-hub takes no more decisions, and its ledger is here as it was.\n✓ Saved the hub, new-hub, on Linux, in your profile and pushed it.");
    expect(moved.code).toBe(0);
    expect(ledgerOf(home)).toBe(events);
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect(stoppedFor(old)).toBe("new-hub");
    expect(await pushed()).toMatchObject({ hub: "new-hub" });
    expect(machineFile()).toMatchObject({ name: "new-hub", role: "hub" });
  });

  test("a hub that does not answer leaves the hub, the ledger and the saved role as they were", async () => {
    const { home, hedge, hosts, machineFile, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    hosts.up("new-hub", home);
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: "✗ Could not read the decision ledger on old-hub: ssh: connect to host old-hub port 22: Connection refused. The hub stays old-hub, and nothing changed." });
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ role: "linux", name: "new-hub" });
    expect(stateFiles(home)).toEqual([]);
  });

  test("a hub whose ledger folder its account cannot search leaves the hub as it was, and never takes the ledger as empty", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    chmodSync(join(old, ".local/state/hedge"), 0o600);
    const moved = await hedge(["hub", "here"], "new-hub");
    chmodSync(join(old, ".local/state/hedge"), 0o700);
    expect(moved).toEqual({ code: 1, output: "✗ Could not read the decision ledger on old-hub: cannot search ~/.local/state/hedge. The hub stays old-hub, and nothing changed." });
    expect((await pushed()).hub).toBe("old-hub");
    expect(stateFiles(home)).toEqual([]);
  });

  test("a hub that cannot reach this machine leaves the hub, the ledger and the saved role as they were", async () => {
    const { home, hedge, otherMachine, machineFile, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: "✓ Copied the decision ledger from old-hub.\n✗ old-hub could not read the copy through new-hub: ssh: connect to host new-hub port 22: Connection refused. The hub stays old-hub, and nothing changed." });
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ role: "linux", name: "new-hub" });
    expect(stateFiles(home)).toEqual([]);
    expect(stateFiles(old)).toEqual(["decisions.jsonl"]);
  });

  test("refuses while this machine's own ledger holds decisions that the hub's lacks, and names both files", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeLedger(home, gateEvent(3) + "\n");
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: `✗ This machine's decision ledger, ${home}/.local/state/hedge/decisions.jsonl, holds decisions that the one on old-hub, ~/.local/state/hedge/decisions.jsonl, lacks. Keep the decisions you need in one of them, move the other aside, and run hedge hub here again. The hub stays old-hub, and nothing changed.` });
    expect(ledgerOf(home)).toBe(gateEvent(3) + "\n");
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("replaces the copy that a stopped move left here, since the hub's ledger holds all of it", async () => {
    const { home, hedge, hosts, otherMachine } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeLedger(home, events.split("\n")[0]!);
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect(ledgerOf(home)).toBe(events);
  });

  test("names the first hub with its own ledger as it is, once a member read it and wrote a probe through this machine", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeLedger(home, events);
    hosts.up("hub-1", home);
    otherMachine("node-2", gateEvent(9) + "\n");
    const named = await hedge(["hub", "here"]);
    expect(named.output).toStartWith("✓ node-2 read the decision ledger and wrote a probe through hub-1.\n✓ Saved the hub, hub-1,");
    expect(ledgerOf(home)).toBe(events);
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a member that cannot reach the first hub leaves the profile without a hub", async () => {
    const { home, hedge, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeLedger(home, events);
    otherMachine("node-2");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: "✗ node-2 could not read the decision ledger through hub-1: ssh: connect to host hub-1 port 22: Connection refused. The profile names no hub yet, and nothing changed." });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
  });

  test("tries each member until one reads the first hub's ledger and writes a probe", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2", "node-3"] });
    hosts.up("hub-1", home);
    otherMachine("node-3");
    const named = await hedge(["hub", "here"]);
    expect(named.output).toStartWith("✓ node-3 read the decision ledger and wrote a probe through hub-1.");
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("on the hub that the profile already names, runs again without a member to check from", async () => {
    const { hedge, pushed } = await hedgeMachine({ hub: "hub-1", devboxes: ["node-2"] }, { name: "hub-1" });
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a member that names itself as the profile's hub is checked like any new hub, and refused when that name reaches another machine", async () => {
    const { home, hedge, otherMachine, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-3"] }, { name: "node-2" });
    const old = otherMachine("old-hub", events);
    otherMachine("node-3");
    const named = await hedge(["hub", "here", "old-hub"], "node-2");
    expect([named.code, named.output]).toEqual([1, "✗ the probe that node-3 wrote through old-hub did not arrive. The hub stays old-hub, and nothing changed."]);
    expect(machineFile()).toMatchObject({ name: "node-2", role: "linux" });
    expect(stateFiles(home)).toEqual([]);
    expect(ledgerOf(old)).toBe(events);
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("on the hub that the profile already names, a rerun leaves a ledger it cannot append to alone", async () => {
    const { home, hedge, pushed } = await hedgeMachine({ hub: "hub-1", devboxes: ["node-2"] }, { name: "hub-1" });
    writeLedger(home, events);
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0o400);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a decision written here while the hub checks the copy refuses the move and leaves no copy behind", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    before.ssh = async (line) => { if (line.includes(".probe")) writeLedger(home, gateEvent(8) + "\n"); };
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.code).toBe(1);
    expect(moved.output).toContain("lacks. Keep the decisions you need in one of them");
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect(ledgerOf(home)).toBe(gateEvent(8) + "\n");
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("refuses a first hub whose own ledger this account cannot append to", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeLedger(home, events);
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0o400);
    hosts.up("hub-1", home);
    otherMachine("node-2");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ This machine's decision ledger, ${home}/.local/state/hedge/decisions.jsonl, cannot be appended to. Give this account write access to it, then run hedge hub here again. The profile names no hub yet, and nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("a second hedge hub here that starts while the first moves the hub refuses, and the first finishes", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    let second: Promise<{ code: number; output: string }> | undefined;
    before.ssh = async () => { second ??= hedge(["hub", "here"], "new-hub"); await second; };
    const first = await hedge(["hub", "here"], "new-hub");
    expect(await second).toEqual({ code: 1, output: `✗ Another hedge hub here runs on this machine (process ${process.pid}). Wait for it to end. The hub stays old-hub, and nothing changed.` });
    expect(first.code).toBe(0);
    expect(ledgerOf(home)).toBe(events);
    expect((await pushed()).hub).toBe("new-hub");
  });

  test("a lock file that a stopped hedge hub here left empty refuses the move and names the file to remove", async () => {
    const { home, hedge, hosts, otherMachine } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/hub-move.lock"), "");
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: `✗ A hedge hub here that stopped left ${home}/.local/state/hedge/hub-move.lock. Remove it, then run hedge hub here again. The hub stays old-hub, and nothing changed.` });
  });

  test("a lock that a stopped hedge hub here left behind refuses the move and names the file to remove", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const gone = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(home, ".local/state/hedge/hub-move.lock"), String(gone));
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: `✗ A hedge hub here that stopped (process ${gone}) left ${home}/.local/state/hedge/hub-move.lock. Remove it, then run hedge hub here again. The hub stays old-hub, and nothing changed.` });
    expect(stateFiles(home)).toEqual([]);
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("a push that the remote rejects keeps the move's commit and the old hub stopped, and the next run refuses until the commit is pushed", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
    const moved = await hedge(["hub", "here"], "new-hub");
    expect([moved.code, moved.output]).toEqual([1, expect.stringContaining("✗ Could not publish the hub: ")]);
    expect(moved.output).toContain("could not push answers");
    expect(moved.output).toContain(`old-hub takes no decisions while this machine's profile holds the move's commit. Push it with git -C ${profile} push and run hedge hub here again to finish the move, or drop it and run hedge hub here on old-hub to take the move back.`);
    expect(stoppedFor(old)).toBe("new-hub");
    expect(JSON.parse(await spawnGit(profile, "show", "HEAD:hedge.json")).hub).toBe("new-hub");
    expect(ledgerOf(home)).toBe(events);
    rmSync(join(remote, "hooks/pre-receive"));
    const again = await hedge(["hub", "here"], "new-hub");
    expect([again.code, again.output]).toEqual([1, expect.stringContaining(`This machine's profile, ${profile}, names new-hub the hub in a commit that its remote lacks, and old-hub takes no decisions for this move. Push it with git -C ${profile} push and run hedge hub here again to finish the move, or drop it and run hedge hub here on old-hub to take the move back`)]);
    await spawnGit(profile, "push", "-q");
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect((await pushed()).hub).toBe("new-hub");
    expect(stoppedFor(old)).toBe("new-hub");
    expect(ledgerOf(home)).toBe(events);
  });

  test("a move whose rejected commit is dropped finishes on the next run, with the old hub still stopped for it", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(1);
    rmSync(join(remote, "hooks/pre-receive"));
    await spawnGit(profile, "reset", "-q", "--keep", "@{upstream}");
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect(ledgerOf(home)).toBe(events);
    expect((await pushed()).hub).toBe("new-hub");
    expect(stoppedFor(old)).toBe("new-hub");
  });

  test("commits of this machine's profile that are not pushed refuse the move before it copies anything", async () => {
    const { home, profile, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeFileSync(join(profile, "notes.md"), "mine\n");
    await spawnGit(profile, "add", "notes.md");
    await spawnGit(profile, "commit", "-q", "-m", "My own change");
    const moved = await hedge(["hub", "here"], "new-hub");
    expect([moved.code, moved.output]).toEqual([1, expect.stringContaining("has commits that its remote lacks")]);
    expect((await spawnGit(profile, "log", "-1", "--format=%s")).trim()).toBe("My own change");
    expect(stateFiles(home)).toEqual([]);
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("this machine's own ledger that turns unreadable while the hub checks the copy refuses the move and leaves no copy behind", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeLedger(home, "");
    before.ssh = async (line) => { if (line.includes(".probe")) chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0o000); };
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(1);
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect((await pushed()).hub).toBe("old-hub");
  });
});

describe("hedge hub here stops writes on the old hub, publishes, and can go back", () => {
  const later = gateEvent(7) + "\n";

  test("a decision written while it prepares is on the new hub, the old hub refuses every client, and each member updates", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    const node = otherMachine("node-2");
    hosts.up("new-hub", home);
    before.ssh = async (line) => { if (line.includes(".probe")) writeFileSync(join(old, ".local/state/hedge/decisions.jsonl"), events + "\n" + later); };
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.code).toBe(0);
    expect(moved.output).toEndWith("✓ node-2 ran hedge update.\n✓ old-hub ran hedge update.");
    expect(ledgerOf(home)).toBe(events + "\n" + later);
    expect(await pushed()).toMatchObject({ hub: "new-hub", devboxes: ["node-2", "old-hub"] });
    expect(readFileSync(join(node, "hedge-runs.log"), "utf8")).toBe("update\n");
    expect(stoppedFor(old)).toBe("new-hub");
    const stale = await hosts.ssh("old-hub", oldClientRead);
    expect([stale.code, stale.stdout]).toEqual([1, ""]);
  });

  test("a publish that fails lets the old hub take decisions again, and keeps the profile as it was", async () => {
    const { home, hedge, hosts, before, otherMachine, changeRemote, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    before.ssh = async (line) => { if (line.includes(".probe")) await changeRemote({ hub: "third-hub" }); };
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.code).toBe(1);
    expect(moved.output).toContain("✗ Could not publish the hub: ");
    expect(moved.output).toEndWith("old-hub takes decisions.");
    expect(stoppedFor(old)).toBe("writes");
    expect(stateFiles(old)).toEqual(["decisions.jsonl"]);
    expect(ledgerOf(home)).toBe(events);
    expect(ledgerOf(old)).toBe(events);
    expect((await pushed()).hub).toBe("third-hub");
  });

  test("a move that stopped after the write stop finishes when it runs again", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeFileSync(join(old, ".local/state/hedge/decisions.jsonl.moved"), "new-hub\n");
    chmodSync(join(old, ".local/state/hedge/decisions.jsonl"), 0);
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect(ledgerOf(home)).toBe(events);
    expect((await pushed()).hub).toBe("new-hub");
  });

  test("on the hub the profile still names, takes back a move that stopped before it published", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "hub-1", devboxes: ["node-2"] }, { name: "hub-1" });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    writeLedger(home, events);
    writeFileSync(join(home, ".local/state/hedge/decisions.jsonl.moved"), "new-hub\n");
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0);
    const back = await hedge(["hub", "here"]);
    expect(back.output).toStartWith("✓ This machine takes decisions again; it had stopped them for a move to new-hub.");
    expect(back.code).toBe(0);
    expect(stoppedFor(home)).toBe("writes");
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect(ledgerOf(home)).toBe(events);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("refuses a second move while another move holds the old hub's write stop", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    writeFileSync(join(old, ".local/state/hedge/decisions.jsonl.moved"), "third-hub\n");
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: "✗ A move of the hub to third-hub is under way. Run hedge hub here on third-hub to finish it, or on old-hub to take it back. The hub stays old-hub, and nothing changed." });
    expect(readFileSync(join(old, ".local/state/hedge/decisions.jsonl.moved"), "utf8")).toBe("third-hub\n");
    expect(stateFiles(home)).toEqual([]);
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("moves back to a former hub, which takes the decisions written since in place of its stopped copy", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["new-hub"] }, { name: "new-hub" });
    writeLedger(home, events);
    writeFileSync(join(home, ".local/state/hedge/decisions.jsonl.moved"), "old-hub\n");
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0);
    const old = otherMachine("old-hub", events + "\n" + later);
    hosts.up("new-hub", home);
    const back = await hedge(["hub", "here"], "new-hub");
    expect(back.code).toBe(0);
    expect(ledgerOf(home)).toBe(events + "\n" + later);
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect(stoppedFor(old)).toBe("new-hub");
    expect(await pushed()).toMatchObject({ hub: "new-hub", devboxes: ["new-hub", "old-hub"] });
  });

  test("a decision that reaches the old hub after it stopped refuses the publish, and the old hub takes decisions again", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    const file = join(old, ".local/state/hedge/decisions.jsonl");
    let stops = 0;
    before.ssh = async (line) => {
      if (!line.includes("exec 3<") || ++stops !== 2) return;
      chmodSync(file, 0o600);
      writeFileSync(file, events + "\n" + later);
      chmodSync(file, 0);
    };
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.code).toBe(1);
    expect(moved.output).toContain("✗ Could not publish the hub: A decision reached old-hub after it stopped taking decisions. Run hedge hub here again to copy it");
    expect(stoppedFor(old)).toBe("writes");
    expect((await pushed()).hub).toBe("old-hub");
    before.ssh = async () => {};
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect(ledgerOf(home)).toBe(events + "\n" + later);
  });

  test("a move back whose push the remote rejects keeps the former hub refusing clients until the push lands", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["new-hub"] }, { name: "new-hub" });
    writeLedger(home, events);
    writeFileSync(join(home, ".local/state/hedge/decisions.jsonl.moved"), "old-hub\n");
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0);
    const old = otherMachine("old-hub", events + "\n" + later);
    hosts.up("new-hub", home);
    writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(1);
    expect(stoppedFor(home)).toBe("old-hub");
    expect(stoppedFor(old)).toBe("new-hub");
    rmSync(join(remote, "hooks/pre-receive"));
    await spawnGit(profile, "push", "-q");
    expect((await hedge(["hub", "here"], "new-hub")).code).toBe(0);
    expect(stoppedFor(home)).toBe("writes");
    expect(ledgerOf(home)).toBe(events + "\n" + later);
    expect((await pushed()).hub).toBe("new-hub");
  });

  test("a move that loses the old hub's write stop to another move says the old hub stays stopped for that move", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ hub: "old-hub" }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    before.ssh = async (line) => { if (line.includes("exec 3<")) writeFileSync(join(old, ".local/state/hedge/decisions.jsonl.moved"), "third-hub\n"); };
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.code).toBe(1);
    expect(moved.output).toContain("old-hub takes no decisions while a move to third-hub runs.");
    expect(stoppedFor(old)).toBe("third-hub");
    expect((await pushed()).hub).toBe("old-hub");
  });

  test("a member whose name is not an SSH host name is named, and the other members still update", async () => {
    const { home, hedge, hosts, otherMachine } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2 ", "node-3"] }, { name: "new-hub" });
    otherMachine("old-hub", events);
    const node = otherMachine("node-3");
    hosts.up("new-hub", home);
    const moved = await hedge(["hub", "here"], "new-hub");
    expect(moved.output).toContain("✗ node-2  is not an SSH host name, so it did not run hedge update. Run hedge update there.");
    expect(moved.output).toEndWith("✓ node-3 ran hedge update.\n✓ old-hub ran hedge update.");
    expect(readFileSync(join(node, "hedge-runs.log"), "utf8")).toBe("update\n");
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

  test("the profile's hub wins over the Hub pack's hub.alias, so the pack reaches the hub that hedge hub here named", async () => {
    const { home, hedge, hosts, otherMachine } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "old-hub" } }, {}, ["hub"]);
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    expect((await hedge(["hub", "here", "new-hub"])).code).toBe(0);
    expect((await hedge(["settings"])).output).toMatch(/hub\.alias\s.*new-hub/);
    expect(ledgerOf(home)).toBe(events);
  });

  test("a hub that is not an SSH host name fails to load the profile", async () => {
    const { hedge } = await hedgeMachine({ hub: "two words" });
    const result = await hedge(["doctor"]);
    expect(result.code).toBe(1);
    expect(result.output).toEndWith("hedge.json: hub must be the SSH name of a machine");
  });
});

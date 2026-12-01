import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import type { CommandRunner } from "../adapters/run.ts";
import { filesAdapter } from "../reconciler/apply.ts";
import { isolateGit, spawnGit, template, tempDirs } from "../testing/git.ts";
import { sshHosts } from "../testing/ssh-hosts.ts";
import { ledgerHub } from "../../packs/hub/lib/hub-transport.ts";
import { saveAnswers } from "../profile/profile.ts";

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
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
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
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(await spawnGit(profile, "status", "--porcelain")).toBe("");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });

    expect(await hedge(["run", "placed/placed-worker"])).toEqual({ code: 0, output: "placed-worker ran" });
    expect((await hedge(["doctor"])).output).not.toContain("names no hub");
    expect(await hedge(["hub", "status"])).toEqual({ code: 0, output: "This machine: hub-1, the hub.\nThe hub: hub-1." });
  });

  test("on a Mac, records the hub's system beside its name, and keeps what the profile records for other machines", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"], systems: { "node-2": "linux" } });
    otherMachine("node-2");
    hosts.up("my-mac", home);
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

describe("hedge hub here places a first hub, and checks that the members reach its ledger", () => {
  const rejectPushes = (remote: string) => {
    writeFileSync(join(remote, "hooks/pre-receive"), "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    chmodSync(join(remote, "hooks/pre-receive"), 0o755);
  };

  test("refuses while the profile names another hub, since moving an existing hub is not supported yet, and changes nothing", async () => {
    const { home, profile, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ hub: "old-hub", devboxes: ["node-2"] }, { name: "new-hub" });
    const old = otherMachine("old-hub", events);
    otherMachine("node-2");
    hosts.up("new-hub", home);
    const head = await spawnGit(profile, "rev-parse", "HEAD");
    expect(await hedge(["hub", "here"], "new-hub")).toEqual({ code: 1, output: "✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub, and nothing changed." });
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(head);
    expect((await pushed()).hub).toBe("old-hub");
    expect(machineFile()).toMatchObject({ role: "linux", name: "new-hub" });
    expect(stateFiles(home)).toEqual([]);
    expect(ledgerOf(old)).toBe(events);
  });

  test("refuses while the Hub pack's hub.alias names another hub and the profile names none, and changes nothing", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "old-hub" } }, {}, ["hub"]);
    otherMachine("old-hub", events);
    hosts.up("new-hub", home);
    expect(await hedge(["hub", "here", "new-hub"])).toEqual({ code: 1, output: "✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub, and nothing changed." });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
    expect((await hedge(["settings"])).output).toMatch(/hub\.alias\s.*old-hub/);
  });

  test("a pull that moves the profile while a member checks the ledger refuses the publish and pushes nothing", async () => {
    const { home, profile, hedge, hosts, before, otherMachine, changeRemote, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    before.ssh = async () => {
      before.ssh = async () => {};
      await changeRemote({ hub: "other-hub" });
      await spawnGit(profile, "pull", "-q", "--ff-only");
    };
    const placed = await hedge(["hub", "here"]);
    expect([placed.code, placed.output]).toEqual([1, expect.stringContaining(`✗ ${profile} changed while hedge hub here ran. Run hedge hub here again.`)]);
    expect((await pushed()).hub).toBe("other-hub");
    expect(machineFile().role).toBe("linux");
    expect((await hedge(["hub", "here"])).output).toBe("✗ other-hub is the hub already, and moving an existing hub is not supported yet. The hub stays other-hub, and nothing changed.");
  });

  test("a push that the remote rejects leaves the saved machine and the remote as they were, and the next run pushes the hub", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    const saved = machineFile();
    rejectPushes(remote);
    const placed = await hedge(["hub", "here"]);
    expect([placed.code, placed.output]).toEqual([1, expect.stringContaining(`✗ ${profile}: could not push answers: remote: protected branch.`)]);
    expect(machineFile()).toEqual(saved);
    expect((await pushed()).hub).toBeUndefined();
    rmSync(join(remote, "hooks/pre-receive"));
    const again = await hedge(["hub", "here"]);
    expect(again.code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a rejected push takes the hub's commit back out of the profile checkout, so the ledger route on this machine keeps the hub it had", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    writeFileSync(join(profile, "notes.txt"), "kept\n");
    rejectPushes(remote);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✓ node-2 read the decision ledger and wrote a probe through hub-1.\n✗ ${profile}: could not push answers: remote: protected branch. Fix that, then try again. Took the hub's commit back out of ${profile}.` });
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")).hub).toBeUndefined();
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(readFileSync(join(profile, "notes.txt"), "utf8")).toBe("kept\n");
    expect(machineFile().role).toBe("linux");
    expect(ledgerHub(home, { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "old-hub" }) }, "hub-1")).toBe("old-hub");
  });

  test("a rejected push after the profile checkout moved on leaves the checkout alone and says how to catch up", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    rejectPushes(remote);
    const hook = join(profile, ".git/hooks/pre-push");
    writeFileSync(hook, "#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE\necho moved > moved.txt && git add moved.txt && git commit -qm 'Moved on' >/dev/null\n");
    chmodSync(hook, 0o755);
    const moved = await hedge(["hub", "here"]);
    expect([moved.code, moved.output]).toEqual([1, expect.stringContaining(`${profile} moved on after the hub's commit, and hedge hub here left it as it is. Run git -C ${profile} pull --rebase.`)]);
    expect(await spawnGit(profile, "log", "-1", "--format=%s")).toBe("Moved on");
    expect(machineFile().role).toBe("linux");
  });

  test("a refusal before the hub's commit keeps an earlier commit of answers that is not pushed yet", async () => {
    const { home, profile, hedge, hosts, otherMachine, changeRemote, before, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")), plan: "codex" }, null, 2) + "\n");
    await spawnGit(profile, "commit", "-qam", "Save Hedge answers");
    before.ssh = async () => { before.ssh = async () => {}; await changeRemote({ systems: { "node-2": "linux" } }); };
    const refused = await hedge(["hub", "here"]);
    expect([refused.code, refused.output]).toEqual([1, expect.stringContaining(`✗ ${profile}: another machine changed systems in your profile while this command ran. Run the command again to change them on top of that.`)]);
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"))).toMatchObject({ plan: "codex", systems: { "node-2": "linux" } });
    expect(await spawnGit(profile, "log", "-1", "--format=%s")).toBe("Save Hedge answers");
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
  });

  test("a rejected push with no new hub commit keeps an earlier commit that names the hub, after another machine's change was pulled", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, changeRemote, before, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    await saveAnswers(profile, { hub: "hub-1", systems: { "hub-1": "linux" } });
    writeFileSync(join(profile, "notes.txt"), "kept\n");
    await spawnGit(profile, "add", "notes.txt");
    await spawnGit(profile, "commit", "-q", "--amend", "-m", "Name the hub by hand");
    before.ssh = async () => { before.ssh = async () => {}; await changeRemote({ plan: "codex" }); rejectPushes(remote); };
    const refused = await hedge(["hub", "here"]);
    expect([refused.code, refused.output]).toEqual([1, expect.stringContaining(`✗ ${profile}: could not push answers: remote: protected branch. Fix that, then try again.`)]);
    expect(await spawnGit(profile, "log", "-1", "--format=%s")).toBe("Name the hub by hand");
    expect(readFileSync(join(profile, "notes.txt"), "utf8")).toBe("kept\n");
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"))).toMatchObject({ hub: "hub-1", plan: "codex" });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("a profile in a folder whose name starts with a space reads the remote's hub from that folder, not from a sibling without the space", async () => {
    const { home, profile, hedge, hosts, otherMachine, machineFile } = await hedgeMachine({ devboxes: ["node-2"] }, { name: "hub-1", role: "hub" });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    for (const folder of [" team", "team"]) mkdirSync(join(profile, folder));
    cpSync(join(profile, "hedge.json"), join(profile, " team/hedge.json"));
    writeFileSync(join(profile, "team/hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")), hub: "hub-1" }, null, 2) + "\n");
    await spawnGit(profile, "add", " team/hedge.json", "team/hedge.json");
    await spawnGit(profile, "commit", "-q", "-m", "Two team profiles");
    await spawnGit(profile, "push", "-q");
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(), profileDir: join(profile, " team") }));
    const named = await hedge(["hub", "here"]);
    expect(named.output).toStartWith("✓ node-2 read the decision ledger and wrote a probe through hub-1.");
  });

  test("a member whose own ledger is a link that loops refuses the hub, and pushes nothing", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    hosts.up("hub-1", home);
    const member = otherMachine("node-2");
    mkdirSync(join(member, ".local/state/hedge"), { recursive: true });
    symlinkSync("decisions.jsonl", join(member, ".local/state/hedge/decisions.jsonl"));
    const refused = await hedge(["hub", "here"]);
    expect([refused.code, refused.output]).toEqual([1, expect.stringMatching(/^✗ node-2 could not read its own decision ledger: .*decisions\.jsonl: Too many levels of symbolic links\. The profile names no hub yet, and nothing changed\.$/)]);
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
  });

  test("after a rejected push, the rerun checks the ledger from a member again, since the remote does not name the hub yet", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    rejectPushes(remote);
    expect((await hedge(["hub", "here"])).code).toBe(1);
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")).hub).toBeUndefined();
    rmSync(join(remote, "hooks/pre-receive"));
    hosts.down("node-2");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: "✗ node-2 could not read the decision ledger through hub-1: ssh: connect to host node-2 port 22: Connection refused. The profile names no hub yet, and nothing changed." });
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
  });

  test("a change to the profile made while a member checks the ledger refuses the publish and keeps the change", async () => {
    const { home, profile, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    const edited = readFileSync(join(profile, "hedge.json"), "utf8").replace('"plan": "claude"', '"plan": "codex"');
    before.ssh = async () => writeFileSync(join(profile, "hedge.json"), edited);
    const placed = await hedge(["hub", "here"]);
    expect([placed.code, placed.output]).toEqual([1, expect.stringContaining(`✗ ${profile}: could not take the changes another machine pushed, because ${profile} has changes that are not committed.`)]);
    expect(readFileSync(join(profile, "hedge.json"), "utf8")).toBe(edited);
    expect((await pushed()).hub).toBeUndefined();
  });

  test("names the first hub with its own ledger as it is, once a member read it and wrote a probe through this machine", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeLedger(home, events);
    hosts.up("hub-1", home);
    otherMachine("node-2", gateEvent(1) + "\n");
    const named = await hedge(["hub", "here"]);
    expect(named.output).toStartWith("✓ node-2 read the decision ledger and wrote a probe through hub-1.\n✓ Saved the hub, hub-1,");
    expect(ledgerOf(home)).toBe(events);
    expect(stateFiles(home)).toEqual(["decisions.jsonl"]);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a member whose own ledger holds a decision that the first hub's ledger lacks refuses the hub, and pushes nothing", async () => {
    const { home, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    writeLedger(home, events);
    hosts.up("hub-1", home);
    const member = otherMachine("node-2", gateEvent(9) + "\n");
    const named = await hedge(["hub", "here"]);
    expect([named.code, named.output]).toEqual([1, `✗ node-2's own decision ledger holds decisions that the ledger on hub-1 lacks or holds in another order. Copy the decisions it needs into the ledger on hub-1, then move that file aside. The profile names no hub yet, and nothing changed.`]);
    expect((await pushed()).hub).toBeUndefined();
    expect(machineFile().role).toBe("linux");
    expect(ledgerOf(home)).toBe(events);
    expect(ledgerOf(member)).toBe(gateEvent(9) + "\n");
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

  test("on the hub that the profile already names, such as after a run that stopped once its push landed, runs again without a member to check from and without a new commit", async () => {
    const { home, remote, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    hosts.down("node-2");
    const commits = await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main")).toBe(commits);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("a machine named like the profile's hub whose machine file is not the hub refuses, and changes nothing", async () => {
    const { home, remote, hedge, hosts, otherMachine, machineFile, pushed } = await hedgeMachine({ hub: "hub-1", systems: { "hub-1": "linux" }, devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    const commits = await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main");
    const before = machineFile();
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: "✗ The profile names hub-1 the hub already, and this machine's file does not hold the hub role. If this is hub-1 and a hedge hub here stopped after its push, run hedge apply; it saves the role. Nothing changed." });
    expect(machineFile()).toEqual(before);
    expect(stateFiles(home)).toEqual([]);
    expect((await pushed()).hub).toBe("hub-1");
    expect(await spawnGit(home, "--git-dir", remote, "rev-list", "--count", "main")).toBe(commits);
    expect((await hedge(["apply"])).code).toBe(0);
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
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
    const { home, hedge, pushed } = await hedgeMachine({ hub: "hub-1", devboxes: ["node-2"] }, { name: "hub-1", role: "hub" });
    writeLedger(home, events);
    chmodSync(join(home, ".local/state/hedge/decisions.jsonl"), 0o400);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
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

  test("refuses when every other member's name is not an SSH host name, so no member can check the ledger", async () => {
    const { home, hedge, hosts, pushed } = await hedgeMachine({ devboxes: ["hub-1", "retired node"] });
    hosts.up("hub-1", home);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: "✗ No member can check the ledger: retired node is not an SSH host name. Fix devboxes in your profile, then run hedge hub here again. The profile names no hub yet, and nothing changed." });
    expect((await pushed()).hub).toBeUndefined();
  });

  test("a hub.alias that the Hub pack left behind after it was turned off holds no ledger, so the first hub is placed", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"], settings: { "hub.alias": "old-hub" } });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("skips a member whose name is not an SSH host name, and checks the ledger from the next member", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["retired node", "node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    const named = await hedge(["hub", "here"]);
    expect(named.output).toStartWith("Note: skipped the member retired node, since it is not an SSH host name.\n✓ node-2 read the decision ledger and wrote a probe through hub-1.");
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a pull that lands after the CLI loads the profile, drops its hub and leaves the Hub pack's hub.alias on another machine, refuses and pushes nothing", async () => {
    const owned = { hub: "hub-1", systems: { "hub-1": "linux" }, devboxes: ["node-2"], packs: ["placed", "hub"], settings: { "hub.alias": "old-hub" } };
    const { home, remote, profile, hedge, hosts, otherMachine, changeRemote, machineFile, pushed } = await hedgeMachine(owned, { name: "hub-1" }, ["hub"]);
    otherMachine("node-2");
    hosts.up("hub-1", home);
    await changeRemote({ devboxes: ["node-2", "node-3"] });
    const gap = join(home, "gap");
    const hook = join(profile, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] && grep -q refs/remotes/origin/main || exit 0\nunset GIT_DIR GIT_INDEX_FILE\nmkdir '${gap}' 2>/dev/null || exit 0\ngit clone -q '${remote}' '${gap}/profile' && cd '${gap}/profile' && grep -v '"hub": "hub-1",' hedge.json > kept.json && mv kept.json hedge.json && git commit -qam 'Drop the hub' && git push -q\n`);
    chmodSync(hook, 0o755);
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: "✗ old-hub is the hub already, and moving an existing hub is not supported yet. The hub stays old-hub, and nothing changed." });
    expect((await pushed()).hub).toBeUndefined();
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"))).toMatchObject({ devboxes: ["node-2", "node-3"], settings: { "hub.alias": "old-hub" } });
    expect(JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8")).hub).toBeUndefined();
    expect(await spawnGit(profile, "rev-parse", "HEAD")).toBe(await spawnGit(home, "--git-dir", remote, "rev-parse", "main"));
    expect(machineFile().role).toBe("linux");
  });

  test("a profile in a folder of its repository gets the hub in that folder's hedge.json, and the repository's own hedge.json stays as it was", async () => {
    const { home, remote, profile, hedge, hosts, otherMachine, machineFile } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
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

  test("on the hub that the profile already names, a member name that is not an SSH host name does not stop the rerun", async () => {
    const { hedge, machineFile, pushed } = await hedgeMachine({ hub: "hub-1", systems: { "hub-1": "linux" }, devboxes: ["retired node"] }, { name: "hub-1", role: "hub" });
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
    expect(machineFile()).toMatchObject({ name: "hub-1", role: "hub" });
  });

  test("refuses a first hub whose ledger is a link to nothing or a directory, and pushes nothing", async () => {
    for (const plant of [(path: string) => symlinkSync(`${path}.gone`, path), (path: string) => mkdirSync(path)]) {
      const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
      const ledger = join(home, ".local/state/hedge/decisions.jsonl");
      mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
      plant(ledger);
      hosts.up("hub-1", home);
      otherMachine("node-2");
      expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ This machine's decision ledger, ${ledger}, is not a file. Move it away, then run hedge hub here again. The profile names no hub yet, and nothing changed.` });
      expect((await pushed()).hub).toBeUndefined();
    }
  });

  test("names a first hub whose ledger is a link to a file this account can append to, and keeps the link and the file as they are", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    const ledger = join(home, ".local/state/hedge/decisions.jsonl");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, "kept.jsonl"), events);
    symlinkSync(join(home, "kept.jsonl"), ledger);
    hosts.up("hub-1", home);
    otherMachine("node-2");
    expect((await hedge(["hub", "here"])).code).toBe(0);
    expect(lstatSync(ledger).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, "kept.jsonl"), "utf8")).toBe(events);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("refuses a first hub without members when this account cannot write where its ledger goes", async () => {
    const { home, hedge, pushed } = await hedgeMachine();
    const state = join(home, ".local/state");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o500);
    try {
      expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ This account cannot write to ${state}, where the decision ledger goes. Give it write access, then run hedge hub here again. The profile names no hub yet, and nothing changed.` });
    } finally {
      chmodSync(state, 0o700);
    }
    expect((await pushed()).hub).toBeUndefined();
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

  test("a second hedge hub here that starts while the first places the hub refuses, and the first finishes", async () => {
    const { home, hedge, hosts, before, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    let second: Promise<{ code: number; output: string }> | undefined;
    before.ssh = async () => { second ??= hedge(["hub", "here"]); await second; };
    const first = await hedge(["hub", "here"]);
    expect(await second).toEqual({ code: 1, output: `✗ Another hedge hub here runs on this machine (process ${process.pid}). Wait for it to end. The profile names no hub yet, and nothing changed.` });
    expect(first.code).toBe(0);
    expect((await pushed()).hub).toBe("hub-1");
  });

  test("a lock file that a stopped hedge hub here left empty refuses and names the file to remove", async () => {
    const { home, hedge, hosts, otherMachine } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/hub-move.lock"), "");
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ A hedge hub here that stopped left ${home}/.local/state/hedge/hub-move.lock. Remove it, then run hedge hub here again. The profile names no hub yet, and nothing changed.` });
  });

  test("a lock that a stopped hedge hub here left behind refuses and names the file to remove", async () => {
    const { home, hedge, hosts, otherMachine, pushed } = await hedgeMachine({ devboxes: ["node-2"] });
    otherMachine("node-2");
    hosts.up("hub-1", home);
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const gone = Bun.spawnSync(["true"]).pid;
    writeFileSync(join(home, ".local/state/hedge/hub-move.lock"), String(gone));
    expect(await hedge(["hub", "here"])).toEqual({ code: 1, output: `✗ A hedge hub here that stopped (process ${gone}) left ${home}/.local/state/hedge/hub-move.lock. Remove it, then run hedge hub here again. The profile names no hub yet, and nothing changed.` });
    expect((await pushed()).hub).toBeUndefined();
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
    const { home, hedge, hosts } = await hedgeMachine({ packs: ["placed", "hub"], settings: { "hub.alias": "old-name" } }, { role: "hub" }, ["hub"]);
    writeLedger(home, events);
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

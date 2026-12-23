import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { boxHome, boxMachineFile, engineRoot, fakeMachine, hedgeSetup, githubRepo, machineFile, pushedAnswers, remote, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

describe("hedge devbox add with a hub", () => {
  async function withHub(hub = "coder.hedge-hub", legacy = false) {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
    const profile = profilePath(home);
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    const topology = legacy ? { packs: [...answers.packs, "hub"], settings: { ...answers.settings, "hub.alias": hub } } : { hub };
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, ...topology }, null, 2) + "\n");
    await spawnGit(profile, "commit", "-q", "-am", "Name the hub");
    await spawnGit(profile, "push", "-q");
    const io = scripted([]);
    const options = { home, engineRoot, platform: "linux" as const, print: io.terminal.print, terminal: io.terminal };
    return { home, io, add: (host: string, box: ReturnType<typeof fakeMachine>) => main(["devbox", "add", host], { ...options, setup: { machine: box.machine } }) };
  }

  test("adding the hub from a profile using hub.alias makes its link read-only", async () => {
    const { home, add } = await withHub("coder.hedge-hub", true);
    const box = fakeMachine(home);
    expect(await add("coder.hedge-hub", box)).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access read-only");
  });

  test("a hub alias added as a devbox still gets read-only access", async () => {
    const { home, add } = await withHub("hedge-hub");
    const box = fakeMachine(home);
    expect(await add("coder.hedge-hub", box)).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access read-only");
  });

  test("adding a node from the hub limits only the link back to the hub", async () => {
    const { home, add } = await withHub();
    const file = join(home, ".config/hedge/machine.json");
    writeFileSync(file, JSON.stringify({ ...machineFile(home), role: "hub", name: "coder.hedge-hub" }));
    const box = fakeMachine(home, {}, { connectHere: true });
    expect(await add("coder.hedge-node-1", box)).toBe(0);
    expect(remote(box)).toContain("t3 environment link https://here.relay.example --pairing-code HERECODE --access read-only");
    const local = box.calls.map((call) => call.command.join(" "));
    expect(local).toContain("t3 pair --ttl 5m --label coder.hedge-node-1 --scope orchestration:read");
    expect(local).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
  });

  test("hedge devbox add lists the node in the profile, and the hub takes it before the node asks it for a credential and links it in T3 Code once the node runs T3", async () => {
    const { home, io, add } = await withHub();
    const box = fakeMachine(home);
    expect(await add("coder.hedge-node-1", box)).toBe(0);
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1"]);
    expect(box.hubUpdates).toEqual(["coder.hedge-hub"]);
    expect(box.credentials).toEqual([{ node: "coder.hedge-node-1", issued: true }]);
    expect(io.output()).toContain("✓ The hub, coder.hedge-hub, took coder.hedge-node-1: its disk watch, tunnels and credentials include it now.");
    expect(box.hubLinked).toEqual(["coder.hedge-node-1"]);
    expect(io.output()).toContain("✓ The hub, coder.hedge-hub, linked coder.hedge-node-1 in T3 Code.\n\ncoder.hedge-node-1 is your devbox now.");

    const down = fakeMachine(home, {}, { hubDown: true });
    expect(await add("coder.hedge-node-2", down)).toBe(0);
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1", "coder.hedge-node-2"]);
    expect(io.output()).toContain("· The hub, coder.hedge-hub, did not answer. It takes coder.hedge-node-2 at its next hedge update, or run hedge update there now.");
    expect(io.output()).toContain(`· The hub, coder.hedge-hub, has not linked coder.hedge-node-2 in T3 Code yet. To link it, run ssh coder.hedge-hub 'PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; hedge peers link coder.hedge-node-2' now.\n\ncoder.hedge-node-2 is your devbox now.`);

    const failing = fakeMachine(home, {}, { hubUpdateFails: "hedge update: /home/nora/.local/share/hedge/engine has local changes." });
    expect(await add("coder.hedge-node-3", failing)).toBe(0);
    expect(io.output()).toContain("▶ The hub, coder.hedge-hub, takes coder.hedge-node-3 with hedge update there. This can take some minutes.\n· The hub, coder.hedge-hub, could not update: hedge update: /home/nora/.local/share/hedge/engine has local changes. Fix that there and run hedge update there; it takes coder.hedge-node-3 then.");
  });

  async function addWhileElsewhere(change: (file: Record<string, unknown>) => Record<string, unknown>) {
    const { home, io, add } = await withHub("coder.old-hub");
    const elsewhere = temp.make("elsewhere-");
    await spawnGit(elsewhere, "clone", "-q", githubRepo(home, "nora/nora-hedge"), ".");
    writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify(change(JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"))), null, 2) + "\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Elsewhere");
    const pushed = join(elsewhere, ".git/pushed-there");
    writeFileSync(join(profilePath(home), ".git/hooks/reference-transaction"), `#!/bin/sh\n[ "$1" = committed ] && grep -q ' ORIG_HEAD$' || exit 0\n[ -e '${pushed}' ] && exit 0\ntouch '${pushed}'\nunset GIT_DIR GIT_INDEX_FILE\ncd '${elsewhere}' && git push -q\n`, { mode: 0o755 });
    const box = fakeMachine(home);
    return { home, io, box, code: await add("coder.hedge-node-1", box) };
  }

  test("hedge devbox add tells the hub that another machine named while it listed the node", async () => {
    const { home, io, box, code } = await addWhileElsewhere((file) => ({ ...file, hub: "coder.new-hub" }));
    expect(code).toBe(0);
    expect(box.hubUpdates).toEqual(["coder.new-hub"]);
    expect(io.output()).toContain("The hub, coder.new-hub, took coder.hedge-node-1");
    expect(await pushedAnswers(home)).toMatchObject({ hub: "coder.new-hub", devboxes: ["coder.hedge-node-1"] });
  });

  test("hedge devbox add publishes nothing when another machine pushed a profile that does not load while it listed the node", async () => {
    const { home, io, box, code } = await addWhileElsewhere((file) => ({ ...file, plan: "none" }));
    expect(code).toBe(1);
    expect(io.output()).toContain("plan must be claude, codex, or both");
    expect(box.hubUpdates).toEqual([]);
    expect(await pushedAnswers(home)).toMatchObject({ plan: "none" });
    expect(await pushedAnswers(home)).not.toHaveProperty("devboxes");
  });

  test("hedge devbox add pushes the node on the next run when the push of the profile failed", async () => {
    const { home, io, add } = await withHub();
    const rejecting = join(githubRepo(home, "nora/nora-hedge"), "hooks/pre-receive");
    writeFileSync(rejecting, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect(await add("coder.hedge-node-1", fakeMachine(home))).toBe(1);
    expect(io.output()).toContain("could not push answers");
    rmSync(rejecting);
    const box = fakeMachine(home);
    expect(await add("coder.hedge-node-1", box)).toBe(0);
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1"]);
    expect(box.credentials).toEqual([{ node: "coder.hedge-node-1", issued: true }]);
    expect(io.output()).toContain("✓ The hub, coder.hedge-hub, took coder.hedge-node-1");
  });

  test("hedge devbox add refuses a name the hub cannot use, or a pool box name, before it saves or publishes anything", async () => {
    const { home, io, add } = await withHub();
    const before = await pushedAnswers(home);
    for (const host of ["worker_1", "Node-1", "box-7"]) {
      const box = fakeMachine(home);
      expect(await add(host, box)).toBe(2);
      expect(remote(box)).toEqual([]);
    }
    expect(io.output()).toContain("hedge devbox: worker_1 is not a name the hub can use. Give the devbox an SSH name in ~/.ssh/config of lowercase letters, digits, dots and dashes, starting with a letter or a digit.");
    expect(io.output()).toContain("hedge devbox: Node-1 is not a name the hub can use.");
    expect(io.output()).toContain("hedge devbox: box-7 is a pool box name. Names that start with box- are kept for the boxes the hub starts; give the devbox another SSH name.");
    expect(await pushedAnswers(home)).toEqual(before);
    expect(machineFile(home).devboxes).toEqual([]);
  });

  test("hedge devbox add names the box by the SSH name the profile lists, keeps the rest of a role file there, and stops when the box already has another name", async () => {
    const { home, io, add } = await withHub();
    expect(await add("coder.hedge-node-1", fakeMachine(home))).toBe(0);
    expect(boxMachineFile(home, "coder.hedge-node-1")).toEqual({ schema: 1, role: "devbox", name: "coder.hedge-node-1", os: "linux" });

    const unnamed = join(boxHome(home, "node-2"), ".config/hedge");
    mkdirSync(unnamed, { recursive: true });
    writeFileSync(join(unnamed, "machine.json"), JSON.stringify({ schema: 1, role: "linux", coder: true }));
    expect(await add("node-2", fakeMachine(home))).toBe(0);
    expect(boxMachineFile(home, "node-2")).toEqual({ schema: 1, role: "linux", coder: true, name: "node-2", os: "linux" });

    const named = join(boxHome(home, "node-3"), ".config/hedge");
    mkdirSync(named, { recursive: true });
    writeFileSync(join(named, "machine.json"), JSON.stringify({ schema: 1, role: "devbox", name: "old-node" }));
    const box = fakeMachine(home);
    expect(await add("node-3", box)).toBe(1);
    expect(io.output()).toContain("hedge: node-3 already calls itself old-node in ~/.config/hedge/machine.json. Run hedge machine add old-node to keep that name, or set its name there to node-3 and run hedge machine add node-3 again.");
    expect(boxMachineFile(home, "node-3").name).toBe("old-node");
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1", "node-2"]);
    expect(box.hubUpdates).toEqual([]);
  });

  test("hedge devbox add reads the box's role file and T3 Connect state apart from the host key warning ssh prints when it first reaches the box", async () => {
    const { home, add } = await withHub();
    const folder = join(boxHome(home, "node-4"), ".config/hedge");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "machine.json"), JSON.stringify({ schema: 1, role: "linux" }));
    const box = fakeMachine(home, { "box:t3": 1 });
    expect(await add("node-4", box)).toBe(0);
    expect(boxMachineFile(home, "node-4")).toEqual({ schema: 1, role: "linux", name: "node-4", os: "linux" });
  });

  test("hedge devbox add for the hub itself lists it once and asks nothing of a hub", async () => {
    const { home, add } = await withHub();
    const box = fakeMachine(home);
    expect(await add("coder.hedge-hub", box)).toBe(0);
    expect(await add("coder.hedge-hub", box)).toBe(0);
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-hub"]);
    expect(box.hubUpdates).toEqual([]);
    expect(box.hubLinked).toEqual([]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { gitEnv, isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { hubHolder, loadMachine, loadProfile, saveMachine } from "../profile/profile.ts";
import { hubLater, hubUnknown, noHubYet, olderHubHere } from "./first-hub.ts";
import { boxHome, boxMachineFile, engineRoot, fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers, scripted, stopFakeProcesses, until } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(async () => {
  await stopFakeProcesses();
  temp.cleanup();
});

const explainerHeadline = "One of your machines is the hub";
const question = "Make node-2, the machine you add now, your hub?";
const added = "node-2 is your devbox now. It runs your profile, and T3 Code here and there can reach each other.";

async function hedgeWithoutHub() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  return home;
}

const profileDir = async (home: string) => (await loadMachine(home))!.profileDir!;

async function publishProfile(home: string, change: (answers: Record<string, unknown>) => Record<string, unknown> | string) {
  const elsewhere = join(temp.make("elsewhere-"), "profile");
  await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
  const changed = change(JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8")));
  writeFileSync(join(elsewhere, "hedge.json"), typeof changed === "string" ? changed : JSON.stringify(changed, null, 2) + "\n");
  await spawnGit(elsewhere, "commit", "-q", "-am", "Change the profile elsewhere");
  await spawnGit(elsewhere, "push", "-q");
}

const publishHub = (home: string, hub: string) => publishProfile(home, (answers) => ({ ...answers, hub }));

const hubOnBranch = async (home: string, branch: string) => JSON.parse(await spawnGit(home, "--git-dir", githubRepo(home, "nora/nora-hedge"), "show", `${branch}:hedge.json`)).hub;

type Remote = { host: string; line: string; timeoutMs?: number };

type Placement = number | { code: number; output: string };

function machineThatPlaces(home: string, onPlace: (remote: Remote) => Promise<Placement>) {
  const box = fakeMachine(home);
  const placed: Remote[] = [];
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    const line = command[0] === "ssh" ? (command.at(-1) ?? "") : "";
    if (!line.includes("hedge hub here")) return exec(command, options);
    const remote = { host: command.at(-2)!, line, timeoutMs: options?.timeoutMs };
    placed.push(remote);
    const placement = await onPlace(remote);
    return typeof placement === "number" ? { code: placement, output: "", stdout: "" } : { ...placement, stdout: placement.output };
  };
  return { box, placed };
}

const nodeIdentity = { GIT_AUTHOR_NAME: gitEnv.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: gitEnv.GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME: gitEnv.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: gitEnv.GIT_COMMITTER_EMAIL };

async function addWithRealNode(home: string, beforePlacement: () => Promise<void> = () => Promise.resolve()) {
  const io = scripted([""]);
  const box = fakeMachine(home, {}, { node: {}, boxEnv: nodeIdentity });
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    if (command[0] === "ssh" && command.at(-1)?.includes("hedge hub here")) await beforePlacement();
    return exec(command, options);
  };
  const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } });
  return { code, output: io.output() };
}

async function localHub(home: string) {
  return hubHolder(await loadProfile(await profileDir(home))) ?? "no hub";
}

async function add(home: string, host: string, replies: string[], options: { platform?: "linux" | "darwin"; interactive?: boolean; place?: (remote: Remote) => Promise<Placement>; duringAdd?: () => Promise<void> } = {}) {
  const io = scripted(replies);
  const { box, placed } = machineThatPlaces(home, options.place ?? (async (remote) => (await publishHub(home, remote.host), 0)));
  if (options.duringAdd) {
    const linkStep = box.machine.exec;
    let done = false;
    box.machine.exec = async (command, run) => {
      if (!done && io.output().includes("▶ Link T3 Code here")) await options.duringAdd!(), (done = true);
      return linkStep(command, run);
    };
  }
  const applied: string[] = [];
  const apply = async () => (applied.push(await localHub(home)), 0);
  const code = await main(["machine", "add", host], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts, placed, applied };
}

async function remoteThatFails(home: string, how: "exec sleep 600" | "exit 1") {
  const script = join(temp.make("upload-pack-"), "upload-pack");
  writeFileSync(script, `#!/bin/sh\n[ -e "$0.armed" ] && [ ! -e "$0.failed" ] && { : > "$0.failed"; ${how}; }\nexec git upload-pack "$@"\n`, { mode: 0o755 });
  await spawnGit(await profileDir(home), "config", "remote.origin.uploadpack", script);
  return { arm: () => writeFileSync(`${script}.armed`, ""), failed: () => existsSync(`${script}.failed`) };
}

async function addWhileFetchStalls(home: string, interactive: boolean) {
  const remote = await remoteThatFails(home, "exec sleep 600");
  const io = scripted([]);
  const box = fakeMachine(home);
  const exec = box.machine.exec;
  box.machine.exec = async (command, run) => ((interactive || io.output().includes(added)) && remote.arm(), exec(command, run));
  const adding = main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive, apply: async () => 0, setup: { machine: box.machine } });
  await until(() => remote.failed() && box.openConnections() === 1);
  await box.passTime(59_999);
  const openBeforeDeadline = box.openConnections();
  await box.passTime(1);
  return { code: await adding, openBeforeDeadline, output: io.output(), prompts: io.prompts };
}

const fetchFailed = (dir: string) => `${hubUnknown}: ${dir}: git fetch failed or took more than a minute, so Hedge cannot tell which hub origin names. Run git -C ${dir} fetch to see why.`;

describe("hedge machine add in a Hedge without a hub", () => {
  test("the first add explains the hub, asks whether the added machine is the hub, and places the hub on the added machine once the add is done", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""]);
    expect(result.code).toBe(0);
    const explained = result.output.indexOf(explainerHeadline);
    const asked = result.output.indexOf(question);
    const addedAt = result.output.indexOf(added);
    const placed = result.output.indexOf("▶ Make node-2 your hub");
    expect([explained > 0, asked > explained, addedAt > asked, placed > addedAt]).toEqual([true, true, true, true]);
    expect(result.prompts).toEqual(["Make node-2, the machine you add now, your hub? It stays on, so the hub's jobs never wait. (Y/n) "]);
    expect(result.placed).toEqual([{ host: "node-2", line: expect.stringContaining(`export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; hedge hub here node-2 --branch main`), timeoutMs: 15 * 60_000 }]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(result.output).toEndWith("▶ Make node-2 your hub\n· node-2 is your hub now. Run hedge update on this machine, so it leaves the hub's jobs to node-2.");
    expect(result.applied).toEqual([]);
    expect(await localHub(home)).toBe("no hub");
    expect((await loadMachine(home))!.role).not.toBe("hub");
  });

  test("the next add from the same terminal takes the hub that the added machine published, and asks nothing", async () => {
    const home = await hedgeWithoutHub();
    expect((await add(home, "node-2", [""])).code).toBe(0);
    const later = await add(home, "node-3", []);
    expect(later.code).toBe(0);
    expect(later.output).not.toContain(explainerHeadline);
    expect(later.prompts).toEqual([]);
    expect(later.placed).toEqual([]);
  });

  test("an add with its input closed, such as one an agent runs in the background, asks nothing and says after the add when no hub is named, so the agent asks in the chat", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [], { interactive: false });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.output).toEndWith(`${added}\n${noHubYet("main")}`);
    expect(result.prompts).toEqual([]);
    expect(result.placed).toEqual([]);

    const named = await hedgeWithoutHub();
    const late = await add(named, "node-2", [], { interactive: false, duringAdd: () => publishHub(named, "other-hub") });
    expect(late.code).toBe(0);
    expect(late.output).toEndWith(added);
  });

  test("a closed-input add whose profile remote goes away, holds no object, or lists devboxes that are not SSH hosts says Hedge cannot tell whether a hub is named, never that none is", async () => {
    const gone = await hedgeWithoutHub();
    const away = await add(gone, "node-2", [], { interactive: false, duringAdd: async () => renameSync(githubRepo(gone, "nora/nora-hedge"), `${githubRepo(gone, "nora/nora-hedge")}.away`) });
    expect(away.code).toBe(0);
    expect(away.output).toEndWith(fetchFailed(await profileDir(gone)));

    for (const published of [() => "null\n", (answers: Record<string, unknown>) => ({ ...answers, devboxes: "node-2" }), (answers: Record<string, unknown>) => ({ ...answers, devboxes: ["node-2", 7] })]) {
      const broken = await hedgeWithoutHub();
      const result = await add(broken, "node-2", [], { interactive: false, duringAdd: () => publishProfile(broken, published) });
      expect(result.code).toBe(0);
      expect(result.output).toEndWith(`${added}\n${hubUnknown}: ${await profileDir(broken)}: the hedge.json on origin is not a profile Hedge can read, so Hedge cannot tell which hub it names.`);
      expect(result.output).not.toContain("No hub is named yet");
    }
  });

  test("a closed-input add stops a stalled fetch of the profile remote at one minute and says Hedge cannot tell whether a hub is named", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWhileFetchStalls(home, false);
    expect(result.openBeforeDeadline).toBe(1);
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${fetchFailed(await profileDir(home))}`);
  });

  test("an add in a terminal whose profile fetch stalls asks no hub question, stops the fetch at one minute, and adds the machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWhileFetchStalls(home, true);
    expect(result.openBeforeDeadline).toBe(1);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.output).toContain(`${fetchFailed(await profileDir(home))}\n`);
    expect(result.output).toEndWith(added);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("an add in a terminal whose profile remote cannot be fetched asks no hub question and adds the machine", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const remote = await remoteThatFails(home, "exit 1");
    remote.arm();
    const result = await add(home, "node-2", []);
    expect(remote.failed()).toBe(true);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).toContain(`${fetchFailed(dir)}\n`);
    expect(result.output).toEndWith(added);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("saying no places no hub, and says to run hedge hub here on the hub, then hedge update on the added machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", ["n"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`${hubLater("node-2")}\n`);
    expect(result.output).toEndWith(added);
    expect(result.placed).toEqual([]);
    expect(result.applied).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("an add from a Mac asks the same question and places the hub on the added machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""], { platform: "darwin" });
    expect(result.code).toBe(0);
    expect(result.output).toContain("A Mac cannot be the hub");
    expect(result.placed.map((remote) => remote.host)).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
  });

  test("Ctrl-C at the hub question stops the add as any other stop does, before it touches the new machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(130);
    expect(result.output).toEndWith("Stopped. Run hedge machine add node-2 again; it starts again from the start.");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(false);
  });

  test("yes runs the real hedge hub here on the added machine, which publishes it as the hub and saves its hub role", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWithRealNode(home);
    expect(result.code).toBe(0);
    expect(result.output).toContain("▶ Make node-2 your hub\n✓ Saved the hub, node-2, on Linux, in your profile and pushed it.");
    expect(result.output).toEndWith("· node-2 is your hub now. Run hedge update on this machine, so it leaves the hub's jobs to node-2.");
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
  });

  test("a hub that another machine names while the add runs is taken as the hub, and nothing is placed", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""], { duringAdd: () => publishHub(home, "other-hub") });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith("▶ Make node-2 your hub\n· other-hub became your hub while the add ran, so Hedge places no hub on node-2. Run hedge update on this machine to take it.");
    expect(result.placed).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
  });

  test("a hub named just before the placement makes the real hedge hub here refuse, the hub stays, and the add names the command to run", async () => {
    const home = await hedgeWithoutHub();
    let published = false;
    const result = await addWithRealNode(home, async () => void (published || (await publishHub(home, "other-hub"), (published = true))));
    expect(result.code).toBe(1);
    expect(result.output).toContain("✗ other-hub is the hub already, and moving an existing hub is not supported yet. The hub stays other-hub.");
    expect(result.output).toEndWith("✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub here node-2 --branch main on node-2, then hedge update on this machine.");
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("a placement that fails prints what hedge hub here said and always names the command to run there, then hedge update here", async () => {
    const refused = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => ({ code: 1, output: "✗ Something stopped it.\n" }) });
    expect(refused.code).toBe(1);
    expect(refused.output).toEndWith("✗ Something stopped it.\n✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub here node-2 --branch main on node-2, then hedge update on this machine.");
    expect(refused.applied).toEqual([]);

    const unreached = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => 255 });
    expect(unreached.code).toBe(1);
    expect(unreached.output).toEndWith("▶ Make node-2 your hub\n✗ hedge hub here on node-2 exited with 255. Run hedge hub here node-2 --branch main on node-2, then hedge update on this machine.");
  });

  test("an added machine on an older Hedge, which would replace a hub, refuses the placement, keeps the hub another machine named, and the add says what to run by hand", async () => {
    const home = await hedgeWithoutHub();
    const olderHedge = async (remote: Remote) => {
      await publishHub(home, "other-hub");
      if (/hedge hub here \S+ \S/.test(remote.line)) return { code: 2, output: `hedge hub: ${olderHubHere}\n` };
      return await publishHub(home, remote.host), 0;
    };
    const result = await add(home, "node-2", [""], { place: olderHedge });
    expect(result.code).toBe(1);
    expect(result.placed.map((remote) => remote.host)).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
    expect(result.output).not.toContain(olderHubHere);
    expect(result.output).toEndWith("▶ Make node-2 your hub\n✗ node-2 runs an older Hedge, which can replace a hub that another machine placed, so Hedge placed no hub there. Run hedge update on node-2. Once hedge hub status on node-2 names no hub, run hedge hub here node-2 there, then hedge update on this machine.");
  });

  test("an add from a profile that tracks another branch than the added machine places no hub on either branch, and says why", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    await spawnGit(dir, "push", "-q", "origin", "main:team");
    await spawnGit(dir, "switch", "-q", "-c", "team", "--track", "origin/team");
    const result = await addWithRealNode(home);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`, not team, so hedge hub here would name the hub on another branch than your other machines read.`);
    expect(result.output).toEndWith("✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub here node-2 --branch team on node-2, then hedge update on this machine.");
    expect(result.output).not.toContain("is your hub now");
    expect([await hubOnBranch(home, "main"), await hubOnBranch(home, "team")]).toEqual([undefined, undefined]);
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("the skill asks the hub question on the line that a closed-input add prints in a Hedge without a hub", () => {
    const skill = readFileSync(join(engineRoot, "packs/base/skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    expect(skill).toContain(`prints a line that starts with \`${noHubYet("main").split(" on the ")[0]}\``);
  });
});

describe("hedge machine add in a Hedge with a hub", () => {
  async function hubWithoutUpstream() {
    const home = await hedgeWithoutHub();
    await saveMachine(home, { ...(await loadMachine(home))!, role: "hub" });
    await publishProfile(home, (answers) => ({ ...answers, packs: [...(answers.packs as string[]), "hub"], settings: { ...(answers.settings as object), "hub.alias": "" } }));
    const dir = await profileDir(home);
    await spawnGit(dir, "pull", "-q");
    await spawnGit(dir, "branch", "--unset-upstream");
    await spawnGit(dir, "config", "push.default", "current");
    return home;
  }

  test("an add on the hub whose profile pushes to the current branch without an upstream asks nothing, fetches nothing, and adds the machine", async () => {
    const home = await hubWithoutUpstream();
    const remote = await remoteThatFails(home, "exit 1");
    remote.arm();
    const result = await add(home, "node-2", []);
    expect(remote.failed()).toBe(false);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).not.toContain(hubUnknown);
    expect(result.output).toEndWith(added);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("an add whose profile has no upstream and names no hub says Hedge cannot tell, asks nothing, and adds the machine", async () => {
    const home = await hubWithoutUpstream();
    await saveMachine(home, { ...(await loadMachine(home))!, role: "linux" });
    const dir = await profileDir(home);
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).toContain(`${hubUnknown}: ${dir} tracks no branch of a remote, so Hedge cannot tell which hub your other machines read. Set one with git -C ${dir} branch --set-upstream-to origin/<branch>.\n`);
    expect(result.output).toEndWith(added);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("a machine that holds the hub role in its own file counts as the hub, so the add asks nothing", async () => {
    const home = await hedgeWithoutHub();
    await saveMachine(home, { ...(await loadMachine(home))!, role: "hub" });
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(question);
    expect(result.placed).toEqual([]);
  });
});

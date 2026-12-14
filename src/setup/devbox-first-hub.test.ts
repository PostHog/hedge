import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { gitEnv, isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { hubHolder, loadMachine, loadProfile, saveMachine } from "../profile/profile.ts";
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
const cannotTell = "· Hedge cannot tell whether a hub is named";
const noHubOnMain = "· No hub is named yet on the main branch of your profile. hedge explain hub says what the hub is, and hedge hub place node-2 makes node-2 the hub.";
const olderUsage = "hedge hub: usage: hedge hub here [<ssh name>], or hedge hub status";
const older = "▶ Make node-2 your hub\n✗ node-2 runs an older Hedge, which can replace a hub that another machine placed, so Hedge placed no hub there. Run hedge update on node-2, after you point your profile at a newer engine if it pins an older one, then run hedge hub place node-2 here.";
const placedNow = "· node-2 is your hub now. Run hedge update on this machine, so it leaves the hub's jobs to node-2.";

async function unlistedLinuxWithoutHub() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  return home;
}

async function hedgeWithoutHub() {
  const home = await unlistedLinuxWithoutHub();
  await saveMachine(home, { ...(await loadMachine(home))!, name: "home-1" });
  await publishProfile(home, (answers) => ({ ...answers, devboxes: ["home-1"] }));
  await spawnGit(await profileDir(home), "pull", "-q");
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

type Remote = { host: string; line: string };

type Placement = number | { code: number; output: string };

function machineThatPlaces(home: string, onPlace: (remote: Remote) => Promise<Placement>) {
  const box = fakeMachine(home);
  const placed: Remote[] = [];
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    const line = command[0] === "ssh" ? (command.at(-1) ?? "") : "";
    if (!line.includes("hedge hub here")) return exec(command, options);
    const remote = { host: command.at(-2)!, line };
    placed.push(remote);
    const placement = await onPlace(remote);
    return typeof placement === "number" ? { code: placement, output: "", stdout: "" } : { ...placement, stdout: placement.output };
  };
  return { box, placed };
}

const nodeIdentity = { GIT_AUTHOR_NAME: gitEnv.GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: gitEnv.GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME: gitEnv.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: gitEnv.GIT_COMMITTER_EMAIL };

function realNode(home: string, beforePlacement: () => Promise<void> = () => Promise.resolve()) {
  const box = fakeMachine(home, {}, { node: {}, boxEnv: nodeIdentity });
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    if (command[0] === "ssh" && command.at(-1)?.includes("hedge hub here")) await beforePlacement();
    return exec(command, options);
  };
  return box;
}

async function hedge(home: string, args: string[], box: ReturnType<typeof fakeMachine>, replies: string[] = [], interactive = true, platform: NodeJS.Platform = "linux") {
  const io = scripted(replies);
  const code = await main(args, { home, engineRoot, platform, print: io.terminal.print, terminal: io.terminal, interactive, apply: async () => 0, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts };
}

const addWithRealNode = (home: string, beforePlacement?: () => Promise<void>) => hedge(home, ["machine", "add", "node-2"], realNode(home, beforePlacement), [""]);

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
  const code = await main(["machine", "add", host], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply: async () => 0, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts, placed };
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
  let ended = false;
  const adding = main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive, apply: async () => 0, setup: { machine: box.machine } }).finally(() => (ended = true));
  await until(() => remote.failed() && box.openConnections() === 1);
  await box.passTime(59_999);
  await new Promise((resolve) => setImmediate(resolve));
  const endedBeforeDeadline = ended;
  await box.passTime(1);
  return { code: await adding, endedBeforeDeadline, output: io.output(), prompts: io.prompts };
}

const fetchFailed = (dir: string) => `${cannotTell}: ${dir}: git fetch of main failed or took more than a minute, so Hedge cannot tell which hub origin names. Run git -C ${dir} fetch to see why.`;

describe("hedge machine add in a Hedge without a hub", () => {
  test("the first add explains the hub, asks whether the added machine is the hub, and once the add is done runs the real hedge hub here there, which publishes the hub", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWithRealNode(home);
    expect(result.code).toBe(0);
    const explained = result.output.indexOf(explainerHeadline);
    const asked = result.output.indexOf(question);
    const addedAt = result.output.indexOf(added);
    const placed = result.output.indexOf("▶ Make node-2 your hub\n✓ Saved the hub, node-2, on Linux, in your profile and pushed it.");
    expect([explained > 0, asked > explained, addedAt > asked, placed > addedAt]).toEqual([true, true, true, true]);
    expect(result.prompts).toEqual(["Make node-2, the machine you add now, your hub? The hub should stay on, so its jobs never wait. (Y/n) "]);
    expect(result.output).toEndWith(placedNow);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
    expect(await localHub(home)).toBe("no hub");
    expect((await loadMachine(home))!.role).not.toBe("hub");
  });

  test("the real node refuses a Linux machine's placement when the profile drops that machine after its own check, and origin names no hub", async () => {
    const home = await hedgeWithoutHub();
    const result = await hedge(home, ["machine", "add", "node-2"], realNode(home, () => publishProfile(home, (answers) => ({ ...answers, devboxes: ["node-2"] }))), [""]);
    expect(result.code).toBe(1);
    expect(result.output).toContain("✗ The profile on main does not list home-1, the machine you placed the hub from, so a hub here would leave home-1 without the hub's work.");
    expect((await pushedAnswers(home)).hub).toBeUndefined();
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("a Mac that the profile does not list places the hub with the real node, since a Mac does none of the hub's work", async () => {
    const home = await unlistedLinuxWithoutHub();
    const result = await hedge(home, ["machine", "add", "node-2"], realNode(home), [""], true, "darwin");
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(placedNow);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
  });

  test("reads the hub from its own fetch, so a fetch that ends in the same checkout right after it cannot change the answer, and leaves no ref behind", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const elsewhere = join(temp.make("elsewhere-"), "profile");
    await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
    writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8")), hub: "node-9" }, null, 2) + "\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Name a hub on side");
    await spawnGit(elsewhere, "push", "-q", "origin", "HEAD:side");
    const io = scripted(["n"]);
    const box = fakeMachine(home);
    const exec = box.machine.exec;
    box.machine.exec = async (command, run) => {
      const result = await exec(command, run);
      if (command.includes("--no-tags")) await spawnGit(dir, "fetch", "-q", "origin", "side");
      return result;
    };
    const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } });
    expect(code).toBe(0);
    expect(io.prompts).toEqual([`${question} The hub should stay on, so its jobs never wait. (Y/n) `]);
    expect(await spawnGit(dir, "for-each-ref", "refs/hedge")).toBe("");
    expect(await hubOnBranch(home, "main")).toBeUndefined();
  });

  test("the next add from the same terminal takes the hub that the added machine published, and asks nothing", async () => {
    const home = await hedgeWithoutHub();
    expect((await addWithRealNode(home)).code).toBe(0);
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
    expect(result.output).toEndWith(`${added}\n${noHubOnMain}`);
    expect(result.prompts).toEqual([]);
    expect(result.placed).toEqual([]);

    const named = await hedgeWithoutHub();
    const late = await add(named, "node-2", [], { interactive: false, duringAdd: () => publishHub(named, "other-hub") });
    expect(late.code).toBe(0);
    expect(late.output).toEndWith(added);
  });

  test("a closed-input add whose profile remote goes away says Hedge cannot tell whether a hub is named, never that none is", async () => {
    const gone = await hedgeWithoutHub();
    const away = await add(gone, "node-2", [], { interactive: false, duringAdd: async () => renameSync(githubRepo(gone, "nora/nora-hedge"), `${githubRepo(gone, "nora/nora-hedge")}.away`) });
    expect(away.code).toBe(0);
    expect(away.output).toEndWith(fetchFailed(await profileDir(gone)));
  });

  test("a closed-input add whose origin has two addresses says Hedge cannot tell whether a hub is named, since a fetch and a push could reach different profiles", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const result = await add(home, "node-2", [], { interactive: false, duringAdd: () => spawnGit(dir, "config", "--add", "remote.origin.url", "https://github.com/nora/other-hedge").then(() => undefined) });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${cannotTell}: ${dir} has no single GitHub address for origin, so Hedge cannot tell which hub your other machines read.`);
  });

  const unreadable: Array<[string, (answers: Record<string, unknown>) => Record<string, unknown> | string]> = [
    ["holds no object", () => "null\n"],
    ["lists devboxes as a string", (answers) => ({ ...answers, devboxes: "node-2" })],
    ["lists a devbox that is not an SSH host", (answers) => ({ ...answers, devboxes: ["node-2", 7] })],
  ];

  test.each(unreadable)("a closed-input add whose profile on origin %s says Hedge cannot tell whether a hub is named, never that none is", async (_, published) => {
    const broken = await hedgeWithoutHub();
    const result = await add(broken, "node-2", [], { interactive: false, duringAdd: () => publishProfile(broken, published) });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${cannotTell}: ${await profileDir(broken)}: the hedge.json on origin is not a profile Hedge can read, so Hedge cannot tell which hub it names.`);
    expect(result.output).not.toContain("No hub is named yet");
  });

  test("a closed-input add stops a stalled fetch of the profile remote at one minute and says Hedge cannot tell whether a hub is named", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWhileFetchStalls(home, false);
    expect(result.endedBeforeDeadline).toBe(false);
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${fetchFailed(await profileDir(home))}`);
  });

  test("an add in a terminal whose profile fetch stalls asks no hub question, stops the fetch at one minute, and adds the machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await addWhileFetchStalls(home, true);
    expect(result.endedBeforeDeadline).toBe(false);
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

  test("saying no places no hub, and names the command that places it later", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", ["n"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("· No hub yet. To make node-2 the hub later, run hedge hub place node-2 here. To make another machine the hub, run hedge hub here <its SSH name> on it, with the name your other machines reach it by, then hedge update on each machine that is not the hub.\n");
    expect(result.output).toEndWith(added);
    expect(result.placed).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("an add from a Mac asks the same question and places the hub on the added machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await hedge(home, ["machine", "add", "node-2"], realNode(home), [""], true, "darwin");
    expect(result.code).toBe(0);
    expect(result.output).toContain("A Mac cannot be the hub");
    expect(result.output).toEndWith(placedNow);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
  });

  test("Ctrl-C at the hub question stops the add as any other stop does, before it touches the new machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(130);
    expect(result.output).toEndWith("Stopped. Run hedge machine add node-2 again; it starts again from the start.");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(false);
  });

  test("a hub that another machine names while the add runs is taken as the hub, and nothing is placed", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""], { duringAdd: () => publishHub(home, "other-hub") });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith("▶ Make node-2 your hub\n· other-hub is your hub already, so Hedge places no hub on node-2. Run hedge update on this machine to take it.");
    expect(result.placed).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
  });

  test("a hub named just before the placement makes the real hedge hub here refuse, the hub stays, and the add names the command to run", async () => {
    const home = await hedgeWithoutHub();
    let published = false;
    const result = await addWithRealNode(home, async () => void (published || (await publishHub(home, "other-hub"), (published = true))));
    expect(result.code).toBe(1);
    expect(result.output).toContain("✗ other-hub is the hub already, and moving an existing hub is not supported yet. The hub stays other-hub.");
    expect(result.output).toEndWith("✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub place node-2 here; it checks the hub again before it places one.");
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("a placement that fails prints what hedge hub here said and always names the command that places the hub again", async () => {
    const refused = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => ({ code: 1, output: "✗ Something stopped it.\n" }) });
    expect(refused.code).toBe(1);
    expect(refused.output).toEndWith("✗ Something stopped it.\n✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub place node-2 here; it checks the hub again before it places one.");

    const unreached = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => 255 });
    expect(unreached.code).toBe(1);
    expect(unreached.output).toEndWith("▶ Make node-2 your hub\n✗ hedge hub here on node-2 exited with 255. Run hedge hub place node-2 here; it checks the hub again before it places one.");
  });

  test("an added machine on an older Hedge, which would replace a hub, refuses the placement, keeps the hub another machine named, and the add says what to run by hand", async () => {
    const home = await hedgeWithoutHub();
    const olderHedge = async (remote: Remote) => {
      await publishHub(home, "other-hub");
      if (/hedge hub here \S+ \S/.test(remote.line)) return { code: 2, output: `${olderUsage}\n` };
      return await publishHub(home, remote.host), 0;
    };
    const result = await add(home, "node-2", [""], { place: olderHedge });
    expect(result.code).toBe(1);
    expect(result.placed.map((remote) => remote.host)).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
    expect(result.output).not.toContain(olderUsage);
    expect(result.output).toEndWith(older);
  });

  test("an add from a profile that tracks another branch than the added machine places no hub on either branch, and says why", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    await spawnGit(dir, "push", "-q", "origin", "main:team");
    await spawnGit(dir, "switch", "-q", "-c", "team", "--track", "origin/team");
    const result = await addWithRealNode(home);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`tracks main on origin, not team on origin, so hedge hub here would name the hub on another branch than your other machines read.`);
    expect(result.output).toEndWith("✗ hedge hub here on node-2 exited with 1. Fix what it says above, then run hedge hub place node-2 here; it checks the hub again before it places one.");
    expect(result.output).not.toContain("is your hub now");
    expect([await hubOnBranch(home, "main"), await hubOnBranch(home, "team")]).toEqual([undefined, undefined]);
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("a profile branch that origin deletes during the add makes Hedge unsure, never sure that no hub is named", async () => {
    const home = await hedgeWithoutHub();
    const repo = githubRepo(home, "nora/nora-hedge");
    const result = await add(home, "node-2", [], { interactive: false, duringAdd: async () => void (await spawnGit(home, "--git-dir", repo, "update-ref", "-d", "refs/heads/main")) });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${fetchFailed(await profileDir(home))}`);
  });

  test("the hub check leaves local tags alone, even with fetch.pruneTags on", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    await spawnGit(dir, "tag", "kept-here");
    await spawnGit(dir, "config", "fetch.pruneTags", "true");
    const result = await add(home, "node-2", [], { interactive: false });
    expect(result.output).toEndWith(noHubOnMain);
    expect(await spawnGit(dir, "tag", "--list")).toBe("kept-here");
  });

  test("a profile in a folder below the top of its Git repository makes Hedge unsure, since the added machine reads the profile at the top", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const lower = join(dir, "lower");
    mkdirSync(lower);
    copyFileSync(join(dir, "hedge.json"), join(lower, "hedge.json"));
    await spawnGit(dir, "add", "lower");
    await spawnGit(dir, "commit", "-q", "-m", "Keep a profile in a lower folder");
    await spawnGit(dir, "push", "-q");
    await saveMachine(home, { ...(await loadMachine(home))!, profileDir: lower });
    const result = await add(home, "node-2", [], { interactive: false });
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`${added}\n${cannotTell}: ${lower} is not the top folder of its Git repository, but your other machines read the profile at the top, so Hedge cannot tell which hub they read.`);
  });

  test("a profile that switches branch between the answer and the placement places no hub, and names the command for the new branch", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const result = await add(home, "node-2", [""], { duringAdd: async () => {
      await spawnGit(dir, "push", "-q", "origin", "main:team");
      await spawnGit(dir, "switch", "-q", "-c", "team", "--track", "origin/team");
    } });
    expect(result.code).toBe(1);
    expect(result.placed).toEqual([]);
    expect(result.output).toEndWith("▶ Make node-2 your hub\n✗ Your profile now tracks the team branch, not main, the branch you answered for, so Hedge placed no hub on node-2. To place it on team, run hedge hub place node-2 here.");
    expect([await hubOnBranch(home, "main"), await hubOnBranch(home, "team")]).toEqual([undefined, undefined]);
  });

  test("a profile whose origin moves to another repository between the answer and the placement places no hub in either", async () => {
    const home = await hedgeWithoutHub();
    const dir = await profileDir(home);
    const other = githubRepo(home, "nora/other-hedge");
    const result = await add(home, "node-2", [""], { duringAdd: async () => {
      await spawnGit(home, "clone", "-q", "--bare", githubRepo(home, "nora/nora-hedge"), other);
      await spawnGit(dir, "remote", "set-url", "origin", "https://github.com/nora/other-hedge");
      await spawnGit(dir, "fetch", "-q", "origin");
    } });
    expect(result.code).toBe(1);
    expect(result.placed).toEqual([]);
    expect(result.output).toEndWith("▶ Make node-2 your hub\n✗ Your profile is now nora/other-hedge, not nora/nora-hedge, the profile you answered for, so Hedge placed no hub on node-2. To place it in nora/other-hedge, run hedge hub place node-2 here.");
    expect(await hubOnBranch(home, "main")).toBeUndefined();
    expect(JSON.parse(await spawnGit(home, "--git-dir", other, "show", "main:hedge.json")).hub).toBeUndefined();
  });
});

describe("hedge machine add from a Linux machine that the profile does not list", () => {
  const keepsHubWork = "· This Linux machine does the hub's work while no hub is named, and your profile does not list it among your machines, so a hub elsewhere would leave it without that work. To keep it, make this machine the hub: run hedge hub here <its SSH name> here.";

  test("asks nothing, says to make this machine the hub, and adds the machine, with the real node left without the hub", async () => {
    for (const interactive of [true, false]) {
      const home = await unlistedLinuxWithoutHub();
      const result = await hedge(home, ["machine", "add", "node-2"], realNode(home), [], interactive);
      expect(result.code).toBe(0);
      expect(result.prompts).toEqual([]);
      expect(result.output).not.toContain(explainerHeadline);
      expect(result.output).not.toContain("No hub is named yet");
      expect(result.output).toContain(keepsHubWork);
      expect(result.output).toContain(added);
      expect((await pushedAnswers(home)).hub).toBeUndefined();
      expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
    }
  });

  test("hedge hub place refuses, so the machine keeps the hub's work, and origin names no hub", async () => {
    const home = await unlistedLinuxWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box)).code).toBe(0);
    expect(await hedge(home, ["hub", "place", "node-2"], box)).toMatchObject({ code: 1, output: "\n▶ Make node-2 your hub\n✗ This Linux machine does the hub's work while no hub is named, and your profile does not list it among your machines, so a hub on node-2 would leave it without that work. Make this machine the hub with hedge hub here <its SSH name> instead." });
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });
});

describe("hedge hub place", () => {
  test("places the hub on a machine you added, with the real hedge hub here there", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    const placed = await hedge(home, ["hub", "place", "node-2"], box);
    expect(placed.code).toBe(0);
    expect(placed.output).toStartWith("\n▶ Make node-2 your hub\n✓ Saved the hub, node-2, on Linux, in your profile and pushed it.\n");
    expect(placed.output).toEndWith(placedNow);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
    const again = await hedge(home, ["hub", "place", "node-2"], box);
    expect(again.code).toBe(0);
    expect(again.output).toStartWith("\n▶ Make node-2 your hub\n· node-2 is your hub already, so Hedge runs hedge hub here there again, in case an earlier placement stopped before its apply.\n· Your profile names node-2 the hub already, so this machine takes the hub role and applies the profile.\n");
    expect(again.output).toEndWith(placedNow);
  });

  test("a hub that the profile names but whose machine never took the hub role gets the role and the apply from the guarded hedge hub here there", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    await publishHub(home, "node-2");
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
    const placed = await hedge(home, ["hub", "place", "node-2"], box);
    expect(placed.code).toBe(0);
    expect(placed.output).toStartWith("\n▶ Make node-2 your hub\n· node-2 is your hub already, so Hedge runs hedge hub here there again, in case an earlier placement stopped before its apply.\n");
    expect(placed.output).toContain("\nThis machine has it now. Your other machines pick it up at their next hedge update.\n");
    expect(placed.output).toEndWith(placedNow);
    expect(boxMachineFile(home, "node-2").role).toBe("hub");
  });

  test("a retry whose apply fails on the hub says so and names the retry again", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    await publishHub(home, "node-2");
    const unwritable = join(boxHome(home, "node-2"), ".agents");
    rmSync(join(unwritable, "AGENTS.md"));
    chmodSync(unwritable, 0o500);
    const placed = await hedge(home, ["hub", "place", "node-2"], box).finally(() => chmodSync(unwritable, 0o700));
    expect(placed.code).toBe(1);
    expect(placed.output).not.toContain("This machine has it now.");
    expect(placed.output).toEndWith("Fix what it says above, then run hedge hub place node-2 here; it checks the hub again before it places one.");
  });

  test("a hub named on origin whose machine now tracks another branch of origin gets no apply and no change on either branch", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    await publishHub(home, "node-2");
    await spawnGit(home, "--git-dir", githubRepo(home, "nora/nora-hedge"), "branch", "team", "main~1");
    const nodeProfile = join(boxHome(home, "node-2"), ".local/share/hedge/profile");
    await spawnGit(nodeProfile, "fetch", "-q", "origin");
    await spawnGit(nodeProfile, "switch", "-q", "-c", "team", "--track", "origin/team");
    const placed = await hedge(home, ["hub", "place", "node-2"], box);
    expect(placed.code).toBe(1);
    expect(placed.output).toContain(`✗ ${nodeProfile} tracks team on origin, not main on origin, so hedge hub here would name the hub on another branch than your other machines read.`);
    expect(await hubOnBranch(home, "team")).toBeUndefined();
    expect(await hubOnBranch(home, "main")).toBe("node-2");
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("refuses a machine that another machine took out of the profile on origin, though this checkout still lists it", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    await publishProfile(home, (answers) => ({ ...answers, devboxes: ["home-1"] }));
    expect(await hedge(home, ["hub", "place", "node-2"], box)).toMatchObject({ code: 1, output: "\n▶ Make node-2 your hub\n✗ Your profile on origin does not list node-2 among your machines, so Hedge placed no hub there. Add it with hedge machine add node-2, then run hedge hub place node-2 here." });
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("an added machine whose profile checkout now holds another profile refuses, and that profile gets no hub", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).toBe(0);
    const other = githubRepo(home, "nora/other-hedge");
    await spawnGit(home, "clone", "-q", "--bare", githubRepo(home, "nora/nora-hedge"), other);
    const nodeProfile = join(boxHome(home, "node-2"), ".local/share/hedge/profile");
    await spawnGit(nodeProfile, "remote", "set-url", "origin", "https://github.com/nora/other-hedge");
    const placed = await hedge(home, ["hub", "place", "node-2"], box);
    expect(placed.code).toBe(1);
    expect(placed.output).toContain(`holds the profile nora/other-hedge, not nora/nora-hedge, so hedge hub here would name the hub in another profile. Nothing changed.`);
    expect(JSON.parse(await spawnGit(home, "--git-dir", other, "show", "main:hedge.json")).hub).toBeUndefined();
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("refuses a machine whose add stopped before it was done, and names no hub", async () => {
    const home = await hedgeWithoutHub();
    const box = realNode(home);
    const exec = box.machine.exec;
    box.machine.exec = async (command, options) => command.join(" ").includes("t3 pair") ? { code: 1, output: "", stdout: "" } : exec(command, options);
    expect((await hedge(home, ["machine", "add", "node-2"], box, ["n"])).code).not.toBe(0);
    box.machine.exec = exec;
    expect(await hedge(home, ["hub", "place", "node-2"], box)).toMatchObject({ code: 1, output: "✗ node-2 is not added yet. Run hedge machine add node-2 to finish adding it." });
    expect((await pushedAnswers(home)).hub).toBeUndefined();
    expect(boxMachineFile(home, "node-2").role).not.toBe("hub");
  });

  test("refuses a machine that is not added yet, and places nothing", async () => {
    const home = await hedgeWithoutHub();
    const { box, placed } = machineThatPlaces(home, async () => 0);
    expect(await hedge(home, ["hub", "place", "node-9"], box)).toMatchObject({ code: 1, output: "✗ node-9 is not one of your machines yet. Run hedge machine add node-9 first." });
    expect(placed).toEqual([]);
    expect((await hedge(home, ["hub", "place"], box)).code).toBe(2);
  });

  test("an added machine on an older Hedge places nothing, and the hub another machine named stays", async () => {
    const home = await hedgeWithoutHub();
    expect((await add(home, "node-2", ["n"])).code).toBe(0);
    const olderHedge = async (remote: Remote) => {
      await publishHub(home, "other-hub");
      if (/hedge hub here \S+ \S/.test(remote.line)) return { code: 2, output: `${olderUsage}\n` };
      return await publishHub(home, remote.host), 0;
    };
    const { box } = machineThatPlaces(home, olderHedge);
    expect(await hedge(home, ["hub", "place", "node-2"], box)).toMatchObject({ code: 1, output: `\n${older}` });
    expect((await pushedAnswers(home)).hub).toBe("other-hub");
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
    expect(result.output).not.toContain(cannotTell);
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
    expect(result.output).toContain(`${cannotTell}: ${dir} tracks no branch of a remote, so Hedge cannot tell which hub your other machines read. Set one with git -C ${dir} branch --set-upstream-to origin/<branch>.\n`);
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

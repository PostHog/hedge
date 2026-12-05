import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { hubHolder, loadMachine, loadProfile, saveMachine } from "../profile/profile.ts";
import { hubLater, hubUnknown, noHubYet } from "./first-hub.ts";
import { boxHome, engineRoot, fakeMachine, githubRepo, hedgeSetup, pushedAnswers, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const explainerHeadline = "One of your machines is the hub";
const question = "Make node-2, the machine you add now, your hub?";

async function hedgeWithoutHub() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  return home;
}

async function publishProfile(home: string, change: (answers: Record<string, unknown>) => Record<string, unknown> | string) {
  const elsewhere = join(temp.make("elsewhere-"), "profile");
  await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
  const changed = change(JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8")));
  writeFileSync(join(elsewhere, "hedge.json"), typeof changed === "string" ? changed : JSON.stringify(changed, null, 2) + "\n");
  await spawnGit(elsewhere, "commit", "-q", "-am", "Change the profile elsewhere");
  await spawnGit(elsewhere, "push", "-q");
}

const publishHub = (home: string, hub: string) => publishProfile(home, (answers) => ({ ...answers, hub }));

type Remote = { host: string; line: string; timeoutMs?: number };

function machineThatPlaces(home: string, onPlace: (remote: Remote) => Promise<number>) {
  const box = fakeMachine(home);
  const placed: Remote[] = [];
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    const line = command[0] === "ssh" ? (command.at(-1) ?? "") : "";
    if (!line.includes("hedge hub here")) return exec(command, options);
    const remote = { host: command.at(-2)!, line, timeoutMs: options?.timeoutMs };
    placed.push(remote);
    return { code: await onPlace(remote), output: "", stdout: "" };
  };
  return { box, placed };
}

async function localHub(home: string) {
  return hubHolder(await loadProfile((await loadMachine(home))!.profileDir!)) ?? "no hub";
}

async function add(home: string, host: string, replies: string[], options: { platform?: "linux" | "darwin"; interactive?: boolean; apply?: number | Error; place?: (remote: Remote) => Promise<number> } = {}) {
  const io = scripted(replies);
  const { box, placed } = machineThatPlaces(home, options.place ?? (async (remote) => (await publishHub(home, remote.host), 0)));
  const applied: string[] = [];
  const apply = async () => {
    applied.push(await localHub(home));
    if (options.apply instanceof Error) throw options.apply;
    return options.apply ?? 0;
  };
  const code = await main(["machine", "add", host], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts, placed, applied };
}

describe("hedge machine add in a Hedge without a hub", () => {
  test("the first add explains the hub, asks whether the added machine is the hub, and places the hub on the added machine once the add is done", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""]);
    expect(result.code).toBe(0);
    const explained = result.output.indexOf(explainerHeadline);
    const asked = result.output.indexOf(question);
    const added = result.output.indexOf("node-2 is your devbox now.");
    const placed = result.output.indexOf("▶ Make node-2 your hub");
    expect([explained > 0, asked > explained, added > asked, placed > added]).toEqual([true, true, true, true]);
    expect(result.prompts).toEqual(["Make node-2, the machine you add now, your hub? It stays on, so the hub's jobs never wait. (Y/n) "]);
    expect(result.placed).toEqual([{ host: "node-2", line: expect.stringContaining(`export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; hedge hub here node-2`), timeoutMs: 15 * 60_000 }]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
    expect(result.output).toEndWith("▶ Apply your profile here, so this machine leaves the hub's jobs to node-2");
    expect(result.applied).toEqual(["node-2"]);
  });

  test("the next add from the same terminal takes the hub that the added machine published, and asks nothing", async () => {
    const home = await hedgeWithoutHub();
    expect((await add(home, "node-2", [""])).code).toBe(0);
    const later = await add(home, "node-3", []);
    expect(later.code).toBe(0);
    expect(later.output).not.toContain(explainerHeadline);
    expect(later.output).not.toContain(question);
    expect(later.prompts).toEqual([]);
    expect(later.placed).toEqual([]);
  });

  test("an add with its input closed, such as one an agent runs in the background, asks nothing and says after the add when no hub is named, so the agent asks in the chat", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [], { interactive: false });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.output).toEndWith(`node-2 is your devbox now. It runs your profile, and T3 Code here and there can reach each other.\n${noHubYet}`);
    expect(result.prompts).toEqual([]);
    expect(result.placed).toEqual([]);

    const raced = await hedgeWithoutHub();
    const io = scripted([]);
    const { box } = machineThatPlaces(raced, async () => 0);
    const linkStep = box.machine.exec;
    let published = false;
    box.machine.exec = async (command, options) => {
      if (!published && io.output().includes("▶ Link T3 Code here")) await publishHub(raced, "other-hub"), (published = true);
      return linkStep(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home: raced, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: false, apply: async () => 0, setup: { machine: box.machine } })).toBe(0);
    expect(published).toBe(true);
    expect(io.output()).not.toContain(noHubYet);
  });

  test("a closed-input add whose profile remote breaks or goes away during the add says Hedge cannot tell whether a hub is named", async () => {
    const offline = await hedgeWithoutHub();
    const quiet = scripted([]);
    const { box: lateBox } = machineThatPlaces(offline, async () => 0);
    const lastStep = lateBox.machine.exec;
    let gone = false;
    lateBox.machine.exec = async (command, options) => {
      if (!gone && quiet.output().includes("▶ Link T3 Code here")) renameSync(githubRepo(offline, "nora/nora-hedge"), `${githubRepo(offline, "nora/nora-hedge")}.away`), (gone = true);
      return lastStep(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home: offline, engineRoot, platform: "linux", print: quiet.terminal.print, terminal: quiet.terminal, interactive: false, apply: async () => 0, setup: { machine: lateBox.machine } })).toBe(0);
    expect(quiet.output()).toContain(`\n${hubUnknown}: `);
    expect(quiet.output()).not.toContain(noHubYet);

    const broken = await hedgeWithoutHub();
    const plain = scripted([]);
    const { box: brokenBox } = machineThatPlaces(broken, async () => 0);
    const beforeBreak = brokenBox.machine.exec;
    let malformed = false;
    brokenBox.machine.exec = async (command, options) => {
      if (!malformed && plain.output().includes("▶ Link T3 Code here")) await publishProfile(broken, () => "null\n"), (malformed = true);
      return beforeBreak(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home: broken, engineRoot, platform: "linux", print: plain.terminal.print, terminal: plain.terminal, interactive: false, apply: async () => 0, setup: { machine: brokenBox.machine } })).toBe(0);
    expect(plain.output()).toEndWith(`${hubUnknown}: ${(await loadMachine(broken))!.profileDir}: the hedge.json on its remote is not a JSON object, so Hedge cannot tell which hub it names.`);
  });

  test("a closed-input add stops the fetch of a stalled profile remote after a minute and says Hedge cannot tell whether a hub is named", async () => {
    const stalled = await hedgeWithoutHub();
    const stalledDir = (await loadMachine(stalled))!.profileDir!;
    const waiting = scripted([]);
    const { box: stalledBox } = machineThatPlaces(stalled, async () => 0);
    const beforeStall = stalledBox.machine.exec;
    const fetches: Array<number | undefined> = [];
    stalledBox.machine.exec = async (command, options) => {
      if (waiting.output().includes("▶ Link T3 Code here") && command.join(" ") === `git -C ${stalledDir} fetch -q`) return fetches.push(options?.timeoutMs), { code: 137, output: "", stdout: "" };
      return beforeStall(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home: stalled, engineRoot, platform: "linux", print: waiting.terminal.print, terminal: waiting.terminal, interactive: false, apply: async () => 0, setup: { machine: stalledBox.machine } })).toBe(0);
    expect(fetches).toEqual([60_000]);
    expect(waiting.output()).toEndWith(`${hubUnknown}: ${stalledDir}: could not fetch its remote within a minute, so Hedge cannot tell which hub it names. Run git -C ${stalledDir} fetch to see why, then try again.`);
  });

  test("saying no places no hub, and says to run hedge hub here on the hub, then hedge update on the added machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", ["n"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`${hubLater("node-2")}\n`);
    expect(result.output).toContain("· No hub yet. To make another machine the hub, run hedge hub here <its SSH name> on it once the add is done, with the name your other machines reach it by, then hedge update on each machine that is not the hub, such as node-2 and this one.");
    expect(result.output).toContain("node-2 is your devbox now.");
    expect(result.output).not.toContain("▶ Make");
    expect(result.placed).toEqual([]);
    expect(result.applied).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("an add from a Mac asks the same question and places the hub on the added machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""], { platform: "darwin" });
    expect(result.code).toBe(0);
    expect(result.output).toContain("A Mac cannot be the hub");
    expect(result.prompts).toEqual(["Make node-2, the machine you add now, your hub? It stays on, so the hub's jobs never wait. (Y/n) "]);
    expect(result.placed.map((remote) => remote.host)).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
  });

  test("Ctrl-C at the hub question stops the add as any other stop does, before it touches the new machine", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(130);
    expect(result.output).toEndWith("Stopped. Run hedge machine add node-2 again; it starts again from the start.");
    expect(result.output).not.toContain("List node-2 in your profile");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(false);
  });

  test("a hub that another machine placed during the add stays, and Hedge places no other", async () => {
    const home = await hedgeWithoutHub();
    const io = scripted([""]);
    const { box, placed } = machineThatPlaces(home, async () => 0);
    const register = box.machine.exec;
    let published = false;
    box.machine.exec = async (command, options) => {
      if (!published && io.output().includes(question)) await publishHub(home, "other-hub"), (published = true);
      return register(command, options);
    };
    const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } });
    expect(code).toBe(0);
    expect(io.output()).toContain(question);
    expect(io.output()).toEndWith("· other-hub is your hub already, so Hedge places no other hub.");
    expect(placed).toEqual([]);
  });

  test("a placement that names the hub but fails after says to finish on both machines, and one that names nothing says to place it again", async () => {
    const half = await hedgeWithoutHub();
    const halfDone = await add(half, "node-2", [""], { place: async (remote) => (await publishHub(half, remote.host), 1) });
    expect(halfDone.code).toBe(1);
    expect(halfDone.output).toEndWith("· Your profile names node-2 the hub now. Fix what it says above, then run hedge apply on node-2, and hedge update on this machine.");
    expect(halfDone.applied).toEqual([]);

    const nothingSaved = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => 255 });
    expect(nothingSaved.code).toBe(1);
    expect(nothingSaved.output).toEndWith("✗ node-2 is not your hub yet: hedge hub here exited with 255. Fix what it says above, then run hedge hub here node-2 on node-2, and hedge update on this machine.");
    expect(nothingSaved.applied).toEqual([]);
  });

  test("after the placement, an apply here that fails or throws, or a fetch that fails, says to run hedge update here", async () => {
    const applyFails = await add(await hedgeWithoutHub(), "node-2", [""], { apply: 3 });
    expect(applyFails.code).toBe(3);
    expect(applyFails.output).toEndWith("· node-2 is your hub now. Once the failure is fixed, run hedge update on this machine.");

    const applyThrows = await add(await hedgeWithoutHub(), "node-2", [""], { apply: new Error("could not write an adapter file") });
    expect(applyThrows.code).toBe(1);
    expect(applyThrows.output).toEndWith("· node-2 is your hub now. Once the failure is fixed, run hedge update on this machine.\nhedge: could not write an adapter file");

    const stalled = await hedgeWithoutHub();
    const stalledDir = (await loadMachine(stalled))!.profileDir!;
    const io = scripted([""]);
    const { box } = machineThatPlaces(stalled, async (remote) => (await publishHub(stalled, remote.host), 0));
    const beforeStall = box.machine.exec;
    const pulls: Array<number | undefined> = [];
    box.machine.exec = async (command, options) => {
      if (io.output().includes("▶ Apply your profile here") && command.join(" ") === `git -C ${stalledDir} fetch -q`) return pulls.push(options?.timeoutMs), { code: 128, output: "fatal: unable to access 'https://nora:hidden-token@example.com/nora-hedge.git/'", stdout: "" };
      return beforeStall(command, options);
    };
    const applied: string[] = [];
    expect(await main(["machine", "add", "node-2"], { home: stalled, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => (applied.push("applied"), 0), setup: { machine: box.machine } })).toBe(1);
    expect(pulls).toEqual([60_000]);
    expect(applied).toEqual([]);
    expect(io.output()).not.toContain("hidden-token");
    expect(io.output()).toEndWith(`✗ Hedge could not fetch the remote of ${stalledDir} within a minute. Run git -C ${stalledDir} fetch to see why.\n· node-2 is your hub now. Once the failure is fixed, run hedge update on this machine.`);
  });

  test("a profile commit made here during the placement stays, and this machine still takes the hub", async () => {
    const home = await hedgeWithoutHub();
    const dir = (await loadMachine(home))!.profileDir!;
    const result = await add(home, "node-2", [""], {
      place: async (remote) => {
        await publishHub(home, remote.host);
        writeFileSync(join(dir, "notes.md"), "kept\n");
        await spawnGit(dir, "add", "notes.md");
        await spawnGit(dir, "commit", "-q", "-m", "Keep a note here");
        return 0;
      },
    });
    expect(result.code).toBe(0);
    expect(result.applied).toEqual(["node-2"]);
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("kept\n");
  });

  test("a machine that holds the hub role in its own file counts as the hub, so the add asks nothing", async () => {
    const home = await hedgeWithoutHub();
    await saveMachine(home, { ...(await loadMachine(home))!, role: "hub" });
    await publishProfile(home, (answers) => ({ ...answers, packs: [...(answers.packs as string[]), "hub"], settings: { ...(answers.settings as object), "hub.alias": "" } }));
    const result = await add(home, "node-2", []);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(question);
    expect(result.placed).toEqual([]);
  });

  test("the skill asks the hub question on the line that a closed-input add prints in a Hedge without a hub", () => {
    const skill = readFileSync(join(engineRoot, "packs/base/skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    expect(skill).toContain(`prints \`${noHubYet.split(". ")[0]}.\``);
  });
});

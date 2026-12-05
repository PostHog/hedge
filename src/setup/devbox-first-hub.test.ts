import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { hubHolder, loadMachine, loadProfile, saveMachine } from "../profile/profile.ts";
import { hubUnknown, noHubYet, whoAmI } from "./first-hub.ts";
import { boxHome, engineRoot, fakeMachine, githubRepo, hedgeSetup, pushedAnswers, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const explainerHeadline = "One of your machines is the hub";
const question = "Which machine is your hub?";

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

type Route = "this machine" | "no machine" | "another machine" | "another account";

function machineThatPlaces(home: string, onPlace: (remote: Remote) => Promise<number>, route: Route = "this machine", nodeUpdate = 0) {
  const box = fakeMachine(home);
  const placed: Remote[] = [];
  const reached: string[] = [];
  const updated: Remote[] = [];
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    if (command.join(" ") === `sh -c ${whoAmI}`) return { code: 0, output: "nora\nmachine-here\n", stdout: "nora\nmachine-here\n" };
    const line = command[0] === "ssh" ? (command.at(-1) ?? "") : "";
    if (line.includes("hedge hub here")) {
      const remote = { host: command.at(-2)!, line, timeoutMs: options?.timeoutMs };
      placed.push(remote);
      return { code: await onPlace(remote), output: "", stdout: "" };
    }
    if (line.includes("hedge update")) return updated.push({ host: command.at(-2)!, line }), { code: nodeUpdate, output: nodeUpdate ? "hedge update: the engine has local changes\n" : "", stdout: "" };
    const routeCheck = line.match(/ (\S+) '?id -un;/);
    if (!routeCheck) return exec(command, options);
    const name = routeCheck[1]!;
    reached.push(`${command.at(-2)} -> ${name} within ${options?.timeoutMs}ms`);
    if (route === "no machine") return { code: 255, output: `ssh: Could not resolve hostname ${name}: Name or service not known\n`, stdout: "" };
    const answer = { "this machine": "nora\nmachine-here\n", "another machine": "nora\nold-box\n", "another account": "root\nmachine-here\n" }[route];
    return { code: 0, output: answer, stdout: answer };
  };
  return { box, placed, reached, updated };
}

async function localHub(home: string) {
  return hubHolder(await loadProfile((await loadMachine(home))!.profileDir!)) ?? "no hub";
}

async function add(home: string, host: string, replies: string[], options: { platform?: "linux" | "darwin"; interactive?: boolean; apply?: number; place?: (remote: Remote) => Promise<number>; route?: Route; nodeUpdate?: number } = {}) {
  const io = scripted(replies);
  const { box, placed, reached, updated } = machineThatPlaces(home, options.place ?? (async (remote) => (await publishHub(home, remote.host), 0)), options.route, options.nodeUpdate);
  const applied: string[] = [];
  const apply = async () => (applied.push(await localHub(home)), options.apply ?? 0);
  const code = await main(["machine", "add", host], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts, placed, reached, applied, updated };
}

function rejectPushes(home: string) {
  const hook = join(githubRepo(home, "nora/nora-hedge"), "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'push declined by a test hook' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
}

describe("hedge machine add in a Hedge without a hub", () => {
  test("the first add explains the hub, asks which machine it is with the added machine first, and places the hub on the added machine once the add is done", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [""]);
    expect(result.code).toBe(0);
    const explained = result.output.indexOf(explainerHeadline);
    const asked = result.output.indexOf(question);
    const added = result.output.indexOf("node-2 is your devbox now.");
    const placed = result.output.indexOf("▶ Make node-2 your hub");
    expect([explained > 0, asked > explained, added > asked, placed > added]).toEqual([true, true, true, true]);
    expect(result.output).toContain("  1) node-2, the machine you add now. It stays on, so the hub's jobs never wait. (default)");
    expect(result.prompts).toEqual(["Press ↵ for node-2, or type a number: "]);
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
      if (!malformed && plain.output().includes("▶ Link T3 Code here")) await publishProfile(broken, () => "{ not json"), (malformed = true);
      return beforeBreak(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home: broken, engineRoot, platform: "linux", print: plain.terminal.print, terminal: plain.terminal, interactive: false, apply: async () => 0, setup: { machine: brokenBox.machine } })).toBe(0);
    expect(plain.output()).toEndWith(`${hubUnknown}: ${(await loadMachine(broken))!.profileDir}: the hedge.json on its remote is not valid JSON, so Hedge cannot tell which hub it names.`);
  });

  test("picking this Linux machine asks its SSH name, refuses the added machine's name, and places the hub here with hedge hub here", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", ["2", "node-2", "my-hub"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  2) This machine");
    expect(result.prompts.slice(1).map((prompt) => prompt.startsWith("The SSH name your other machines reach this machine by, not node-2"))).toEqual([true, true]);
    expect(result.output).toContain("▶ Make my-hub your hub");
    expect(result.output).toContain("✓ Saved the hub, my-hub, on Linux, in your profile and pushed it.");
    expect((await pushedAnswers(home)).hub).toBe("my-hub");
    expect(result.placed).toEqual([]);
    expect(result.reached).toEqual(["node-2 -> my-hub within 30000ms"]);
    expect(result.applied).toEqual(["my-hub"]);
    expect(result.updated).toEqual([{ host: "node-2", line: expect.stringContaining(`export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; hedge update`) }]);
    expect(result.output).toEndWith("▶ node-2 takes the hub with hedge update there\n✓ node-2 took the hub: its hub jobs and credentials point at this machine now.");
  });

  test("picking this Linux machine under a name the added machine cannot reach, or that reaches another machine, places no hub, says why, and says to run the add again", async () => {
    const unreachable = await add(await hedgeWithoutHub(), "node-2", ["2", "my-hub"], { route: "no machine" });
    expect(unreachable.code).toBe(1);
    expect(unreachable.output).toContain("node-2 is your devbox now.");
    expect(unreachable.output).toEndWith("✗ node-2 cannot reach this machine as my-hub over SSH: ssh: Could not resolve hostname my-hub: Name or service not known. Make ssh my-hub work on node-2, then run hedge machine add node-2 again. Hedge does not place the hub until then.");
    expect(unreachable.applied).toEqual([]);

    const home = await hedgeWithoutHub();
    const elsewhere = await add(home, "node-2", ["2", "my-hub"], { route: "another machine" });
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.output).toEndWith("✗ On node-2, my-hub reaches another machine or account, not nora on this machine. Point my-hub at this machine and account on node-2, then run hedge machine add node-2 again. Hedge does not place the hub until then.");
    expect((await pushedAnswers(home)).hub).toBeUndefined();

    const root = await add(await hedgeWithoutHub(), "node-2", ["2", "my-hub"], { route: "another account" });
    expect(root.code).toBe(1);
    expect(root.output).toEndWith("✗ On node-2, my-hub reaches another machine or account, not nora on this machine. Point my-hub at this machine and account on node-2, then run hedge machine add node-2 again. Hedge does not place the hub until then.");
  });

  test("picking this Mac says in one line that a Mac cannot be the hub yet, and offers the added machine instead", async () => {
    const home = await hedgeWithoutHub();
    const taken = await add(home, "node-2", ["2", ""], { platform: "darwin" });
    expect(taken.code).toBe(0);
    expect(taken.output).toContain("  2) This Mac. It sleeps when you close the lid, and the hub's jobs wait with it.");
    expect(taken.output).toContain("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.\nMake node-2 the hub instead? (Y/n) ");
    expect(taken.placed.map((remote) => remote.host)).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");

    const elsewhere = await hedgeWithoutHub();
    const declined = await add(elsewhere, "node-2", ["2", "n"], { platform: "darwin" });
    expect(declined.code).toBe(0);
    expect(declined.output).toContain("· No hub yet. Run hedge hub here on the machine that should be the hub.");
    expect(declined.output).not.toContain("▶ Make");
    expect(declined.placed).toEqual([]);
    expect((await pushedAnswers(elsewhere)).hub).toBeUndefined();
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

  test("a placement whose apply fails says the hub is saved and to run hedge apply, one that saves nothing says to place it again, and a node that cannot take the hub fails the add", async () => {
    const applyFails = await add(await hedgeWithoutHub(), "node-2", ["2", "my-hub"], { apply: 3 });
    expect(applyFails.code).toBe(1);
    expect(applyFails.output).toContain("node-2 is your devbox now.");
    expect(applyFails.output).toEndWith("· Your profile names my-hub the hub now. Fix what it says above, then run hedge apply on this machine, and hedge update on node-2.");

    const nothingSaved = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => 255 });
    expect(nothingSaved.code).toBe(1);
    expect(nothingSaved.output).toEndWith("✗ node-2 is not your hub yet. Fix what it says above, then run hedge hub here node-2 on node-2, and hedge update on this machine.");
    expect(nothingSaved.applied).toEqual([]);

    const nodeFails = await add(await hedgeWithoutHub(), "node-2", ["2", "my-hub"], { nodeUpdate: 1 });
    expect(nodeFails.code).toBe(1);
    expect(nodeFails.output).toEndWith("✗ This machine is your hub, but node-2 could not take it: hedge update: the engine has local changes. Fix that, then run hedge update on node-2.");
  });

  test("a placement here whose push the remote rejects says the hub is not placed, and a later add stops before it pushes the commit that names it", async () => {
    const home = await hedgeWithoutHub();
    const io = scripted(["2", "my-hub"]);
    const { box } = machineThatPlaces(home, async () => 0);
    const routeCheck = box.machine.exec;
    box.machine.exec = async (command, options) => {
      if (command.at(-1)?.includes("id -un;")) rejectPushes(home);
      return routeCheck(command, options);
    };
    const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } });
    expect(code).toBe(1);
    expect(io.output()).toContain("The push failed, so the remote does not name my-hub the hub yet");
    expect(io.output()).toEndWith("✗ my-hub is not your hub yet. Fix what it says above, then run hedge hub here my-hub on this machine, and hedge update on node-2.");
    expect((await pushedAnswers(home)).hub).toBeUndefined();

    rmSync(join(githubRepo(home, "nora/nora-hedge"), "hooks", "pre-receive"));
    renameSync(githubRepo(home, "nora/nora-hedge"), `${githubRepo(home, "nora/nora-hedge")}.away`);
    const offline = await add(home, "node-3", [], { interactive: false });
    renameSync(`${githubRepo(home, "nora/nora-hedge")}.away`, githubRepo(home, "nora/nora-hedge"));
    expect(offline.code).toBe(1);
    expect(offline.output).toContain("could not fetch its remote, so Hedge cannot tell which hub it names.");
    const retry = await add(home, "node-3", ["2", "my-hub"]);
    expect(retry.code).toBe(1);
    expect(retry.output).toContain("names my-hub the hub in a commit that its remote lacks, so hedge machine add stops before it pushes that commit.");
    expect(retry.output).not.toContain(question);
    expect((await pushedAnswers(home)).hub).toBeUndefined();
    expect((await pushedAnswers(home)).devboxes).not.toContain("node-3");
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

  test("this machine's SSH name cannot be the name of a machine already in the profile", async () => {
    const home = await hedgeWithoutHub();
    expect((await add(home, "node-2", [], { interactive: false })).code).toBe(0);
    const result = await add(home, "node-3", ["2", "node-2", "my-hub"]);
    expect(result.code).toBe(0);
    expect(result.prompts.slice(1)).toEqual(["The SSH name your other machines reach this machine by, not node-3 or node-2. Press ↵ for hedge-node-2: ", "The SSH name your other machines reach this machine by, not node-3 or node-2. Press ↵ for hedge-node-2: "]);
    expect((await pushedAnswers(home)).hub).toBe("my-hub");
  });

  test("a name that another machine takes in the profile during the add is not placed as this machine's hub", async () => {
    const home = await hedgeWithoutHub();
    const io = scripted(["2", "my-hub"]);
    const { box, placed } = machineThatPlaces(home, async () => 0);
    const linkStep = box.machine.exec;
    let enrolled = false;
    box.machine.exec = async (command, options) => {
      if (!enrolled && io.output().includes("▶ Link T3 Code here")) await publishProfile(home, (answers) => ({ ...answers, devboxes: [...((answers.devboxes as string[]) ?? []), "my-hub"] })), (enrolled = true);
      return linkStep(command, options);
    };
    expect(await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } })).toBe(1);
    expect(io.output()).toEndWith("✗ my-hub is the name of another machine in your profile now, so Hedge does not place the hub. Run hedge machine add node-2 again and pick another name.");
    expect(placed).toEqual([]);
    expect((await pushedAnswers(home)).hub).toBeUndefined();
  });

  test("a machine already in the profile keeps its own name as the hub's SSH name", async () => {
    const home = await hedgeWithoutHub();
    const name = (await loadMachine(home))!.name!;
    await publishProfile(home, (answers) => ({ ...answers, devboxes: [name] }));
    const result = await add(home, "node-3", ["2", ""]);
    expect(result.code).toBe(0);
    expect(result.prompts.at(-1)).toBe(`The SSH name your other machines reach this machine by, not node-3. Press ↵ for ${name}: `);
    expect((await pushedAnswers(home)).hub).toBe(name);
  });

  test("the skill asks the hub question on the line that a closed-input add prints in a Hedge without a hub", () => {
    const skill = readFileSync(join(engineRoot, "packs/base/skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    expect(skill).toContain(`prints \`${noHubYet.split(". ")[0]}.\``);
  });
});

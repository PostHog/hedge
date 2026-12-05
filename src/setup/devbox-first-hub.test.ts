import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { engineRoot, fakeMachine, githubRepo, hedgeSetup, pushedAnswers, scripted } from "./testing.ts";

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

async function publishHub(home: string, hub: string) {
  const elsewhere = join(temp.make("elsewhere-"), "profile");
  await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
  const answers = JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"));
  writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...answers, hub }, null, 2) + "\n");
  await spawnGit(elsewhere, "commit", "-q", "-am", "Name the hub");
  await spawnGit(elsewhere, "push", "-q");
}

type Remote = { host: string; line: string };

function machineThatPlaces(home: string, onPlace: (remote: Remote) => Promise<number>, reachesHere = true) {
  const box = fakeMachine(home);
  const placed: Remote[] = [];
  const reached: string[] = [];
  const exec = box.machine.exec;
  box.machine.exec = async (command, options) => {
    const routeCheck = command[0] === "ssh" ? command.at(-1)?.match(/ssh -o BatchMode=yes -o ConnectTimeout=10 (\S+) true$/) : null;
    if (!routeCheck) return exec(command, options);
    reached.push(`${command.at(-2)} -> ${routeCheck[1]}`);
    return { code: reachesHere ? 0 : 255, output: reachesHere ? "" : `ssh: Could not resolve hostname ${routeCheck[1]}`, stdout: "" };
  };
  const run = box.machine.run;
  box.machine.run = async (command, options) => {
    const line = command.at(-1) ?? "";
    if (command[0] !== "ssh" || !line.includes("hedge hub here")) return run(command, options);
    const remote = { host: command.at(-2)!, line };
    placed.push(remote);
    return onPlace(remote);
  };
  return { box, placed, reached };
}

async function add(home: string, host: string, replies: string[], options: { platform?: "linux" | "darwin"; interactive?: boolean; apply?: number; place?: (remote: Remote) => Promise<number>; reachesHere?: boolean } = {}) {
  const io = scripted(replies);
  const { box, placed, reached } = machineThatPlaces(home, options.place ?? (async (remote) => (await publishHub(home, remote.host), 0)), options.reachesHere);
  const code = await main(["machine", "add", host], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply: async () => options.apply ?? 0, setup: { machine: box.machine } });
  return { code, output: io.output(), prompts: io.prompts, placed, reached };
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
    expect(result.placed).toEqual([{ host: "node-2", line: expect.stringContaining(`export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; hedge hub here node-2`) }]);
    expect((await pushedAnswers(home)).hub).toBe("node-2");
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

  test("an add with its input closed, such as one an agent runs in the background, asks nothing, because the agent asks in the chat", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", [], { interactive: false });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.prompts).toEqual([]);
    expect(result.placed).toEqual([]);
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
    expect(result.reached).toEqual(["node-2 -> my-hub"]);
  });

  test("picking this Linux machine under a name the added machine cannot reach over SSH places no hub, and says how to fix the route", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, "node-2", ["2", "my-hub"], { reachesHere: false });
    expect(result.code).toBe(1);
    expect(result.output).toContain("node-2 is your devbox now.");
    expect(result.output).toEndWith("✗ node-2 cannot reach this machine as my-hub over SSH, so Hedge does not place the hub. Add my-hub to ~/.ssh/config on node-2, then run hedge hub here my-hub on this machine.");
    expect((await pushedAnswers(home)).hub).toBeUndefined();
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
  });

  test("a hub that another machine placed during the add stays, and Hedge places no other", async () => {
    const home = await hedgeWithoutHub();
    const io = scripted([""]);
    const { box, placed } = machineThatPlaces(home, async () => 0);
    const register = box.machine.exec;
    let published = false;
    box.machine.exec = async (command, options) => {
      if (!published && command.at(-1)?.includes("machine.json")) await publishHub(home, "other-hub"), (published = true);
      return register(command, options);
    };
    const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 0, setup: { machine: box.machine } });
    expect(code).toBe(0);
    expect(io.output()).toContain(question);
    expect(io.output()).toEndWith("· other-hub is your hub already, so Hedge places no other hub.");
    expect(placed).toEqual([]);
  });

  test("a placement whose apply fails says the hub is saved and to run hedge apply, and one that saves nothing says to place it again", async () => {
    const applyFails = await add(await hedgeWithoutHub(), "node-2", ["2", "my-hub"], { apply: 3 });
    expect(applyFails.code).toBe(1);
    expect(applyFails.output).toContain("node-2 is your devbox now.");
    expect(applyFails.output).toEndWith("· Your profile names my-hub the hub now. Fix what it says above, then run hedge apply on this machine.");

    const nothingSaved = await add(await hedgeWithoutHub(), "node-2", [""], { place: async () => 255 });
    expect(nothingSaved.code).toBe(1);
    expect(nothingSaved.output).toEndWith("✗ node-2 is not your hub yet. Fix what it says above, then run hedge hub here node-2 on node-2.");
  });

  test("the skill's check for a Hedge without a hub quotes what hedge hub status prints there", async () => {
    const home = await hedgeWithoutHub();
    const lines: string[] = [];
    expect(await main(["hub", "status"], { home, engineRoot, platform: "linux", print: (line) => lines.push(line) })).toBe(0);
    const notNamed = lines.at(-1)!.split(" Run")[0]!;
    expect(notNamed).toBe("The hub: not named.");
    const skill = readFileSync(join(engineRoot, "packs/base/skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    expect(skill).toContain(`\`hedge hub status\` prints \`${notNamed}\``);
  });
});

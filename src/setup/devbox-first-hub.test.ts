import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { engineRoot, fakeMachine, hedgeSetup, pushedAnswers, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const explainerHeadline = "One of your machines is the hub";
const question = "Which machine is your hub?";
const remoteHubHere = (host: string) => `PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; hedge hub here ${host}`;

async function hedgeWithoutHub() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  return home;
}

async function nameHub(home: string, hub: string) {
  const profile = profilePath(home);
  const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, hub }, null, 2) + "\n");
  await spawnGit(profile, "commit", "-q", "-am", "Name the hub");
  await spawnGit(profile, "push", "-q");
}

async function add(home: string, replies: string[], options: { platform?: "linux" | "darwin"; interactive?: boolean } = {}) {
  const io = scripted(replies);
  const box = fakeMachine(home);
  const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: options.platform ?? "linux", print: io.terminal.print, terminal: io.terminal, interactive: options.interactive ?? true, apply: async () => 0, setup: { machine: box.machine } });
  const placedOverSsh = box.runs.filter((run) => run.command.at(-1)?.endsWith("hedge hub here node-2")).map((run) => run.command.at(-1));
  return { code, output: io.output(), prompts: io.prompts, placedOverSsh };
}

describe("hedge machine add in a Hedge without a hub", () => {
  test("the first add explains the hub, asks which machine it is with the added machine first, and makes the added machine the hub once the add is done", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, [""]);
    expect(result.code).toBe(0);
    const explained = result.output.indexOf(explainerHeadline);
    const asked = result.output.indexOf(question);
    const added = result.output.indexOf("node-2 is your devbox now.");
    const placed = result.output.indexOf("▶ Make node-2 your hub");
    expect([explained > 0, asked > explained, added > asked, placed > added]).toEqual([true, true, true, true]);
    expect(result.output).toContain("  1) node-2, the machine you add now. It stays on, so the hub's jobs never wait. (default)");
    expect(result.prompts).toEqual(["Press ↵ for node-2, or type a number: "]);
    expect(result.placedOverSsh).toEqual([remoteHubHere("node-2")]);
  });

  test("a later add, with the hub named, shows neither the explainer nor the question, and places no hub", async () => {
    const home = await hedgeWithoutHub();
    await nameHub(home, "my-hub");
    const result = await add(home, []);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.output).not.toContain(question);
    expect(result.prompts).toEqual([]);
    expect(result.placedOverSsh).toEqual([]);
  });

  test("an add that no person answers, such as one an agent runs in the background, asks nothing, because the agent asks in the chat", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, [], { interactive: false });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(explainerHeadline);
    expect(result.prompts).toEqual([]);
    expect(result.placedOverSsh).toEqual([]);
  });

  test("picking this Linux machine asks its SSH name and places the hub here with hedge hub here", async () => {
    const home = await hedgeWithoutHub();
    const result = await add(home, ["2", "my-hub"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  2) This machine");
    expect(result.prompts.at(-1)).toStartWith("The SSH name your other machines reach this machine by");
    expect(result.output).toContain("▶ Make my-hub your hub");
    expect(result.output).toContain("✓ Saved the hub, my-hub, on Linux, in your profile and pushed it.");
    expect((await pushedAnswers(home)).hub).toBe("my-hub");
    expect(result.placedOverSsh).toEqual([]);
  });

  test("picking this Mac says in one line that a Mac cannot be the hub yet, and offers the added machine instead", async () => {
    const home = await hedgeWithoutHub();
    const taken = await add(home, ["2", ""], { platform: "darwin" });
    expect(taken.code).toBe(0);
    expect(taken.output).toContain("  2) This Mac. It sleeps when you close the lid, and the hub's jobs wait with it.");
    expect(taken.output).toContain("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.\nMake node-2 the hub instead? (Y/n) ");
    expect(taken.placedOverSsh).toEqual([remoteHubHere("node-2")]);
    expect((await pushedAnswers(home)).hub).toBeUndefined();

    const declined = await add(await hedgeWithoutHub(), ["2", "n"], { platform: "darwin" });
    expect(declined.code).toBe(0);
    expect(declined.output).toContain("· No hub yet. Run hedge hub here on the machine that should be the hub.");
    expect(declined.output).not.toContain("▶ Make");
    expect(declined.placedOverSsh).toEqual([]);
  });

  test("a placement that fails leaves the machine added and says how to finish", async () => {
    const home = await hedgeWithoutHub();
    const io = scripted(["2", "my-hub"]);
    const code = await main(["machine", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, interactive: true, apply: async () => 3, setup: { machine: fakeMachine(home).machine } });
    expect(code).toBe(1);
    expect(io.output()).toContain("node-2 is your devbox now.");
    expect(io.output()).toEndWith("✗ my-hub is not your hub yet. Fix what it says above, then run hedge hub here my-hub on this machine.");
  });
});

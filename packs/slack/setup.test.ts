import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { AvailableSource, KnownMachine } from "../../src/pack/types.ts";
import type { Machine } from "../../src/setup/commands.ts";
import { humanStep, packSignIn } from "../../src/setup/human.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";
import { Interrupted, secretReader } from "./lib/secret.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const ownerId = "U0OWNER";

describe("the secret reader", () => {
  function keyboard(tty = false) {
    const stream = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
    const modes: boolean[] = [];
    if (tty) {
      stream.isTTY = true;
      stream.setRawMode = (on) => void modes.push(on);
    }
    let interrupted = 0;
    let stopped = () => {};
    const ctrlC = new Promise<void>((resolve) => (stopped = resolve));
    const shown: string[] = [];
    const screen = new PassThrough();
    screen.on("data", (chunk) => shown.push(`${modes.at(-1) ? "raw" : "echo"}:${chunk}`));
    const reader = secretReader(stream as unknown as NodeJS.ReadStream, screen, () => (interrupted++, stopped()));
    return { stream, modes, reader, ctrlC, shown, interrupted: () => interrupted };
  }

  test("drops erased keys, splits lines, and stops on Ctrl-C or the end of input", async () => {
    const { stream, reader } = keyboard();
    stream.write("word-ab\x7fc\r\ncode-1\n");
    expect(await reader.read("first: ")).toBe("word-ac");
    expect(await reader.read("second: ")).toBe("code-1");
    const third = reader.read("third: ");
    stream.write("half\x03");
    await expect(third).rejects.toBeInstanceOf(Interrupted);
    const fourth = reader.read("fourth: ");
    stream.end();
    await expect(fourth).rejects.toBeInstanceOf(Interrupted);
  });

  test("keeps a CRLF and a character split across chunks whole, and erases a whole character", async () => {
    const { stream, reader } = keyboard();
    const first = reader.read("first: ");
    stream.write("word-1\r");
    expect(await first).toBe("word-1");
    const second = reader.read("second: ");
    const accent = Buffer.from("é");
    stream.write(Buffer.concat([Buffer.from("\ncode-"), accent.subarray(0, 1)]));
    stream.write(Buffer.concat([accent.subarray(1), Buffer.from("\x7fOK🙂\x7f\n")]));
    expect(await second).toBe("code-OK");
  });

  test("keeps echo off from the first question until it closes, and stops at once on Ctrl-C between questions", async () => {
    const { stream, modes, reader, ctrlC, interrupted } = keyboard(true);
    stream.write("word-1\n");
    await reader.read("first: ");
    stream.write("code-typed-ahead");
    stream.write("\x03");
    await ctrlC;
    expect(interrupted()).toBe(1);
    expect(modes).toEqual([true, false]);
    const { stream: early, reader: third, ctrlC: stoppedEarly, interrupted: earlyStops } = keyboard(true);
    early.write("word-1\n");
    await third.read("first: ");
    early.write("code-typed-ahead\nnext\x03");
    await stoppedEarly;
    expect(earlyStops()).toBe(1);
    const { stream: again, modes: kept, reader: second, shown } = keyboard(true);
    again.write("word-1\ncode-2\n");
    await second.read("first: ");
    await second.read("second: ");
    expect(kept).toEqual([true]);
    expect(shown.filter((text) => text.includes(": "))).toEqual(["raw:first: ", "raw:second: "]);
    second.close();
    expect(kept).toEqual([true, false]);
  });
});

describe("the Slack pairing step", () => {
  let sources: AvailableSource[];
  beforeAll(async () => {
    const engine = await engineSource();
    sources = [engine, ...skillSources(temp.make("skills-"), engine)];
  });
  const plan = (machine: KnownMachine = mac) => resolveEngine(sources, { packs: ["slack"], workflows: { "slack-thread": true }, settings: { "slack.userId": ownerId } }, machine);

  test("asks to pair the hub with the shared Slack app in the foreground, only while Start a thread from Slack is on", () => {
    const steps = plan().human.filter((item) => item.pack === "slack");
    expect(steps).toEqual([expect.objectContaining({ id: "slack-pair", interactive: true, workflow: "slack-thread" })]);
    expect(resolveEngine(sources, { packs: ["slack"], workflows: { "slack-thread": false }, settings: { "slack.userId": ownerId } }, mac).human.filter((item) => item.pack === "slack")).toEqual([]);
  });


  test("takes a team pack's shared app defaults whether the profile lists the team pack before or after Slack, and leaves them out without Slack", () => {
    const dir = temp.make("team-");
    const shared = { type: "string" as const, optional: true as const, ask: "never" as const };
    const manifest = { schema: 1 as const, name: "team", summary: "A team pack.", settingPrefixes: ["slack"], settings: [
      { ...shared, key: "slack.router", question: "Router?", default: "https://router.example.invalid" },
      { ...shared, key: "slack.sharedBotId", question: "Bot?", default: "U01234567" },
      { key: "slack.emoji", question: "Emoji?", type: "string" as const, default: "hedge" },
    ] };
    const team: AvailableSource = { ref: { name: "team", repo: "example/team-packs", ref: "main" }, dir, packs: [{ dir, manifest }] };
    const slackSettings = (packs: string[], workflows: Record<string, boolean> = {}): unknown[] => {
      const settings = resolveEngine([...sources, team], { packs, workflows, settings: { "slack.userId": ownerId } }, mac).settings;
      return [settings["slack.router"], settings["slack.sharedBotId"], settings["slack.emoji"]];
    };
    for (const packs of [["team", "slack"], ["slack", "team"]]) {
      expect([packs, slackSettings(packs)]).toEqual([packs, ["https://router.example.invalid", "U01234567", "hedge"]]);
      expect([packs, slackSettings(packs, { "slack-thread": false })]).toEqual([packs, ["https://router.example.invalid", "U01234567", undefined]]);
    }
    expect(slackSettings(["team"])).toEqual([undefined, undefined, undefined]);
  });

  test("ships the slack-pair skill, from its pack.ts, only while the Slack pack is on", () => {
    const skills = (packs: string[]) => resolveEngine(sources, { packs, settings: { "slack.userId": ownerId } }, mac).files.map((file) => file.target).filter((target) => target.endsWith("skills/slack-pair"));
    expect(skills(["slack"])).toContain(".agents/skills/slack-pair");
    expect(skills([])).toEqual([]);
  });

  test("is skipped without running the wizard when setup runs with --non-interactive", async () => {
    const step = plan().human.find((item) => item.pack === "slack")!;
    const ran: string[][] = [];
    const printed: string[] = [];
    const machine = {
      exec: async (command: string[]) => (ran.push(command), { code: 1, output: "" }),
      run: async (command: string[]) => (ran.push(command), 0),
      start: () => { throw new Error("no background sign-in"); },
      sleep: async () => {},
      openUrl: async () => {},
      has: () => true,
    } as unknown as Machine;
    const context = { terminal: { print: (line: string) => printed.push(line), ask: async () => "" }, machine, nonInteractive: true };
    const outcome = await humanStep(packSignIn(step, [], context, undefined), context).run();
    expect(outcome).toBe("unanswered");
    expect(ran).toEqual([step.probe]);
    expect(printed).toEqual([`  Needs you: ${step.say}`, "  In a terminal, run: sh -c 'hedge slack-trigger pair'"]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentReactions, botReactions, parseHubFrame, type Written } from "../../slack-router/wire.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { effectiveVerbosity, isStatusKey, replySocketPath, verbosityAllows, type AgentAbilities, type Verbosity } from "./lib/reply.ts";
import { slackReply, type ReplyCommandDeps } from "./lib/reply-command.ts";
import { serveReplies } from "./lib/reply-socket.ts";
import { routerLink } from "./lib/router-source.ts";
import { verbosityOf } from "./lib/shared-link.ts";
import { recordPack } from "../../src/pack/register.ts";
import slackPack from "./pack.ts";

const temp = tempDirs();
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  temp.cleanup();
});

const team = "T0TEAM";
const ownerId = "U0OWNER";
const start = 1_700_000_100_000;
const token = "f".repeat(64);
const legacy = "e".repeat(64);
const expired = "d".repeat(64);
const statusKey = "a".repeat(32);
const threadUrl = "https://app.t3.codes/threads/env-1/thread-1";
const both: AgentAbilities = { agentReactions: true, status: true };
const slackShaped = ["xoxb", "1234567890", "abcdefghijklmnop"].join("-");
const input = (text: string) => new Response(text).body!;
const unknownStatus: Written = { ok: false, code: "unavailable", unknown: true, message: "Slack may hold this status message already, so the router does not post it again" };

type Rig = { verbosity?: Verbosity; can?: AgentAbilities; visible?: boolean; answer?: Written };

async function agentRig({ verbosity, can = both, visible = true, answer = { ok: true } }: Rig = {}) {
  const home = temp.make("home-");
  const stateDir = join(home, ".local/state/hedge/slack");
  const statePath = join(stateDir, "slack-trigger.json");
  mkdirSync(stateDir, { recursive: true });
  const entry = { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000, threadUrl, threadTitle: "Fix checkout" };
  const replyTokens = { [token]: { ...entry, statusKey }, [legacy]: { ...entry, eventId: "Ev2" }, [expired]: { ...entry, eventId: "Ev3", expiresAt: start, statusKey } };
  writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens }));
  const link = routerLink();
  const frames: string[] = [];
  link.opened((frame) => (frames.push(frame), queueMicrotask(() => link.answered(JSON.parse(frame).requestId, answer)), true), true, can);
  link.permitted({ visibleReplies: visible });
  const logged: string[] = [];
  const server = await serveReplies({ home, stateDir, statePath, paired: { team, user: ownerId }, stillPaired: async () => true, now: () => start, log: (line) => logged.push(line), link, ...(verbosity ? { verbosity } : {}) });
  stops.push(() => server.stop());
  const ask = (route: string, body: Record<string, string>) =>
    fetch(`http://localhost/${route}`, { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (response) => [response.status, await response.json()]);
  const sent = () => frames.map((frame) => JSON.parse(frame) as Record<string, unknown>).map(({ requestId, ...rest }) => rest);
  const cli = (args: string[], text = "") => {
    const printed: string[] = [];
    const deps: ReplyCommandDeps = { home, stateDir, stdin: input(text), print: (line) => printed.push(line) };
    return slackReply(args, deps).then((code) => [code, printed]);
  };
  return { ask, sent, frames, logged, cli, home, stateDir };
}

const quietReact = { ok: false, code: "denied", message: "slack.verbosity is quiet, so T3 threads add no reactions in Slack; it must be updates or live" };
const statusRefusal = (verbosity: Verbosity) => ({ ok: false, code: "denied", message: `slack.verbosity is ${verbosity}, so T3 threads write no status message in Slack; it must be live` });

describe("slack.verbosity at the reply socket", () => {
  test.each([
    ["quiet, the default, posts replies as before and refuses reactions and status messages", undefined, [200, 403, 403]],
    ["quiet posts replies as before and refuses reactions and status messages", "quiet", [200, 403, 403]],
    ["updates posts replies and reactions and refuses status messages", "updates", [200, 200, 403]],
    ["live posts replies, reactions and status messages", "live", [200, 200, 200]],
  ] as const)("%s", async (_, verbosity, codes) => {
    const rig = await agentRig(verbosity ? { verbosity } : {});
    const level = verbosity ?? "quiet";

    const answers = [await rig.ask("reply", { token, text: "Found it" }), await rig.ask("react", { token, emoji: "rocket" }), await rig.ask("status", { token, text: "Looking at checkout" })];

    expect(answers).toEqual([
      [200, { ok: true }],
      codes[1] === 200 ? [200, { ok: true }] : [403, quietReact],
      codes[2] === 200 ? [200, { ok: true }] : [403, statusRefusal(level)],
    ]);
    expect(rig.sent().map((frame) => frame.action)).toEqual(["post", ...(codes[1] === 200 ? ["agent-react"] : []), ...(codes[2] === 200 ? ["status"] : [])]);
  });

  test("the levels allow what they name", () => {
    expect((["quiet", "updates", "live"] as const).map((level) => [verbosityAllows(level, "react"), verbosityAllows(level, "status")])).toEqual([[false, false], [true, false], [true, true]]);
  });

  test("a prompt offers only what both the setting and the router take", () => {
    expect([
      effectiveVerbosity("live", both),
      effectiveVerbosity("live", { agentReactions: true, status: false }),
      effectiveVerbosity("live", { agentReactions: false, status: false }),
      effectiveVerbosity("updates", both),
      effectiveVerbosity("quiet", both),
    ]).toEqual(["live", "updates", "quiet", "updates", "quiet"]);
  });

  test("the hub reads slack.verbosity, and stays quiet with a log line for a value it does not know", () => {
    const logged: string[] = [];
    const read = (value: unknown) => verbosityOf({ HEDGE_SETTINGS: JSON.stringify(value === undefined ? {} : { "slack.verbosity": value }) }, (line) => logged.push(line));

    expect([read(undefined), read("updates"), read("live"), read("loud"), read(3)]).toEqual(["quiet", "updates", "live", "quiet", "quiet"]);
    expect(logged).toEqual(Array(2).fill("shared Slack app: slack.verbosity is not quiet, updates or live, so T3 threads stay quiet in Slack: set it with hedge set slack.verbosity=quiet"));
  });
});

describe("a reaction from a T3 thread", () => {
  test("takes each of the 10 curated emoji, as the frame the router reads", async () => {
    const rig = await agentRig({ verbosity: "updates" });

    const answers = await Promise.all(agentReactions.map((emoji) => rig.ask("react", { token, emoji })));

    expect(answers).toEqual(agentReactions.map(() => [200, { ok: true }]));
    expect(rig.sent()).toEqual(agentReactions.map((emoji) => ({ type: "write", id: "Ev1", action: "agent-react", emoji })));
    expect(rig.frames.map((frame) => parseHubFrame(frame))).toEqual(rig.frames.map((frame) => JSON.parse(frame)).map(({ type, requestId, id, ...write }) => ({ type, requestId, id, write })));
    expect(rig.logged).toEqual(Array(10).fill("slack-reply react: added"));
  });

  test.each([...botReactions, "t3code", "custom-party", ":rocket:", "rocket::skin-tone-2", "Rocket", ""])("refuses the emoji %j and sends nothing", async (emoji) => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("react", { token, emoji })).toEqual([400, { ok: false, code: "invalid", message: `the emoji is not one of ${agentReactions.join(", ")}` }]);
    expect(rig.frames).toEqual([]);
  });

  test.each([
    ["an expired token", expired],
    ["an unknown token", "c".repeat(64)],
  ])("refuses %s and sends nothing", async (_, asked) => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("react", { token: asked, emoji: "rocket" })).toEqual([200, { ok: false, code: "denied", message: "the token is unknown, expired, or from another pairing" }]);
    expect(rig.frames).toEqual([]);
  });

  test("refuses a request without a token, or with a text, and sends nothing", async () => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("react", { emoji: "rocket" })).toEqual([400, { ok: false, code: "invalid", message: "the request must hold a token and an emoji and nothing else" }]);
    expect(await rig.ask("react", { token, emoji: "rocket", text: "hi" })).toEqual([400, { ok: false, code: "invalid", message: "the request must hold a token and an emoji and nothing else" }]);
    expect(rig.frames).toEqual([]);
  });

  test("refuses while visible replies are off for the owner", async () => {
    const rig = await agentRig({ verbosity: "live", visible: false });

    expect(await rig.ask("react", { token, emoji: "rocket" })).toEqual([200, { ok: false, code: "denied", message: "visible replies are off for you" }]);
    expect(rig.frames).toEqual([]);
  });

  test("has no way to remove a reaction: no unreact route on the socket and no unreact command", async () => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("unreact", { token, emoji: "rocket" })).toEqual([404, { ok: false, code: "invalid", message: "Hedge answers only POST /reply, /react and /status" }]);
    expect(await rig.cli(["unreact", "rocket", "--token", token])).toEqual([2, ["Usage: hedge slack-reply --token <token>, with the reply on standard input"]]);
    expect(await rig.cli(["react", "rocket", "--token", token, "--remove"])).toEqual([2, ["Usage: hedge slack-reply react <emoji> --token <token>"]]);
    expect(rig.frames).toEqual([]);
  });

  test("hedge slack-reply react adds it, and names the 10 emoji when given another", async () => {
    const rig = await agentRig({ verbosity: "updates" });

    expect(await rig.cli(["react", "tada", "--token", token])).toEqual([0, ["Added the reaction to the marked Slack message."]]);
    expect(await rig.cli(["react", "eyes", "--token", token])).toEqual([2, [`Hedge did not add the reaction: the emoji must be one of ${agentReactions.join(", ")}.`]]);
    expect(rig.sent()).toEqual([{ type: "write", id: "Ev1", action: "agent-react", emoji: "tada" }]);
  });

  test("hedge slack-reply react says why while slack.verbosity is quiet", async () => {
    const rig = await agentRig();

    expect(await rig.cli(["react", "tada", "--token", token])).toEqual([1, [`Hedge did not add the reaction: ${quietReact.message}.`]]);
    expect(rig.frames).toEqual([]);
  });

  test("an older router refuses it before any frame goes out", async () => {
    const rig = await agentRig({ verbosity: "live", can: { agentReactions: false, status: false } });

    expect(await rig.cli(["react", "tada", "--token", token])).toEqual([1, ["Hedge did not add the reaction: the router is too old to take reactions from T3 threads, so Hedge sent nothing; its operator must update it."]]);
    expect(await rig.cli(["status", "--token", token], "Looking")).toEqual([1, ["Hedge did not write the status: the router is too old to take status messages, so Hedge sent nothing; its operator must update it."]]);
    expect(rig.frames).toEqual([]);
  });
});

describe("a status message from a T3 thread", () => {
  test("goes to the router as the frame it reads, with the token's status key and the thread's link, and keeps tabs and line breaks", async () => {
    const rig = await agentRig({ verbosity: "live" });
    const text = "Found the cause:\n\tthe card form\r\nretries twice";

    expect(await rig.ask("status", { token, text })).toEqual([200, { ok: true }]);
    expect(rig.sent()).toEqual([{ type: "write", id: "Ev1", action: "status", statusKey, text, link: { url: threadUrl, label: "Fix checkout" } }]);
    expect(rig.frames.map((frame) => parseHubFrame(frame))).toEqual([{ type: "write", requestId: JSON.parse(rig.frames[0]!).requestId, id: "Ev1", write: { action: "status", statusKey, text, link: { url: threadUrl, label: "Fix checkout" } } }]);
    expect(rig.logged).toEqual(["slack-reply status: written"]);
  });

  test.each([
    ["its own token", `see ${token}`, "it holds a reply token"],
    ["another held token", `see ${legacy}`, "it holds a reply token"],
    ["a secret", `use ${slackShaped}`, "it looks like it holds a Slack token"],
    ["nothing but white space", " \n", "it is empty, or longer than 3000 characters once Slack's &, < and > are escaped"],
    ["a NUL", "a\u0000b", "it holds control characters"],
    ["a C1 next line", "a\u0085b", "it holds control characters"],
    ["the last C1 character", "a\u009fb", "it holds control characters"],
    ["a delete", "a\u007fb", "it holds control characters"],
    ["a vertical tab", "a\u000bb", "it holds control characters"],
  ])("refuses a status with %s at the socket and sends nothing", async (_, text, problem) => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("status", { token, text })).toEqual([400, { ok: false, code: "invalid", message: problem }]);
    expect(rig.frames).toEqual([]);
  });

  test("refuses a token from a Hedge before status messages, which has no status key", async () => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.ask("status", { token: legacy, text: "Looking" })).toEqual([200, { ok: false, code: "denied", message: "this token has no status message, because a Hedge before status messages made it; use the token of a newer mark" }]);
    expect(rig.frames).toEqual([]);
  });

  test("hedge slack-reply status takes the status on standard input only, so its text never lands in an argument", async () => {
    const rig = await agentRig({ verbosity: "live" });
    const said = "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token <token>, with the status on standard input";

    const refused = await Promise.all([["status", "--token", token, "my words"], ["status", "my words", "--token", token], ["status", "my words"], ["status"], ["status", `--token=${token}`]].map((args) => rig.cli(args, "Looking")));

    expect(refused).toEqual(Array(5).fill([2, [said]]));
    expect(rig.frames).toEqual([]);
    expect(await rig.cli(["status", "--token", token], "Looking at checkout\n")).toEqual([0, ["Wrote the status message in the Slack thread."]]);
    expect(rig.sent().map((frame) => frame.text)).toEqual(["Looking at checkout"]);
  });

  test.each([
    ["its own token", `see ${token}`, "it holds the reply token"],
    ["a secret", `use ${slackShaped}`, "it looks like it holds a Slack token"],
    ["a C1 control character", "a\u0085b", "it holds control characters"],
    ["a NUL", "a\u0000b", "it holds control characters"],
  ])("hedge slack-reply status refuses %s before it reaches the hub", async (_, text, problem) => {
    const home = temp.make("home-");
    const stateDir = join(home, ".local/state/hedge/slack");
    mkdirSync(stateDir, { recursive: true });
    const requests: string[] = [];
    const server = Bun.serve({ unix: replySocketPath(stateDir), fetch: async (request) => (requests.push(await request.text()), Response.json({ ok: true })) });
    stops.push(() => server.stop(true));
    const printed: string[] = [];

    expect(await slackReply(["status", "--token", token], { home, stateDir, stdin: input(text), print: (line) => printed.push(line) })).toBe(1);
    expect([printed, requests]).toEqual([[`Hedge did not write the status: ${problem}.`], []]);
  });

  test("when the router cannot tell whether Slack holds the status, the command says so and not to send it again blindly", async () => {
    const rig = await agentRig({ verbosity: "live", answer: unknownStatus });

    expect(await rig.ask("status", { token, text: "first" })).toEqual([200, unknownStatus]);
    expect(await rig.cli(["status", "--token", token], "second")).toEqual([1, ["hedge slack-reply status: outcome unknown. Slack may already show this status or its update, so read the Slack thread first, and never send the same status again blindly."]]);
    expect(rig.logged).toEqual(["slack-reply status: unavailable, outcome unknown", "slack-reply status: unavailable, outcome unknown"]);
  });

  test("hedge slack-reply status says the hub takes none when no socket listens", async () => {
    const home = temp.make("home-");
    const stateDir = join(home, ".local/state/hedge/slack");
    mkdirSync(stateDir, { recursive: true });
    const printed: string[] = [];

    expect(await slackReply(["status", "--token", token], { home, stateDir, stdin: input("Looking"), print: (line) => printed.push(line) })).toBe(1);
    expect(printed).toEqual(["Hedge did not write the status: the Slack trigger on the hub takes no status messages right now. Check that the Slack trigger runs on the hub and the hub is paired with the shared Slack app."]);
    expect(replySocketPath(stateDir)).toEndWith("reply.sock");
  });
});

describe("slack-reply arguments, checked where they are typed before a node sends them to the hub", () => {
  const token = "a".repeat(64);
  const checkArgs = recordPack(slackPack).code.commands["slack-reply"]!.checkArgs!;

  test.each([
    [["status", "--token", token, "half done"], "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token <token>, with the status on standard input"],
    [["status", "half done", "--token", token], "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token <token>, with the status on standard input"],
    [["status", "--token", "short"], "Hedge did not write the status: the token is not the 64-character token from the prompt of your thread."],
    [["react", "smile", "--token", token], `Hedge did not add the reaction: the emoji must be one of ${agentReactions.join(", ")}.`],
    [["react", "rocket", "--token", token, "extra"], "Usage: hedge slack-reply react <emoji> --token <token>"],
    [["--token", token, "hello"], "Usage: hedge slack-reply --token <token>, with the reply on standard input"],
  ])("refuses %j", async (args, refusal) => {
    expect(await checkArgs(args)).toBe(refusal);
  });

  test.each([[["status", "--token", token]], [["react", "rocket", "--token", token]], [["--token", token]], [["status", "--help"]], [["react", "-h"]], [["--help"]]])("passes %j to the hub", async (args) => {
    expect(await checkArgs(args)).toBeUndefined();
  });
});

test.each([["a".repeat(16), true], ["0f".repeat(32), true], ["a".repeat(15), false], ["a".repeat(65), false], ["A".repeat(32), false], ["g".repeat(32), false]])("takes %s as a status key only when the router does too: %p", (key, taken) => {
  expect(isStatusKey(key)).toBe(taken);
  expect(parseHubFrame(JSON.stringify({ type: "write", requestId: "r1", id: "Ev1", action: "status", statusKey: key, text: "half done" }))).toMatchObject({ write: taken ? { action: "status", statusKey: key } : undefined });
});

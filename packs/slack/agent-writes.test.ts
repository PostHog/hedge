import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnRunner, type CommandRunner } from "../../src/adapters/run.ts";
import { main } from "../../src/cli.ts";
import { spawnAsync } from "../../src/testing/spawn.ts";
import { agentReactions, botReactions, parseHubFrame, type Written } from "../../slack-router/wire.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { effectiveVerbosity, isStatusKey, replySocketPath, verbosityAllows, type AgentAbilities, type Verbosity } from "./lib/reply.ts";
import { slackReply, type ReplyCommandDeps } from "./lib/reply-command.ts";
import { mutedAgain, tokenFree } from "./lib/reply.ts";
import { broadcastEditDenied, channelPostsDenied, messageGone, mutedAgain as routerMutedAgain, mutedByOwner as routerMutedByOwner, notHedgePost, routerLimits, slackHeldEdits, slackHeldStatusEdits, slackRateLimited, statusEditsPerMinute, statusEditsPerPersonPerMinute, statusNotLive } from "../../slack-router/writes.ts";
import { serveReplies } from "./lib/reply-socket.ts";
import { routerLink } from "./lib/router-source.ts";
import { verbosityOf } from "./lib/shared-link.ts";

const temp = tempDirs();
const tokenDirs = tempDirs();
afterAll(() => tokenDirs.cleanup());
const tokenFile = (value: string | Uint8Array) => {
  const path = join(tokenDirs.make("slack-token-"), "token.txt");
  writeFileSync(path, value);
  return path;
};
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
const input = (text: string | Uint8Array) => new Response(typeof text === "string" ? text : Buffer.from(text)).body!;
const unknownStatus: Written = { ok: false, code: "unavailable", unknown: true, message: "Slack may hold this status message already, so the router does not post it again" };

type Rig = { verbosity?: Verbosity; can?: AgentAbilities; visible?: boolean; answer?: Written | ((frame: Record<string, unknown>) => Written); mutes?: boolean; edits?: boolean; broadcasts?: boolean; allowTargets?: boolean; channelThreads?: boolean; pairing?: string; tokens?: Record<string, object> };

async function agentRig({ verbosity, can = both, visible = true, answer = { ok: true }, mutes = true, edits = true, broadcasts = true, allowTargets = false, channelThreads = false, pairing, tokens = {} }: Rig = {}) {
  const home = temp.make("home-");
  const stateDir = join(home, ".local/state/hedge/slack");
  const statePath = join(stateDir, "slack-trigger.json");
  mkdirSync(stateDir, { recursive: true });
  const entry = { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000, threadUrl, threadTitle: "Fix checkout" };
  const replyTokens = { [token]: { ...entry, statusKey }, [legacy]: { ...entry, eventId: "Ev2" }, [expired]: { ...entry, eventId: "Ev3", expiresAt: start, statusKey }, ...tokens };
  writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens }));
  const link = routerLink();
  const frames: string[] = [];
  const answerOf = typeof answer === "function" ? answer : () => answer;
  link.opened((frame) => (frames.push(frame), queueMicrotask(() => link.answered(JSON.parse(frame).requestId, answerOf(JSON.parse(frame)))), true), true, can, { threadMute: mutes, replyEdit: edits, broadcast: broadcasts, allowTargets, channelThreads });
  link.permitted({ visibleReplies: visible });
  const logged: string[] = [];
  const server = await serveReplies({ home, stateDir, statePath, paired: { team, user: ownerId, ...(pairing ? { fingerprint: pairing } : {}) }, stillPaired: async () => true, now: () => start, log: (line) => logged.push(line), link, ...(allowTargets ? { allowConsented: async () => true } : {}), ...(verbosity ? { verbosity } : {}) });
  stops.push(() => server.stop());
  const ask = (route: string, body: Record<string, unknown>) =>
    fetch(`http://localhost/${route}`, { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (response) => [response.status, await response.json()]);
  const sent = () => frames.map((frame) => JSON.parse(frame) as Record<string, unknown>).map(({ requestId, ...rest }) => rest);
  const cli = (args: string[], text = "") => {
    const printed: string[] = [];
    const deps: ReplyCommandDeps = { home, stateDir, stdin: input(text), print: (line) => printed.push(line) };
    return slackReply(args, deps).then((code) => [code, printed]);
  };
  return { ask, sent, frames, logged, cli, home, stateDir };
}

type Answer = { code: number; stdout: string; stderr: string };
type SshCall = { line: string; stdin?: string };
const engineRoot = join(import.meta.dir, "../..");

function nodeRig(hub?: { home: string; stateDir: string }, answers: Answer[] = []) {
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": ownerId }, workflows: {}, hub: "hub-1", devboxes: ["node-2"] }));
  const home = temp.make("node-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", coder: true, name: "node-2", profileDir: profile }));
  const login = temp.make("login-");
  mkdirSync(join(login, ".local/share/hedge/engine"), { recursive: true });
  writeFileSync(join(login, ".local/share/hedge/engine/hedge"), `printf '%s\\0' "$@"\n`);
  const calls: SshCall[] = [];
  const forwarded: boolean[] = [];
  const fakeSsh = join(login, "ssh");
  writeFileSync(fakeSsh, `#!/bin/sh\ncat > "$1"\n`, { mode: 0o755 });
  const ssh: CommandRunner = async (command, options = {}) => {
    const line = command.at(-1)!;
    forwarded.push(!!(options.forward || options.inherit));
    const saved = join(login, `stdin-${calls.length}`);
    if (options.input !== undefined) await spawnRunner([fakeSsh, saved], options);
    const stdin = existsSync(saved) ? readFileSync(saved, "utf8") : undefined;
    calls.push({ line, ...(stdin !== undefined ? { stdin } : {}) });
    const words = (await spawnAsync(["sh", "-c", line], { cwd: login, env: { HOME: login, PATH: "/usr/bin:/bin" } })).stdout.split("\0").slice(0, -1);
    const scripted = answers.shift();
    if (scripted || !hub) return scripted ?? { code: 0, stdout: "", stderr: "" };
    const out: string[] = [];
    const code = await slackReply(words.slice(1), { home: hub.home, stateDir: hub.stateDir, stdin: input(stdin ?? ""), print: (line) => out.push(line) });
    return { code, stdout: out.map((line) => `${line}\n`).join(""), stderr: "" };
  };
  const run = async (args: string[], text: string | Uint8Array = "") => {
    const printed: string[] = [];
    const code = await main(["slack-reply", ...args], { home, engineRoot, platform: "linux", env: {}, print: (line) => printed.push(line), hostname: () => "node-2", capture: ssh, stdin: () => input(text) });
    return [code, printed] as const;
  };
  return { run, calls, home, forwarded };
}

const quietReact = { ok: false, code: "denied", message: "slack.verbosity is quiet, so T3 threads add no reactions in Slack; it must be updates or live" };
const statusRefusal = (verbosity: Verbosity) => ({ ok: false, code: "denied", message: `slack.verbosity is ${verbosity}, so T3 threads write no status message in Slack; it must be live` });

describe("the token on standard input, as a node sends it", () => {
  test("the hub takes the token from the first line and the text from the rest, and holds the token out of the text", async () => {
    const rig = await agentRig({ verbosity: "live" });

    expect(await rig.cli(["--token-file", "-"], `${token}\nFound the cause.\n`)).toEqual([0, ["Posted the reply in the Slack thread."]]);
    expect(await rig.cli(["status", "--token-file", "-"], `${token}\nLooking at checkout`)).toEqual([0, ["Wrote the status message in the Slack thread."]]);
    expect(await rig.cli(["react", "wave", "--token-file", "-"], `${token}\n`)).toEqual([0, ["Added the reaction to the marked Slack message."]]);
    expect(rig.sent().map((frame) => frame.text ?? frame.emoji)).toEqual(["Found the cause.", "Looking at checkout", "wave"]);
    expect(await rig.cli(["--token-file", "-"], `${"0".repeat(64)}\nhi`)).toEqual([1, [expect.stringContaining("Hedge did not post the reply")]]);
    expect(await rig.cli(["--token-file", "-"], "hi")).toEqual([2, ["Hedge did not post the reply: the token file does not hold the 64-character token from the prompt of your thread."]]);
  });
});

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
    expect(rig.logged).toEqual(Array(10).fill("slack-reply react: added, for Slack event Ev1"));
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

    expect(await rig.ask("unreact", { token, emoji: "rocket" })).toEqual([404, { ok: false, code: "invalid", message: "Hedge answers only POST /reply, /react, /status, /unmute and /edit" }]);
    expect(await rig.cli(["unreact", "rocket", "--token-file", tokenFile(token)])).toEqual([2, ["Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input"]]);
    expect(await rig.cli(["react", "rocket", "--token-file", tokenFile(token), "--remove"])).toEqual([2, ["Usage: hedge slack-reply react <emoji> --token-file <file>"]]);
    expect(rig.frames).toEqual([]);
  });

  test("hedge slack-reply react adds it, and names the 10 emoji when given another", async () => {
    const rig = await agentRig({ verbosity: "updates" });

    expect(await rig.cli(["react", "tada", "--token-file", tokenFile(token)])).toEqual([0, ["Added the reaction to the marked Slack message."]]);
    expect(await rig.cli(["react", "eyes", "--token-file", tokenFile(token)])).toEqual([2, [`Hedge did not add the reaction: the emoji must be one of ${agentReactions.join(", ")}.`]]);
    expect(rig.sent()).toEqual([{ type: "write", id: "Ev1", action: "agent-react", emoji: "tada" }]);
  });

  test("hedge slack-reply react says why while slack.verbosity is quiet", async () => {
    const rig = await agentRig();

    expect(await rig.cli(["react", "tada", "--token-file", tokenFile(token)])).toEqual([1, [`Hedge did not add the reaction: ${quietReact.message}.`]]);
    expect(rig.frames).toEqual([]);
  });

  test("an older router refuses it before any frame goes out", async () => {
    const rig = await agentRig({ verbosity: "live", can: { agentReactions: false, status: false } });

    expect(await rig.cli(["react", "tada", "--token-file", tokenFile(token)])).toEqual([1, ["Hedge did not add the reaction: the router is too old to take reactions from T3 threads, so Hedge sent nothing; its operator must update it."]]);
    expect(await rig.cli(["status", "--token-file", tokenFile(token)], "Looking")).toEqual([1, ["Hedge did not write the status: the router is too old to take status messages, so Hedge sent nothing; its operator must update it."]]);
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
    expect(rig.logged).toEqual(["slack-reply status: written, for T3 thread https://app.t3.codes/threads/env-1/thread-1"]);
  });

  test.each([
    ["its own token", `see ${token}`, "it holds a reply token"],
    ["another held token", `see ${legacy}`, "it holds a reply token"],
    ["a secret", `use ${slackShaped}`, "it looks like it holds a Slack token"],
    ["nothing but white space", " \n", "it is empty, or longer than 3000 characters once rendered for Slack"],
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
    const said = "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token-file <file>, with the status on standard input";

    const refused = await Promise.all([["status", "--token-file", tokenFile(token), "my words"], ["status", "my words", "--token-file", tokenFile(token)], ["status", "my words"], ["status"], ["status", `--token=${token}`]].map((args) => rig.cli(args, "Looking")));

    expect(refused).toEqual(Array(5).fill([2, [said]]));
    expect(rig.frames).toEqual([]);
    expect(await rig.cli(["status", "--token-file", tokenFile(token)], "Looking at checkout\n")).toEqual([0, ["Wrote the status message in the Slack thread."]]);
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

    expect(await slackReply(["status", "--token-file", tokenFile(token)], { home, stateDir, stdin: input(text), print: (line) => printed.push(line) })).toBe(1);
    expect([printed, requests]).toEqual([[`Hedge did not write the status: ${problem}.`], []]);
  });

  test("when the router cannot tell whether Slack holds the status, the command says so and not to send it again blindly", async () => {
    const rig = await agentRig({ verbosity: "live", answer: unknownStatus });

    expect(await rig.ask("status", { token, text: "first" })).toEqual([200, unknownStatus]);
    expect(await rig.cli(["status", "--token-file", tokenFile(token)], "second")).toEqual([1, ["hedge slack-reply status: outcome unknown. Slack may already show this status or its update, so read the Slack thread first, and never send the same status again blindly."]]);
    expect(rig.logged).toEqual(Array(2).fill("slack-reply status: unavailable, outcome unknown, for T3 thread https://app.t3.codes/threads/env-1/thread-1"));
  });

  test("hedge slack-reply status says the hub takes none when no socket listens", async () => {
    const home = temp.make("home-");
    const stateDir = join(home, ".local/state/hedge/slack");
    mkdirSync(stateDir, { recursive: true });
    const printed: string[] = [];

    expect(await slackReply(["status", "--token-file", tokenFile(token)], { home, stateDir, stdin: input("Looking"), print: (line) => printed.push(line) })).toBe(1);
    expect(printed).toEqual(["Hedge did not write the status: the Slack trigger on the hub takes no status messages right now. Check that the Slack trigger runs on the hub and the hub is paired with the shared Slack app."]);
    expect(replySocketPath(stateDir)).toEndWith("reply.sock");
  });
});

describe("slack-reply on a node, checked before SSH", () => {
  test.each([
    [[], "Hedge did not post the reply", "Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input"],
    [["--broadcast"], "Hedge did not post the reply", "Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input"],
    [["status"], "Hedge did not write the status", "Usage: hedge slack-reply status --token-file <file>, with the status on standard input"],
    [["react", "rocket"], "Hedge did not add the reaction", "Usage: hedge slack-reply react <emoji> --token-file <file>"],
    [["edit", "1700000100.000200"], "Hedge did not edit the reply in the Slack thread", "Usage: hedge slack-reply edit <message_ts> --token-file <file>"],
    [["unmute"], "Hedge did not unmute the Slack thread", "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
  ])("refuses a token in an argument for %j, and starts no SSH", async (before, failed, usage) => {
    const node = nodeRig();

    expect(await node.run([...before, "--token", token], "hi")).toEqual([2, [`${failed}: the token never goes in an argument, where the process list shows it. Save it to a file with your file tool, and pass that file with --token-file. ${usage}`]]);
    expect(node.calls).toEqual([]);
  });

  test.each([
    [["status", "--token-file", tokenFile(token), "half done"], "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token-file <file>, with the status on standard input"],
    [["status", "half done", "--token-file", tokenFile(token)], "Hedge did not write the status: the status goes on standard input, never in an argument. Usage: hedge slack-reply status --token-file <file>, with the status on standard input"],
    [["react", "smile", "--token-file", tokenFile(token)], `Hedge did not add the reaction: the emoji must be one of ${agentReactions.join(", ")}.`],
    [["react", "rocket", "--token-file", tokenFile(token), "extra"], "Usage: hedge slack-reply react <emoji> --token-file <file>"],
    [["--token-file", tokenFile(token), "hello"], "Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input"],
  ])("refuses %j and starts no SSH", async (args, refusal) => {
    const node = nodeRig();

    expect(await node.run(args, "hi")).toEqual([2, [refusal]]);
    expect(node.calls).toEqual([]);
  });

  test.each([[["status", "--help"]], [["react", "-h"]], [["--help"]], [["unmute", "--help"]]])("hands %j to the hub as it is", async (args) => {
    const node = nodeRig();

    await node.run(args);
    expect(node.calls.map(({ line, stdin }) => [line.endsWith(` slack-reply ${args.join(" ")}`), stdin])).toEqual([[true, undefined]]);
  });

  const unreadable = "Hedge did not post the reply: Hedge could not read the token file. Save the token from the prompt of your thread to the file the prompt names, with your file tool, and pass that file with --token-file.";
  const wrongToken = "Hedge did not post the reply: the token file does not hold the 64-character token from the prompt of your thread.";

  test.each([
    ["the token itself in place of the file", () => token, unreadable, 1],
    ["a missing file", () => "/nowhere/token.txt", unreadable, 1],
    ["a folder", () => tokenDirs.make("slack-token-"), unreadable, 1],
    ["a device", () => "/dev/null", unreadable, 1],
    ["a file longer than a token line", () => tokenFile(`${token}${" ".repeat(17)}`), unreadable, 1],
    ["a file that is not UTF-8", () => tokenFile(new Uint8Array([0xff, 0xfe])), unreadable, 1],
    ["a link to a token file", () => { const path = join(tokenDirs.make("slack-token-"), "link.txt"); symlinkSync(tokenFile(token), path); return path; }, unreadable, 1],
    ["a short token", () => tokenFile("f".repeat(63)), wrongToken, 2],
    ["a token in capitals", () => tokenFile(token.toUpperCase()), wrongToken, 2],
  ])("refuses %s with a fixed line that names no path, and starts no SSH", async (_, path, said, exit) => {
    const node = nodeRig();
    const named = path();

    expect(await node.run(["--token-file", named], "hi")).toEqual([exit, [said]]);
    expect(node.calls).toEqual([]);
  });

  test("refuses a named pipe as the token file without waiting on it", async () => {
    const pipe = join(tokenDirs.make("slack-token-"), "pipe");
    expect((await spawnAsync(["mkfifo", pipe])).exitCode).toBe(0);
    const node = nodeRig();

    expect(await node.run(["--token-file", pipe], "hi")).toEqual([1, [unreadable]]);
    expect(node.calls).toEqual([]);
  });

  test.each([
    ["more than 16 KiB", "x".repeat(16 * 1024 + 1), "Hedge did not post the reply: standard input holds more than 16 KiB."],
    ["no UTF-8 text", new Uint8Array([0x68, 0xff, 0x69]), "Hedge did not post the reply: standard input is not UTF-8 text."],
    ["its own token", `see ${token}`, "Hedge did not post the reply: it holds the reply token."],
    ["a secret", `use ${slackShaped}`, "Hedge did not post the reply: it looks like it holds a Slack token."],
  ])("refuses standard input with %s and starts no SSH", async (_, text, said) => {
    const node = nodeRig();

    expect(await node.run(["--token-file", tokenFile(token)], text)).toEqual([1, [said]]);
    expect(node.calls).toEqual([]);
  });

  test("refuses a token line or a reply past its own limit on a token from standard input", async () => {
    const node = nodeRig();

    expect(await node.run(["--token-file", "-"], `${token}${" ".repeat(17)}\nhi`)).toEqual([2, [wrongToken]]);
    expect(await node.run(["--token-file", "-"], `${token}\n${"x".repeat(16 * 1024 + 1)}`)).toEqual([1, ["Hedge did not post the reply: standard input holds more than 16 KiB."]]);
    expect((await node.run(["react", "rocket", "--token-file", "-"], `${token}\n${"x".repeat(64)}`))[0]).toBe(1);
    expect(node.calls).toEqual([]);
  });

  test("reads a token file under ~/ from the home folder, and leaves it readable by its owner only", async () => {
    const hub = await agentRig();
    const node = nodeRig(hub);
    const saved = join(node.home, ".local/state/hedge/reply-tokens/t.txt");
    mkdirSync(join(node.home, ".local/state/hedge/reply-tokens"), { recursive: true });
    writeFileSync(saved, `${token}\n`);
    chmodSync(saved, 0o644);

    expect(await node.run(["--token-file", "~/.local/state/hedge/reply-tokens/t.txt"], "Found it.")).toEqual([0, ["Posted the reply in the Slack thread."]]);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
  });

  test("leaves the mode of a file that holds no token as it is", async () => {
    const node = nodeRig();
    const script = join(node.home, "build.sh");
    writeFileSync(script, "#!/bin/sh\necho build\n");
    chmodSync(script, 0o755);
    const shared = join(node.home, "shared.txt");
    writeFileSync(shared, `${token}x\n`);
    chmodSync(shared, 0o644);

    expect((await node.run(["--token-file", script], "hi"))[0]).toBe(2);
    expect((await node.run(["--token-file", shared], "hi"))[0]).toBe(2);
    expect([statSync(script).mode & 0o777, statSync(shared).mode & 0o777]).toEqual([0o755, 0o644]);
    expect(node.calls).toEqual([]);
  });

  test("a body that ends in blank lines reaches Slack the same from a node as on the hub", async () => {
    const hub = await agentRig();
    const node = nodeRig(hub);
    const body = "Found it.\n\n";

    expect(await node.run(["--token-file", tokenFile(token)], body)).toEqual([0, ["Posted the reply in the Slack thread."]]);
    expect(await hub.cli(["--token-file", tokenFile(token)], body)).toEqual([0, ["Posted the reply in the Slack thread."]]);
    const [fromNode, onHub] = hub.sent().map((frame) => frame.text);
    expect(fromNode).toBe("Found it.\n");
    expect(fromNode).toBe(onHub);
  });
});


test.each([["a".repeat(16), true], ["0f".repeat(32), true], ["a".repeat(15), false], ["a".repeat(65), false], ["A".repeat(32), false], ["g".repeat(32), false]])("takes %s as a status key only when the router does too: %p", (key, taken) => {
  expect(isStatusKey(key)).toBe(taken);
  expect(parseHubFrame(JSON.stringify({ type: "write", requestId: "r1", id: "Ev1", action: "status", statusKey: key, text: "half done" }))).toMatchObject({ write: taken ? { action: "status", statusKey: key } : undefined });
});

describe("hedge slack-reply unmute", () => {
  const key = "c".repeat(32);
  const unknownUnmute: Written = { ok: false, code: "unavailable", unknown: true, message: "the router did not get the database answer for unmute; retry with the same unmuteKey" };
  const routerKey = (chosen: string) => createHash("sha256").update(chosen).digest("hex").slice(0, 32);
  const unmuteFrames = (frames: string[]) => frames.map((frame) => JSON.parse(frame) as Record<string, unknown>).map(({ requestId, ...rest }) => rest);

  test.each(["quiet", "updates", "live"] as const)("sends a new 32-character unmute key to the router at slack.verbosity %s, and logs no token or key", async (verbosity) => {
    const rig = await agentRig({ verbosity });

    expect(await rig.cli(["unmute", "--token-file", tokenFile(token)])).toEqual([0, ["Unmuted Hedge replies in the Slack thread."]]);
    const [sent] = rig.sent();
    expect([sent?.type, sent?.id, sent?.action, /^[a-f0-9]{32}$/.test(String(sent?.unmuteKey))]).toEqual(["write", "Ev1", "unmute", true]);
    expect(rig.frames.map((frame) => parseHubFrame(frame)?.type)).toEqual(["write"]);
    expect(rig.logged).toEqual(["slack-reply unmute: unmuted, for Slack event Ev1"]);
    expect(rig.logged.join("\n")).not.toContain(String(sent?.unmuteKey));
  });

  test.each([[["unmute", "--token-file", tokenFile(token), "--key", key]], [["unmute", "--key", key, "--token-file", tokenFile(token)]]])("takes --key before or after --token: %j", async (args) => {
    const rig = await agentRig();

    expect(await rig.cli(args)).toEqual([0, ["Unmuted Hedge replies in the Slack thread."]]);
    expect(unmuteFrames(rig.frames)).toEqual([{ type: "write", id: "Ev1", action: "unmute", unmuteKey: routerKey(key) }]);
  });

  test("when the outcome is unknown, prints the key to retry with and never the token, and a retry with --key sends the same key", async () => {
    const rig = await agentRig({ answer: unknownUnmute });

    const [code, printed] = await rig.cli(["unmute", "--token-file", tokenFile(token)]);
    const minted = String((printed as string[])[0]?.match(/--key ([a-f0-9]{32})/)?.[1]);
    expect([code, printed]).toEqual([1, [`hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with --key ${minted} (do not drop --key).`]]);
    expect(JSON.stringify(printed)).not.toContain(token);
    const [retryCode, retryPrinted] = await rig.cli(["unmute", "--token-file", tokenFile(token), "--key", minted]);
    expect([retryCode, retryPrinted]).toEqual([1, ["hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with the same --key value you supplied (do not drop --key)."]]);
    expect(JSON.stringify(retryPrinted)).not.toContain(minted);
    expect(rig.sent().map((frame) => frame.unmuteKey)).toEqual([routerKey(minted), routerKey(minted)]);
  });

  test.each([
    [["unmute", "--token-file", tokenFile(token), "--key", "C".repeat(32)], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", "c".repeat(15)], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", "c".repeat(65)], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", "c".repeat(16)], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", "c".repeat(48)], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", token], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", legacy], "Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."],
    [["unmute", "--token-file", tokenFile(token), "--key", token.slice(0, 32)], "Hedge did not unmute the Slack thread: the key is part of the reply token. Leave out --key, and Hedge makes a new key."],
    [["unmute", "--token-file", tokenFile(`${key}${"0".repeat(32)}`), "--key", key], "Hedge did not unmute the Slack thread: the key is part of the reply token. Leave out --key, and Hedge makes a new key."],
    [["unmute", "--token-file", tokenFile("short")], "Hedge did not unmute the Slack thread: the token file does not hold the 64-character token from the prompt of your thread."],
    [["unmute"], "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
    [["unmute", "--key", key], "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
    [["unmute", "--token-file", tokenFile(token), "--token-file", tokenFile(token)], "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
    [["unmute", "--token-file", tokenFile(token), "--key"], "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
    [["unmute", "--token-file", tokenFile(token), "now"], "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]"],
  ])("refuses %j before it reaches the hub", async (args, refusal) => {
    const rig = await agentRig();

    expect(await rig.cli(args)).toEqual([2, [refusal]]);
    expect(rig.frames).toEqual([]);
  });

  test("refuses at the socket while the router does not take thread mute, and sends nothing", async () => {
    const rig = await agentRig({ mutes: false });

    expect(await rig.ask("unmute", { token, unmuteKey: key })).toEqual([200, { ok: false, code: "denied", message: "the router does not support unmuting threads yet" }]);
    expect(await rig.cli(["unmute", "--token-file", tokenFile(token)])).toEqual([1, ["Hedge did not unmute the Slack thread: the router does not support unmuting threads yet."]]);
    expect(rig.frames).toEqual([]);
  });

  test.each([
    ["a malformed unmuteKey", { token, unmuteKey: "nope" }, "the unmuteKey is not 32 lowercase hexadecimal characters"],
    ["the reply token as the unmuteKey", { token, unmuteKey: token }, "the unmuteKey is not 32 lowercase hexadecimal characters"],
    ["a 16-character unmuteKey", { token, unmuteKey: key.slice(0, 16) }, "the unmuteKey is not 32 lowercase hexadecimal characters"],
    ["half of the token it sends", { token, unmuteKey: token.slice(16, 48) }, "the unmuteKey is part of a reply token"],
    ["a text in place of the key", { token, text: "hi" }, "the request must hold a token and an unmuteKey and nothing else"],
    ["no token", { unmuteKey: key }, "the request must hold a token and an unmuteKey and nothing else"],
  ])("the socket refuses %s and sends nothing", async (_, body, message) => {
    const rig = await agentRig();

    expect(await rig.ask("unmute", body)).toEqual([400, { ok: false, code: "invalid", message }]);
    expect(rig.frames).toEqual([]);
  });

  test("sends the router only a hash of the key, so a key copied from another token the hub holds shows nothing of it", async () => {
    const rig = await agentRig();
    const half = legacy.slice(0, 32);

    expect(await rig.ask("unmute", { token, unmuteKey: half })).toEqual([200, { ok: true }]);
    expect(unmuteFrames(rig.frames)).toEqual([{ type: "write", id: "Ev1", action: "unmute", unmuteKey: routerKey(half) }]);
    expect(JSON.stringify(rig.frames)).not.toContain(half);
  });

  test("refuses an expired token and while visible replies are off", async () => {
    const off = await agentRig({ visible: false });
    const rig = await agentRig();

    expect(await off.ask("unmute", { token, unmuteKey: key })).toEqual([200, { ok: false, code: "denied", message: "visible replies are off for you" }]);
    expect(await rig.ask("unmute", { token: expired, unmuteKey: key })).toEqual([200, { ok: false, code: "denied", message: "the token is unknown, expired, or from another pairing" }]);
    expect([...off.frames, ...rig.frames]).toEqual([]);
  });

  test("hedge slack-reply unmute --help explains the key", async () => {
    const rig = await agentRig();

    const [code, printed] = await rig.cli(["unmute", "--help"]);
    expect([code, String(printed).startsWith("Usage: hedge slack-reply unmute --token-file <file> [--key <key>]")]).toEqual([0, true]);
    expect(String(printed)).toContain("Run only when the owner explicitly asked to unmute and resume Slack replies; a request to post a reply is not permission to unmute.");
    expect(String(printed)).toContain("It needs a live reply token, which works for 25 hours after the mark.");
    expect(String(printed)).toContain("The key is 32 lowercase hexadecimal characters.");
  });
});

describe("a write with an older reply token of a Slack thread", () => {
  const threadKey = `${team}:${ownerId}:C1:100.1`;
  const newer = "9".repeat(64);
  const hint = "a newer reply token exists for this thread; use the token from the latest Slack follow-up prompt";
  const pairing = "pairing-one";
  const ownToken = { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000, statusKey, threadKey, seq: 4, pairing, issuedAt: start + 5_000 };
  const newerToken = { eventId: "Ev9", team, user: ownerId, expiresAt: start + 90_000, statusKey, threadKey, seq: 5, pairing, issuedAt: start - 9_000 };

  test.each([
    ["denied without a message", { ok: false, code: "denied" } as Written, `the router refused it: the mark is older than 25 hours, the hub was paired again, or visible replies are off for you (${hint})`],
    ["rate limited with the router's message", { ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" } as Written, `the router allows at most 50 posts per Slack mark (${hint})`],
  ])("names the newer token when the router answers %s, and never its value", async (_, answer, message) => {
    const rig = await agentRig({ verbosity: "live", answer, tokens: { [token]: ownToken, [newer]: newerToken } });

    const [, written] = await rig.ask("status", { token, text: "Looking" });
    expect(written).toEqual({ ...answer, message });
    expect(JSON.stringify([written, rig.logged])).not.toContain(newer);
    const [code, printed] = await rig.cli(["--token-file", tokenFile(token)], "hi");
    expect([code, String(printed).endsWith(`(${hint}).`)]).toEqual([1, true]);
    expect(JSON.stringify(printed)).not.toContain(newer);
  });

  test.each([
    ["muted by owner", { ok: false, code: "denied", message: "muted by owner" } as Written, { [newer]: newerToken }],
    ["a thread muted again after this unmute", { ok: false, code: "denied", message: mutedAgain } as Written, { [newer]: newerToken }],
    ["a newer token of an earlier pairing", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, pairing: "pairing-zero" } }],
    ["a newer token from before tokens named their pairing", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, pairing: undefined } }],
    ["a newer token from before tokens had a sequence", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, seq: undefined } }],
    ["a code other than denied or rate_limited", { ok: false, code: "unavailable" } as Written, { [newer]: newerToken }],
    ["an older token of the same thread only, though its clock time is later", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, seq: 3, issuedAt: start + 9_000 } }],
    ["a newer token of another thread", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, threadKey: `${threadKey}0` } }],
    ["a newer token that expired", { ok: false, code: "denied" } as Written, { [newer]: { ...newerToken, expiresAt: start } }],
  ])("adds no hint for %s", async (_, answer, others) => {
    const rig = await agentRig({ verbosity: "live", answer, tokens: { [token]: ownToken, ...others } });

    expect(await rig.ask("reply", { token, text: "hi" })).toEqual([200, answer]);
  });

  test("a token without a pairing never names a newer token", async () => {
    const { pairing: _, ...unbound } = ownToken;
    const rig = await agentRig({ answer: { ok: false, code: "denied" }, tokens: { [token]: unbound, [newer]: newerToken } });

    expect(await rig.ask("reply", { token, text: "hi" })).toEqual([200, { ok: false, code: "denied" }]);
  });

  test("the router's mute-again message is the one the hub knows, and the socket suppresses hints on it", async () => {
    expect(routerMutedAgain.message).toBe(mutedAgain);
    const rig = await agentRig({ answer: routerMutedAgain, tokens: { [token]: ownToken, [newer]: newerToken } });

    expect(await rig.ask("unmute", { token, unmuteKey: "5".repeat(32) })).toEqual([200, routerMutedAgain]);
  });

  test("an unauthenticated caller gets denied before any stored-token fragment check runs", async () => {
    const other = "9".repeat(64);
    const unknown = "1".repeat(64);
    const rig = await agentRig({ tokens: { [other]: ownToken } });

    expect(await rig.ask("unmute", { token: unknown, unmuteKey: other.slice(0, 32) })).toEqual([200, { ok: false, code: "denied", message: "the token is unknown, expired, or from another pairing" }]);
  });

  test("two unexpired tokens from the same retired pairing are refused before fragment checks and never hint each other", async () => {
    const home = temp.make("hedge-reply-retired-");
    const stateDir = join(home, "state");
    const statePath = join(stateDir, "slack-trigger.json");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: ownToken, [newer]: newerToken } }));
    const server = await serveReplies({
      home,
      stateDir,
      statePath,
      paired: { team, user: ownerId, fingerprint: "active-pairing" },
      stillPaired: async () => true,
      now: () => start,
      log: () => {},
      link: { write: async () => ({ ok: false, code: "denied" }), takesWrites: () => true, visibleReplies: () => true, threadMute: () => true },
    });
    try {
      const replyResponse = await fetch("http://localhost/reply", { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, text: "hi" }) });
      expect([replyResponse.status, await replyResponse.json()]).toEqual([200, { ok: false, code: "denied", message: "the hub was paired again since this token was made" }]);
      const unmuteResponse = await fetch("http://localhost/unmute", { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, unmuteKey: newer.slice(0, 32) }) });
      expect([unmuteResponse.status, await unmuteResponse.json()]).toEqual([200, { ok: false, code: "denied", message: "the hub was paired again since this token was made" }]);
    } finally {
      server.stop();
    }
  });

  test("the newest token itself gets no hint", async () => {
    const rig = await agentRig({ answer: { ok: false, code: "denied" }, tokens: { [token]: ownToken, [newer]: newerToken } });

    expect(await rig.ask("reply", { token: newer, text: "hi" })).toEqual([200, { ok: false, code: "denied" }]);
  });
});

describe("hedge slack-reply unmute from a node", () => {
  const key = "c".repeat(32);
  const settledNote = (made: string) => `hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass --key ${made} (do not drop --key).`;
  const suppliedNote = "hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass the same --key value you supplied (do not drop --key).";
  const refused = "ssh: connect to host hub-1 port 22: Connection refused\n";
  const madeKey = (line: string) => / slack-reply unmute --token-file - --key ([a-f0-9]{32})$/.exec(line)?.[1];

  test("makes the key before SSH, sends it with --key and the token on standard input only, and names that key when SSH exits 255 or fails without an answer", async () => {
    const node = nodeRig(undefined, [{ code: 255, stdout: "", stderr: refused }, { code: 1, stdout: "", stderr: "" }, { code: 143, stdout: "", stderr: "" }]);

    const outcomes = [await node.run(["unmute", "--token-file", tokenFile(token)]), await node.run(["unmute", "--token-file", tokenFile(token)]), await node.run(["unmute", "--token-file", tokenFile(token)])];
    const made = node.calls.map(({ line }) => madeKey(line));
    expect(made.every((one) => one !== undefined)).toBe(true);
    expect(node.calls.map(({ stdin }) => stdin)).toEqual(Array(3).fill(`${token}\n`));
    expect(outcomes).toEqual([
      [1, ["ssh: connect to host hub-1 port 22: Connection refused", "hedge slack-reply: ssh to the hub hub-1 exited 255. Either ssh could not reach the hub, or the command failed there with 255.", settledNote(made[0]!)]],
      [1, [settledNote(made[1]!)]],
      [143, [settledNote(made[2]!)]],
    ]);
    expect(JSON.stringify([outcomes, node.calls.map(({ line }) => line)])).not.toContain(token);
  });

  test("keeps a key the agent gave, and tells the caller to reuse it without echoing it on failure", async () => {
    const node = nodeRig(undefined, [{ code: 255, stdout: "", stderr: "" }]);

    const [code, printed] = await node.run(["unmute", "--key", key, "--token-file", tokenFile(token)]);
    expect(node.calls.map(({ line }) => line.endsWith(` slack-reply unmute --token-file - --key ${key}`))).toEqual([true]);
    expect([code, printed.at(-1)]).toEqual([1, suppliedNote]);
    expect(printed.join("\n")).not.toContain(key);
  });

  test("refuses a key that is part of the reply token before SSH, so no part of the token reaches an argument", async () => {
    const own = "abcdef0123456789".repeat(4);
    const node = nodeRig();

    expect(await node.run(["unmute", "--token-file", tokenFile(own), "--key", own.slice(16, 48)])).toEqual([2, ["Hedge did not unmute the Slack thread: the key is part of the reply token. Leave out --key, and Hedge makes a new key."]]);
    expect(await node.run(["unmute", "--token-file", tokenFile(own), "--key", "bad"])).toEqual([2, ["Hedge did not unmute the Slack thread: the key is not 32 lowercase hexadecimal characters."]]);
    expect(node.calls).toEqual([]);
  });

  test("takes the token from standard input with --token-file -, and sends it on", async () => {
    const hub = await agentRig();
    const node = nodeRig(hub);

    expect(await node.run(["unmute", "--token-file", "-", "--key", key], `${token}\n`)).toEqual([0, ["Unmuted Hedge replies in the Slack thread."]]);
    expect(node.calls.map(({ stdin }) => stdin)).toEqual([`${token}\n`]);
    expect(hub.sent()).toEqual([{ type: "write", id: "Ev1", action: "unmute", unmuteKey: createHash("sha256").update(key).digest("hex").slice(0, 32) }]);
  });

  test.each([
    ["an unrelated stderr line", { code: 255, stdout: "", stderr: "Banner: Hedge did not unmute the Slack thread: ignored.\n" }],
    ["a refusal line without its end", { code: 255, stdout: "Hedge did not unmute the Slack thread: visible replies are off for you.", stderr: "" }],
    ["a cut refusal line", { code: 255, stdout: "Hedge did not unmute the Slack thread:", stderr: "" }],
    ["the supplied-key retry line", { code: 1, stdout: "hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with the same --key value you supplied (do not drop --key).\n", stderr: "" }],
    ["a retry line with another key", { code: 1, stdout: `hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with --key ${"b".repeat(32)} (do not drop --key).\n`, stderr: "" }],
  ])("keeps the note of the generated key after %s", async (_, answer) => {
    const node = nodeRig(undefined, [answer]);

    const [, printed] = await node.run(["unmute", "--token-file", tokenFile(token)]);
    expect(printed.at(-1)).toBe(settledNote(madeKey(node.calls[0]!.line)!));
  });

  test.each([
    ["the hub unmuted", 0, "Unmuted Hedge replies in the Slack thread.\n"],
    ["the hub said Slack got nothing", 1, "Hedge did not unmute the Slack thread: visible replies are off for you.\n"],
    ["the hub already gave the supplied-key retry message", 1, "hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with the same --key value you supplied (do not drop --key).\n"],
    ["the hub refused the words", 2, "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]\n"],
  ])("adds no note when %s", async (_, code, stdout) => {
    const node = nodeRig(undefined, [{ code, stdout, stderr: "" }]);

    expect(await node.run(["unmute", "--token-file", tokenFile(token), "--key", key])).toEqual([code, [stdout.trimEnd()]]);
  });
});

describe("a write from a node", () => {
  test.each([
    ["a reply", [], "the reply text", "Posted the reply in the Slack thread.", { action: "post", text: "the reply text", link: { url: threadUrl, label: "Fix checkout" } }],
    ["a status", ["status"], "the status text", "Wrote the status message in the Slack thread.", { action: "status", statusKey, text: "the status text", link: { url: threadUrl, label: "Fix checkout" } }],
    ["an edit", ["edit", "1700000100.000200"], "the new text", "Edited the reply in the Slack thread.", { action: "edit", ts: "1700000100.000200", text: "the new text", link: { url: threadUrl, label: "Fix checkout" } }],
    ["a reaction", ["react", "rocket"], "", "Added the reaction to the marked Slack message.", { action: "agent-react", emoji: "rocket" }],
  ])("%s sends the token to the hub on standard input, in no argument on the node, the SSH hop or the hub", async (_, before, body, said, write) => {
    const hub = await agentRig({ verbosity: "live" });
    const node = nodeRig(hub);

    expect(await node.run([...before, "--token-file", tokenFile(token)], body)).toEqual([0, [said]]);
    expect(node.calls).toEqual([{ line: expect.stringMatching(new RegExp(` slack-reply ${[...before, "--token-file", "-"].join(" ")}$`)), stdin: `${token}\n${body}` }]);
    expect(node.calls[0]!.line).not.toContain(token);
    expect(node.forwarded).toEqual([true]);
    expect(hub.sent()).toEqual([{ type: "write", id: "Ev1", ...write }]);
  });
});

describe("editing a reply and posting it to the channel", () => {
  const ts = "1700000100.000200";
  const link = { url: threadUrl, label: "Fix checkout" };
  const edited = (written: Written = { ok: true, ts }) => (frame: Record<string, unknown>): Written => (frame.action === "edit" ? written : { ok: true });

  test("hedge slack-reply edit sends the edit with the thread link, and prints the ts, with the token before or after the ts", async () => {
    const rig = await agentRig({ answer: edited() });

    const first = await rig.cli(["edit", ts, "--token-file", tokenFile(token)], "Found it: the CVC field.\n");
    const second = await rig.cli(["edit", "--token-file", tokenFile(token), ts], "Fixed in the PR.");

    expect([first, second]).toEqual([[0, [`Edited the reply in the Slack thread (ts ${ts}).`]], [0, [`Edited the reply in the Slack thread (ts ${ts}).`]]]);
    expect(rig.sent()).toEqual([
      { type: "write", id: "Ev1", action: "edit", ts, text: "Found it: the CVC field.", link },
      { type: "write", id: "Ev1", action: "edit", ts, text: "Fixed in the PR.", link },
    ]);
    expect(rig.frames.map((frame) => parseHubFrame(frame))).toEqual(rig.frames.map((frame) => JSON.parse(frame)).map(({ type, requestId, id, ...write }) => ({ type, requestId, id, write })));
    expect(rig.logged).toEqual(Array(2).fill("slack-reply edit: edited, for T3 thread https://app.t3.codes/threads/env-1/thread-1"));
  });

  test("prints the ts of a reply, a channel reply and a status only when the router gives a well-formed one", async () => {
    const rig = await agentRig({ verbosity: "live", answer: (frame) => (frame.text === "plain" ? { ok: true } : frame.text === "odd" ? ({ ok: true, ts: "12.3" } as Written) : { ok: true, ts }) });

    expect([
      await rig.cli(["--token-file", tokenFile(token)], "with ts"),
      await rig.cli(["--token-file", tokenFile(token)], "plain"),
      await rig.cli(["--token-file", tokenFile(token)], "odd"),
      await rig.cli(["--broadcast", "--token-file", tokenFile(token)], "with ts"),
      await rig.cli(["--token-file", tokenFile(token), "--broadcast"], "plain"),
      await rig.cli(["status", "--token-file", tokenFile(token)], "with ts"),
      await rig.cli(["status", "--token-file", tokenFile(token)], "plain"),
    ]).toEqual([
      [0, [`Posted the reply in the Slack thread (ts ${ts}).`]],
      [0, ["Posted the reply in the Slack thread."]],
      [0, ["Posted the reply in the Slack thread."]],
      [0, [`Posted the reply in the Slack thread and channel (ts ${ts}).`]],
      [0, ["Posted the reply in the Slack thread and channel."]],
      [0, [`Wrote the status message in the Slack thread (ts ${ts}).`]],
      [0, ["Wrote the status message in the Slack thread."]],
    ]);
    expect(await rig.ask("reply", { token, text: "odd" })).toEqual([200, { ok: true }]);
    expect(rig.sent().filter((frame) => frame.action === "post").map(({ broadcast }) => broadcast)).toEqual([undefined, undefined, undefined, true, true, undefined]);
  });

  test("--broadcast sends broadcast: true on the reply, and never broadcast: false", async () => {
    const rig = await agentRig();

    expect(await rig.ask("reply", { token, text: "To the channel", broadcast: true })).toEqual([200, { ok: true }]);
    expect(await rig.ask("reply", { token, text: "Thread only" })).toEqual([200, { ok: true }]);
    expect(rig.sent()).toEqual([
      { type: "write", id: "Ev1", action: "post", text: "To the channel", link, broadcast: true },
      { type: "write", id: "Ev1", action: "post", text: "Thread only", link },
    ]);
  });

  test.each([
    ["a reply with broadcast false", "reply", { token, text: "hi", broadcast: false }, "broadcast must be true when it is given"],
    ["a reply with broadcast as text", "reply", { token, text: "hi", broadcast: "true" }, "broadcast must be true when it is given"],
    ["a reply with another key", "reply", { token, text: "hi", ts }, "the request must hold a token and a text and nothing else"],
    ["a channel reply with another key", "reply", { token, text: "hi", broadcast: true, link: "x" }, "the request must hold a token, a text, and optional broadcast, keepStatus or threadTs fields and nothing else"],
    ["an edit without a ts", "edit", { token, text: "hi" }, "the request must hold a token, a ts and a text and nothing else"],
    ["an edit with another key", "edit", { token, text: "hi", ts, broadcast: true }, "the request must hold a token, a ts and a text and nothing else"],
    ["an edit with a ts that is not a Slack timestamp", "edit", { token, text: "hi", ts: "1700000100.2" }, "the ts is not a Slack message timestamp, such as 1700000000.123456"],
    ["an edit with a ts that is a number", "edit", { token, text: "hi", ts: 1700000100.0002 }, "the ts is not a Slack message timestamp, such as 1700000000.123456"],
    ["an edit that holds its own token", "edit", { token, text: `token ${token}`, ts }, "it holds a reply token"],
    ["an edit that holds a secret", "edit", { token, text: `use ${slackShaped}`, ts }, "it looks like it holds a Slack token"],
  ])("refuses %s with 400 and sends nothing", async (_, route, body, message) => {
    const rig = await agentRig();

    expect(await rig.ask(route, body)).toEqual([400, { ok: false, code: "invalid", message }]);
    expect(rig.frames).toEqual([]);
  });

  test("an edit is not held back by slack.verbosity quiet, but is by visible replies off", async () => {
    const quiet = await agentRig({ verbosity: "quiet", answer: edited() });
    const off = await agentRig({ visible: false });

    expect(await quiet.ask("edit", { token, text: "hi", ts })).toEqual([200, { ok: true, ts }]);
    expect(await off.ask("edit", { token, text: "hi", ts })).toEqual([200, { ok: false, code: "denied", message: "visible replies are off for you" }]);
    expect(off.frames).toEqual([]);
  });

  test("a router that does not name replyEdit or broadcast gets no edit and no channel reply", async () => {
    const rig = await agentRig({ edits: false, broadcasts: false });

    expect(await rig.ask("edit", { token, text: "hi", ts })).toEqual([200, { ok: false, code: "denied", message: "the router does not support editing replies yet" }]);
    expect(await rig.ask("reply", { token, text: "hi", broadcast: true })).toEqual([200, { ok: false, code: "denied", message: "the router does not support channel posts yet" }]);
    expect(await rig.cli(["edit", ts, "--token-file", tokenFile(token)], "hi")).toEqual([1, ["Hedge did not edit the reply in the Slack thread: the router does not support editing replies yet."]]);
    expect(await rig.cli(["--token-file", tokenFile(token), "--broadcast"], "hi")).toEqual([1, ["Hedge did not post the reply: the router does not support channel posts yet."]]);
    expect(rig.frames).toEqual([]);
  });

  test.each([
    ["muted by owner", routerMutedByOwner],
    ["not Hedge's post", notHedgePost],
    ["a channel-shared reply after channel posts were stopped", broadcastEditDenied],
    ["a message gone from Slack", messageGone],
    ["a status that is no longer live", statusNotLive],
    ["the router's edit limit", routerLimits.edits],
    ["Slack's edit limit", slackHeldEdits],
  ])("hedge slack-reply edit says Slack changed nothing on %s", async (_, answer) => {
    const rig = await agentRig({ answer });

    expect(await rig.cli(["edit", ts, "--token-file", tokenFile(token)], "hi")).toEqual([1, [`Hedge did not edit the reply in the Slack thread: ${answer.ok ? "" : answer.message}.`]]);
  });

  test("hedge slack-reply edit warns to read the thread when the outcome is unknown", async () => {
    const rig = await agentRig({ answer: { ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" } });

    const [code, printed] = await rig.cli(["edit", ts, "--token-file", tokenFile(token)], "hi");
    expect([code, printed]).toEqual([1, ["hedge slack-reply edit: outcome unknown. Slack may show the edit already, so read the Slack thread before you edit again."]]);
    expect(String(printed)).not.toContain("did not edit");
  });

  test.each([
    [["edit", "--token-file", tokenFile(token)]],
    [["edit", ts, ts, "--token-file", tokenFile(token)]],
    [["edit", ts, "--token-file", tokenFile(token), "--token-file", tokenFile(token)]],
    [["edit", ts, "--token-file"]],
    [["edit", "--token-file", tokenFile(token), "--broadcast"]],
    [["edit", ts, "x", "--token-file"]],
    [["edit", "--force", "--token-file", tokenFile(token)]],
    [["edit", ts, "--token-file", tokenFile(token), "words"]],
  ])("hedge slack-reply %j prints the edit usage and sends nothing", async (args) => {
    const rig = await agentRig();

    expect(await rig.cli(args, "hi")).toEqual([2, ["Usage: hedge slack-reply edit <message_ts> --token-file <file>"]]);
    expect(rig.frames).toEqual([]);
  });

  test.each([["1700000100"], ["1700000100.12"], ["latest"], ["99999999999999.000001"]])("hedge slack-reply edit refuses the message_ts %j", async (bad) => {
    const rig = await agentRig();
    const refusal = "Hedge did not edit the reply in the Slack thread: the message_ts is not a Slack message timestamp, such as 1700000000.123456. Use the ts that hedge slack-reply printed.";

    expect(await rig.cli(["edit", bad, "--token-file", tokenFile(token)], "hi")).toEqual([2, [refusal]]);
    expect(rig.frames).toEqual([]);
  });

  test("hedge slack-reply edit refuses its own token or a secret on standard input before the hub", async () => {
    const rig = await agentRig();

    expect(await rig.cli(["edit", ts, "--token-file", tokenFile(token)], `see ${token}`)).toEqual([1, ["Hedge did not edit the reply in the Slack thread: it holds the reply token."]]);
    expect(await rig.cli(["edit", ts, "--token-file", tokenFile(token)], `use ${slackShaped}`)).toEqual([1, ["Hedge did not edit the reply in the Slack thread: it looks like it holds a Slack token."]]);
    expect(rig.frames).toEqual([]);
  });

  test.each([
    [["--broadcast", "--broadcast", "--token-file", tokenFile(token)]],
    [["--token-file", tokenFile(token), "--broadcast", "--broadcast"]],
    [["--token-file", "--broadcast", tokenFile(token)]],
    [["--broadcast", "--token-file", tokenFile(token), "words"]],
    [["--broadcast"]],
    [["--token-file", tokenFile(token), "--channel"]],
    [["--broadcast", "--thread-ts", ts, "--token-file", tokenFile(token)]],
    [["--thread-ts", ts, "--thread-ts", ts, "--token-file", tokenFile(token)]],
    [["--thread-ts", "--token-file", tokenFile(token)]],
    [["--token-file", tokenFile(token), "--thread-ts"]],
  ])("hedge slack-reply %j prints the reply usage and sends nothing", async (args) => {
    const rig = await agentRig();

    expect(await rig.cli(args, "hi")).toEqual([2, ["Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input"]]);
    expect(rig.frames).toEqual([]);
  });

  test("a node sends an edit and a channel reply in either order with the token on standard input", async () => {
    const hub = await agentRig({ answer: edited() });
    const node = nodeRig(hub);

    const outcomes = [
      await node.run(["edit", ts, "--token-file", tokenFile(token)], "text"),
      await node.run(["edit", "--token-file", tokenFile(token), ts], "text"),
      await node.run(["--broadcast", "--token-file", tokenFile(token)], "text"),
      await node.run(["--token-file", tokenFile(token), "--broadcast"], "text"),
    ];
    const allowToken = "c".repeat(64);
    const allowHub = await agentRig({ allowTargets: true, channelThreads: true, pairing: "fp-1", tokens: { [allowToken]: { eventId: "allow:V0000000002", team, user: ownerId, expiresAt: start + 60_000, threadKey: "allow:key", pairing: "fp-1" } } });
    const allowNode = nodeRig(allowHub);
    const threadedOutcomes = [
      await allowNode.run(["--thread-ts", ts, "--token-file", tokenFile(allowToken)], "text"),
      await allowNode.run(["--token-file", tokenFile(allowToken), "--thread-ts", ts], "text"),
    ];
    expect([...outcomes, ...threadedOutcomes].map(([code]) => code)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(allowHub.sent()).toEqual([
      { type: "write", id: "allow:V0000000002", action: "post", text: "text", threadTs: ts },
      { type: "write", id: "allow:V0000000002", action: "post", text: "text", threadTs: ts },
    ]);
    expect([...node.calls, ...allowNode.calls].map(({ line, stdin }) => [line.slice(line.indexOf(" slack-reply ")), stdin])).toEqual([
      [` slack-reply edit ${ts} --token-file -`, `${token}\ntext`],
      [` slack-reply edit ${ts} --token-file -`, `${token}\ntext`],
      [" slack-reply --token-file - --broadcast", `${token}\ntext`],
      [" slack-reply --token-file - --broadcast", `${token}\ntext`],
      [` slack-reply --token-file - --thread-ts ${ts}`, `${allowToken}\ntext`],
      [` slack-reply --token-file - --thread-ts ${ts}`, `${allowToken}\ntext`],
    ]);
  });

  test("hedge slack-reply refuses a malformed --thread-ts before contacting the hub", async () => {
    const rig = await agentRig();
    expect(await rig.cli(["--thread-ts", "not-a-ts", "--token-file", tokenFile(token)], "hi")).toEqual([2, ["Hedge did not post the reply: the thread_ts is not a Slack message timestamp, such as 1700000000.123456."]]);
    expect(rig.frames).toEqual([]);
  });

  test("hedge slack-reply edit --help and --help name the edit, the channel reply and the router's limits", async () => {
    const rig = await agentRig();

    const [editCode, editHelp] = await rig.cli(["edit", "--help"]);
    const [code, help] = await rig.cli(["--help"]);
    expect([editCode, String(editHelp).startsWith("Usage: hedge slack-reply edit <message_ts> --token-file <file>"), code]).toEqual([0, true, 0]);
    expect(String(editHelp)).toContain("in the last 32 days (with a live 25-hour token). Hedge sets the T3 thread link under it to this thread, and keeps the Mute button of a status message.");
    expect(String(editHelp)).toContain("The router takes 120 reply edits per mark and 120 edits per status message.");
    expect(String(help)).toContain("--broadcast also shows the reply in the channel. Use it only when the owner chose Allow channel posts in Slack");
    expect(String(help)).toContain("--thread-ts <thread_ts> replies in that thread (new or old)");
    expect(String(help)).toContain("The router takes 50 replies and 120 reply edits per mark.");
  });

  test("the hub knows the router's refusals that a newer token cannot fix, and adds no newer-token hint to them", async () => {
    const threadKey = `${team}:${ownerId}:C1:100.1`;
    const own = { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000, threadKey, seq: 4, pairing: "pairing-one" };
    const newer = { ...own, eventId: "Ev9", seq: 5 };
    const fixed: Written[] = [
      routerMutedByOwner,
      routerMutedAgain,
      channelPostsDenied,
      broadcastEditDenied,
      notHedgePost,
      messageGone,
      statusNotLive,
      { ok: false, code: "denied", message: "the status message is gone from Slack, so the router does not post it again" },
      { ok: false, code: "rate_limited", message: "the status took its 120 edits" },
      { ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" },
      routerLimits.perPersonPerMinute,
      routerLimits.perSocket,
      routerLimits.app,
      slackHeldEdits,
      slackHeldStatusEdits,
      slackRateLimited("7"),
      slackRateLimited(undefined),
      statusEditsPerMinute(30),
      statusEditsPerPersonPerMinute(12),
    ];
    const hinted = [routerLimits.posts, routerLimits.edits, routerLimits.mentions, { ok: false, code: "denied" } as Written];

    expect(fixed.map((refusal) => !refusal.ok && tokenFree(refusal.message))).toEqual(fixed.map(() => true));
    expect(hinted.map((refusal) => !refusal.ok && tokenFree(refusal.message))).toEqual(hinted.map(() => false));
    for (const answer of fixed) {
      const rig = await agentRig({ answer, tokens: { [token]: own, ["9".repeat(64)]: newer } });
      expect(await rig.ask("edit", { token, text: "hi", ts })).toEqual([200, answer]);
    }
    const limited = await agentRig({ answer: routerLimits.edits, tokens: { [token]: own, ["9".repeat(64)]: newer } });
    expect(await limited.ask("edit", { token, text: "hi", ts })).toEqual([200, { ...routerLimits.edits, message: `${routerLimits.edits.message} (a newer reply token exists for this thread; use the token from the latest Slack follow-up prompt)` }]);
    const mentioned = await agentRig({ answer: routerLimits.mentions, tokens: { [token]: own, ["9".repeat(64)]: newer } });
    expect(await mentioned.ask("reply", { token, text: "hi <@U0000000002>" })).toEqual([200, { ...routerLimits.mentions, message: `${routerLimits.mentions.message} (a newer reply token exists for this thread; use the token from the latest Slack follow-up prompt)` }]);
  });

  test("the reply socket itself refuses an edit or a channel reply when its link does not name replyEdit or broadcast", async () => {
    const home = temp.make("hedge-edit-link-");
    const stateDir = join(home, "state");
    const statePath = join(stateDir, "slack-trigger.json");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000 } } }));
    const writes: unknown[] = [];
    const server = await serveReplies({ home, stateDir, statePath, paired: { team, user: ownerId }, stillPaired: async () => true, now: () => start, log: () => {}, link: { write: async (_, action) => (writes.push(action), { ok: true }), takesWrites: () => true, visibleReplies: () => true, replyEdit: () => false } });
    stops.push(() => server.stop());
    const ask = (route: string, body: Record<string, unknown>) => fetch(`http://localhost/${route}`, { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (response) => [response.status, await response.json()]);

    expect(await ask("edit", { token, text: "hi", ts })).toEqual([200, { ok: false, code: "denied", message: "the router does not support editing replies yet" }]);
    expect(await ask("reply", { token, text: "hi", broadcast: true })).toEqual([200, { ok: false, code: "denied", message: "the router does not support channel posts yet" }]);
    expect(writes).toEqual([]);
  });

  test("an unknown token, and a token of a retired pairing, are refused before the edit text is checked for other stored tokens", async () => {
    const other = "9".repeat(64);
    const rig = await agentRig({ tokens: { [other]: { eventId: "Ev9", team, user: ownerId, expiresAt: start + 60_000 } } });

    expect(await rig.ask("edit", { token: "1".repeat(64), text: `see ${other}`, ts })).toEqual([200, { ok: false, code: "denied", message: "the token is unknown, expired, or from another pairing" }]);
    expect(await rig.ask("edit", { token, text: `see ${other}`, ts })).toEqual([400, { ok: false, code: "invalid", message: "it holds a reply token" }]);

    const home = temp.make("hedge-edit-retired-");
    const stateDir = join(home, "state");
    const statePath = join(stateDir, "slack-trigger.json");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const entry = { eventId: "Ev1", team, user: ownerId, expiresAt: start + 60_000, pairing: "retired-pairing" };
    const legacy = { eventId: "Ev2", team, user: ownerId, expiresAt: start + 60_000 };
    const legacyToken = "7".repeat(64);
    writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: entry, [legacyToken]: legacy, [other]: entry } }));
    const writes: unknown[] = [];
    const server = await serveReplies({ home, stateDir, statePath, paired: { team, user: ownerId, fingerprint: "active-pairing" }, stillPaired: async () => true, now: () => start, log: () => {}, link: { write: async (_, action) => (writes.push(action), { ok: true }), takesWrites: () => true, visibleReplies: () => true, replyEdit: () => true, broadcast: () => true } });
    stops.push(() => server.stop());
    const ask = (route: string, body: Record<string, unknown>) => fetch(`http://localhost/${route}`, { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (response) => [response.status, await response.json()]);
    const retired = [200, { ok: false, code: "denied", message: "the hub was paired again since this token was made" }];

    expect([
      await ask("edit", { token, text: `see ${other}`, ts }),
      await ask("reply", { token, text: `see ${other}`, broadcast: true }),
      await ask("edit", { token: legacyToken, text: `see ${other}`, ts }),
      await ask("reply", { token: legacyToken, text: `see ${other}`, broadcast: true }),
    ]).toEqual([retired, retired, retired, retired]);
    expect(writes).toEqual([]);
  });

  test("edit refuses C1 control characters in both the CLI and reply socket", async () => {
    const rig = await agentRig();
    expect(await rig.cli(["edit", ts, "--token-file", tokenFile(token)], "bad\u0085text")).toEqual([1, ["Hedge did not edit the reply in the Slack thread: it holds control characters."]]);
    expect(await rig.ask("edit", { token, text: "bad\u0085text", ts })).toEqual([400, { ok: false, code: "invalid", message: "it holds control characters" }]);
    expect(rig.frames).toEqual([]);
  });
});

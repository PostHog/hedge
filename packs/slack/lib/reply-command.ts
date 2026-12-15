import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { agentReactions, type AgentReaction } from "../../../slack-router/wire.ts";
import { boundedText, holdsToken, isReplyToken, isUnmuteKey, newUnmuteKey, replyBodyLimit, replyProblem, replySocketPath, replyTokenFolder, replyWaitMs, statusProblem, unknownOutcome, unmuteKeyShape, writeCauses, type SecretScan } from "./reply.ts";
import { refuseLinks } from "./reply-socket.ts";
import { isSlackTs } from "./router-source.ts";
import type { HubArgs, HubIo, HubRefusal } from "../../../src/sdk/index.ts";

export type ReplyCommandDeps = {
  home: string;
  stateDir: string;
  stdin: ReadableStream<Uint8Array>;
  print: (line: string) => void;
  fetch?: (url: string, init: RequestInit & { unix: string }) => Promise<Response>;
  deadline?: () => AbortSignal;
  scan?: SecretScan;
};

export const replyUsage = "Usage: hedge slack-reply --token-file <file> [--broadcast | --thread-ts <thread_ts>] [--keep-status], with the reply on standard input";
export const editUsage = "Usage: hedge slack-reply edit <message_ts> --token-file <file>";
const formatting = `Write pull requests, issues, and other links as plain Markdown links, such as [#1234](https://github.com/org/repo/pull/1234), never as a bare #1234 or in backticks.
To notify a person, write <@U...> with their Slack member ID, from slack_read_thread (From: Name (U...)) or slack_search_users. A plain name or @Name notifies no one. Never add a |Name label, and name at most 5 people in one post.`;
const help = `${replyUsage}

Posts the reply in the Slack thread that started this T3 thread, visible to everyone in the channel, sent by Hedge for you.
The prompt of the thread names the token, the file to save it in, and how long it works. The token never goes in an argument. --token-file - reads it from the first line of standard input. Hedge refuses a reply that looks like it holds a secret or a reply token.
${formatting}
A line that starts with "Posted the reply in the Slack thread" confirms the post, and a line that starts with "Hedge did not post the reply" means Slack got nothing. After any other answer, Slack may show the reply, so read the Slack thread before you post again.
Keep the ts: to fix a reply or update a progress reply later, edit it with hedge slack-reply edit <ts> instead of posting a new one (Slack notifies no one on an edit, so post a new reply for a final answer or a question someone must see). An older router prints no ts.
--broadcast also shows the reply in the channel. Use it only when the owner chose Allow channel posts in Slack and explicitly asked for a copy in the channel.
--keep-status leaves this mark's live status message open when posting an interim reply while work continues. Without it, a confirmed reply deletes that live status message.
--thread-ts <thread_ts> replies in that thread (new or old) instead of posting at the top level when using a channel-and-threads grant token from Allow Hedge to post here. Cannot be combined with --broadcast.
A token from Allow Hedge to post here is for an additional destination, another Slack thread or a channel (and its threads), and does not replace your other tokens. It takes only a reply without --broadcast and an edit of your own posts there. Post with it only when the owner asks or approves.
The router takes 50 replies and 120 reply edits per mark. The slack-reply skill has every command and its limits. hedge slack-reply react, status, edit and unmute take --help too.`;
const replyWords: Words = { failed: "Hedge did not post the reply", done: "Posted the reply in the Slack thread.", unknown: `hedge slack-reply: ${unknownOutcome}.`, takes: "replies" };
const broadcastWords: Words = { ...replyWords, done: "Posted the reply in the Slack thread and channel." };
const editWords: Words = { failed: "Hedge did not edit the reply in the Slack thread", done: "Edited the reply in the Slack thread.", unknown: "hedge slack-reply edit: outcome unknown. Slack may show the edit already, so read the Slack thread before you edit again.", takes: "edits" };
const reactWords: Words = { failed: "Hedge did not add the reaction", done: "Added the reaction to the marked Slack message.", unknown: "hedge slack-reply react: outcome unknown. Slack may show the reaction already, so look at the marked message before you add it again.", takes: "reactions" };
const statusWords: Words = { failed: "Hedge did not write the status", done: "Wrote the status message in the Slack thread.", unknown: "hedge slack-reply status: outcome unknown. Slack may already show this status or its update, so read the Slack thread first, and never send the same status again blindly.", takes: "status messages" };

export const reactUsage = "Usage: hedge slack-reply react <emoji> --token-file <file>";
export const statusUsage = "Usage: hedge slack-reply status --token-file <file>, with the status on standard input";
export const unmuteUsage = "Usage: hedge slack-reply unmute --token-file <file> [--key <key>]";
const reactHelp = `${reactUsage}

Adds the shared app's reaction to the Slack message that started this T3 thread, to show your progress. It works while slack.verbosity is updates or live and visible replies are on.
The emoji is one of ${agentReactions.join(", ")}. Hedge cannot remove a reaction, so add each one only once it is true.`;
const statusHelp = `${statusUsage}

Keeps one status message in the Slack thread that started this T3 thread up to date: the first status posts it, and each later one edits it. It works while slack.verbosity is live and visible replies are on.
The status goes on standard input only, never in an argument. Hedge refuses a status that looks like it holds a secret or a reply token, or holds control characters. The router takes one edit every 5 seconds and 120 edits per status message.
The answer names the ts of the status message when the router gives it.
${formatting}`;
const editHelp = `${editUsage}

Edits a reply or a live status message that Hedge posted for you in the Slack thread that started this T3 thread, in the last 32 days (with a live 25-hour token). Hedge sets the T3 thread link under it to this thread, and keeps the Mute button of a status message.
<message_ts> is the ts that hedge slack-reply printed for that reply, such as 1700000000.123456. The new text goes on standard input only, never in an argument. Hedge refuses text that looks like it holds a secret or a reply token.
It works while visible replies are on. To edit a reply that also shows in the channel, channel posts must still be allowed for the thread. The router takes 120 reply edits per mark and 120 edits per status message.
A line that starts with "Edited the reply in the Slack thread" confirms the edit, and a line that starts with "Hedge did not edit the reply" means Slack changed nothing. After any other answer, read the Slack thread before you edit again.
${formatting}`;
const unmuteHelp = `${unmuteUsage}

Turns Hedge's posts in the Slack thread that started this T3 thread back on, after its owner chose Mute there.
Run only when the owner explicitly asked to unmute and resume Slack replies; a request to post a reply is not permission to unmute.
It needs a live reply token, which works for 25 hours after the mark. After that, the owner mentions Hedge in the Slack thread again for a new token.
Hedge makes a new unmute key when you leave out --key. When the outcome is unknown, the command prints the key: run it again with that --key, never without it, so the router does the unmute once.
The key is ${unmuteKeyShape}. It is not the reply token, nor any part of it.`;

type Words = { failed: string; done: string; unknown: string; takes: string };

const said = writeCauses;
const unmuteUnknownSupplied = "hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with the same --key value you supplied (do not drop --key).";
const unmuteWords = (generated?: string): Words => ({
  failed: "Hedge did not unmute the Slack thread",
  done: "Unmuted Hedge replies in the Slack thread.",
  unknown: generated ? `hedge slack-reply unmute: outcome unknown. The router may have unmuted the thread already. Retry with --key ${generated} (do not drop --key).` : unmuteUnknownSupplied,
  takes: "unmutes",
});

const notServing = (words: Words) => `${words.failed}: the Slack trigger on the hub takes no ${words.takes} right now. Check that the Slack trigger runs on the hub and the hub is paired with the shared Slack app.`;

function outcomeOf(status: number, answer: unknown, words: Words): string | undefined {
  if (typeof answer !== "object" || answer === null) return status >= 400 && status < 500 ? `${words.failed}: the hub refused the request.` : words.unknown;
  const { ok, code, message, unknown } = answer as Record<string, unknown>;
  if (status === 200 && ok === true && unknown !== true) return undefined;
  if (unknown === true || status >= 500 || typeof code !== "string" || !Object.hasOwn(said, code)) return words.unknown;
  return `${words.failed}: ${typeof message === "string" && message ? message : said[code]}.`;
}

const doneWith = (done: string, answer: unknown) => {
  const ts = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>).ts : undefined;
  return isSlackTs(ts) ? `${done.slice(0, -1)} (ts ${ts}).` : done;
};

async function sendToHub(route: string, body: Record<string, string | true>, words: Words, deps: ReplyCommandDeps): Promise<number> {
  const path = replySocketPath(deps.stateDir);
  try {
    refuseLinks(deps.home, path);
  } catch (error) {
    return deps.print(`${words.failed}: ${(error as Error).message}.`), 1;
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSocket()) return deps.print(notServing(words)), 1;
  const send = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await send(`http://localhost${route}`, { unix: path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: (deps.deadline ?? (() => AbortSignal.timeout(replyWaitMs)))() });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return deps.print(code === "ECONNREFUSED" || code === "ENOENT" ? notServing(words) : words.unknown), 1;
  }
  let answer: unknown;
  try {
    answer = await response.json();
  } catch {
    answer = undefined;
  }
  const outcome = outcomeOf(response.status, answer, words);
  if (outcome) return deps.print(outcome), 1;
  deps.print(doneWith(words.done, answer));
  return 0;
}

const isAgentReaction = (value: string): value is AgentReaction => agentReactions.some((reaction) => reaction === value);
const wantsHelp = (args: string[]) => args.length === 1 && (args[0] === "--help" || args[0] === "-h");
const tokenFlag = "--token-file";
const threadTsFlag = "--thread-ts";
const isTokenFile = (value: string | undefined): value is string => !!value && (value === "-" || !value.startsWith("-"));
const tokenLineLimit = 80;
const badThreadTs = `${replyWords.failed}: the thread_ts is not a Slack message timestamp, such as 1700000000.123456.`;
const badToken = (words: Words) => `${words.failed}: the token file does not hold the 64-character token from the prompt of your thread.`;
const unreadableToken = (words: Words) => `${words.failed}: Hedge could not read the token file. Save the token from the prompt of your thread to the file the prompt names, with your file tool, and pass that file with --token-file.`;
const notUtf8 = (words: Words) => `${words.failed}: standard input is not UTF-8 text.`;
const tooLong = (words: Words) => `${words.failed}: standard input holds more than ${replyBodyLimit / 1024} KiB.`;

type Action = { kind: "reply"; broadcast: boolean; keepStatus: boolean; threadTs?: string } | { kind: "edit"; ts: string } | { kind: "react"; emoji: AgentReaction } | { kind: "status" } | { kind: "unmute"; key?: string };
type Parsed = { action: Action; tokenFile: string };
type Refusal = HubRefusal;
type Ready = { action: Action; token: string; text: string; body: string };

const takesText = (action: Action) => action.kind !== "react" && action.kind !== "unmute";

function wordsOf(action: Action, generated?: string): Words {
  if (action.kind === "reply") return action.broadcast ? broadcastWords : replyWords;
  if (action.kind === "edit") return editWords;
  if (action.kind === "react") return reactWords;
  if (action.kind === "status") return statusWords;
  return unmuteWords(generated);
}

function argvTokenProblem(args: string[], words: Words, usage: string): string | undefined {
  if (args.includes("--token")) return `${words.failed}: the token never goes in an argument, where the process list shows it. Save it to a file with your file tool, and pass that file with --token-file. ${usage}`;
}

function replyArgsOf(args: string[]): Parsed | string {
  const inArgv = argvTokenProblem(args, replyWords, replyUsage);
  if (inArgv) return inArgv;
  let tokenFile: string | undefined;
  let broadcast = false;
  let keepStatus = false;
  let threadTs: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--broadcast") {
      if (broadcast) return replyUsage;
      broadcast = true;
    } else if (arg === "--keep-status") {
      if (keepStatus) return replyUsage;
      keepStatus = true;
    } else if (arg === tokenFlag) {
      const value = args[at + 1];
      if (tokenFile !== undefined || value === "--broadcast" || value === "--keep-status" || !isTokenFile(value)) return replyUsage;
      tokenFile = value;
      at += 1;
    } else if (arg === threadTsFlag) {
      const value = args[at + 1];
      if (threadTs !== undefined || !value || value.startsWith("-")) return replyUsage;
      threadTs = value;
      at += 1;
    } else {
      return replyUsage;
    }
  }
  if (tokenFile === undefined || (broadcast && threadTs !== undefined)) return replyUsage;
  if (threadTs !== undefined && !isSlackTs(threadTs)) return badThreadTs;
  return { action: { kind: "reply", broadcast, keepStatus, ...(threadTs ? { threadTs } : {}) }, tokenFile };
}

function editArgsOf(args: string[]): Parsed | string {
  const inArgv = argvTokenProblem(args, editWords, editUsage);
  if (inArgv) return inArgv;
  if (args.length !== 3) return editUsage;
  const at = args.indexOf(tokenFlag);
  if (at === -1 || at === 2 || args.lastIndexOf(tokenFlag) !== at) return editUsage;
  const tokenFile = args[at + 1]!;
  const ts = args.find((_, index) => index !== at && index !== at + 1)!;
  if (ts.startsWith("-") || !isTokenFile(tokenFile)) return editUsage;
  if (!isSlackTs(ts)) return `${editWords.failed}: the message_ts is not a Slack message timestamp, such as 1700000000.123456. Use the ts that hedge slack-reply printed.`;
  return { action: { kind: "edit", ts }, tokenFile };
}

function reactArgsOf(args: string[]): Parsed | string {
  const inArgv = argvTokenProblem(args, reactWords, reactUsage);
  if (inArgv) return inArgv;
  if (args.length !== 3 || args[1] !== tokenFlag || !isTokenFile(args[2])) return reactUsage;
  const emoji = args[0]!;
  if (!isAgentReaction(emoji)) return `${reactWords.failed}: the emoji must be one of ${agentReactions.join(", ")}.`;
  return { action: { kind: "react", emoji }, tokenFile: args[2] };
}

function statusArgsOf(args: string[]): Parsed | string {
  const inArgv = argvTokenProblem(args, statusWords, statusUsage);
  if (inArgv) return inArgv;
  if (args.length !== 2 || args[0] !== tokenFlag || !isTokenFile(args[1])) return `${statusWords.failed}: the status goes on standard input, never in an argument. ${statusUsage}`;
  return { action: { kind: "status" }, tokenFile: args[1] };
}

function unmuteArgsOf(args: string[]): Parsed | string {
  const inArgv = argvTokenProblem(args, unmuteWords(""), unmuteUsage);
  if (inArgv) return inArgv;
  if (args.length !== 2 && args.length !== 4) return unmuteUsage;
  const flags = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const [flag, value] = [args[at]!, args[at + 1]!];
    if ((flag !== tokenFlag && flag !== "--key") || flags.has(flag)) return unmuteUsage;
    flags.set(flag, value);
  }
  const tokenFile = flags.get(tokenFlag);
  const key = flags.get("--key");
  if (!isTokenFile(tokenFile)) return unmuteUsage;
  if (key !== undefined && !isUnmuteKey(key)) return `${unmuteWords("").failed}: the key is not ${unmuteKeyShape}.`;
  return { action: key === undefined ? { kind: "unmute" } : { kind: "unmute", key }, tokenFile };
}

function parsedOf(args: string[]): Parsed | { help: string } | { usage: string } {
  const [first, ...rest] = args;
  const sub = first === "react" ? [reactHelp, reactArgsOf] as const : first === "status" ? [statusHelp, statusArgsOf] as const : first === "unmute" ? [unmuteHelp, unmuteArgsOf] as const : first === "edit" ? [editHelp, editArgsOf] as const : undefined;
  const [shown, parse, words] = sub ? [sub[0], sub[1], rest] : [help, replyArgsOf, args];
  if (wantsHelp(words)) return { help: shown };
  const parsed = parse(words);
  return typeof parsed === "string" ? { usage: parsed } : parsed;
}

const homePath = (path: string, home: string) => (path.startsWith("~/") ? join(home, path.slice(2)) : path);

export function tokenFromFile(path: string): string | undefined {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = fstatSync(file);
    if (!info.isFile()) return undefined;
    const bytes = Buffer.alloc(tokenLineLimit + 1);
    const size = readSync(file, bytes, 0, bytes.length, 0);
    if (size > tokenLineLimit) return undefined;
    const token = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)).trim();
    if (isReplyToken(token) && info.mode & 0o077) fchmodSync(file, 0o600);
    return token;
  } catch {
    return undefined;
  } finally {
    closeSync(file);
  }
}

async function readStdin(stdin: ReadableStream<Uint8Array>, limit: number, words: Words): Promise<string | Refusal> {
  try {
    const text = await boundedText(stdin, limit);
    return text === undefined ? { refused: tooLong(words), exit: 1 } : text;
  } catch {
    return { refused: notUtf8(words), exit: 1 };
  }
}

const withoutLastNewline = (text: string) => text.replace(/\r?\n$/, "");

async function tokenAndBody(parsed: Parsed, words: Words, home: string, stdin: ReadableStream<Uint8Array>): Promise<{ token: string; body: string } | Refusal> {
  const wantsText = takesText(parsed.action);
  if (parsed.tokenFile === "-") {
    const all = await readStdin(stdin, tokenLineLimit + 1 + (wantsText ? replyBodyLimit : 0), words);
    if (typeof all !== "string") return all;
    const end = all.indexOf("\n");
    const line = end === -1 ? all : all.slice(0, end);
    const token = line.trim();
    if (Buffer.byteLength(line) > tokenLineLimit || !isReplyToken(token)) return { refused: badToken(words), exit: 2 };
    const body = end === -1 ? "" : all.slice(end + 1);
    if (Buffer.byteLength(body) > replyBodyLimit) return { refused: tooLong(words), exit: 1 };
    return { token, body };
  }
  const token = tokenFromFile(homePath(parsed.tokenFile, home));
  if (token === undefined) return { refused: unreadableToken(words), exit: 1 };
  if (!isReplyToken(token)) return { refused: badToken(words), exit: 2 };
  if (!wantsText) return { token, body: "" };
  const body = await readStdin(stdin, replyBodyLimit, words);
  return typeof body === "string" ? { token, body } : body;
}

function contentProblem({ action, token, text }: Ready, scan: SecretScan | undefined): string | undefined {
  if (action.kind === "unmute") return action.key !== undefined && token.includes(action.key) ? `${unmuteWords("").failed}: the key is part of the reply token. Leave out --key, and Hedge makes a new key.` : undefined;
  if (action.kind === "react") return undefined;
  const words = wordsOf(action);
  const problem = holdsToken(text, [token]) ? "it holds the reply token" : action.kind === "reply" ? replyProblem(text, scan) : statusProblem(text, scan);
  return problem && `${words.failed}: ${problem}.`;
}

async function readied(args: string[], home: string, stdin: ReadableStream<Uint8Array>, scan?: SecretScan): Promise<Ready | Refusal | { help: string }> {
  const parsed = parsedOf(args);
  if ("help" in parsed) return parsed;
  if ("usage" in parsed) return { refused: parsed.usage, exit: 2 };
  const loaded = await tokenAndBody(parsed, wordsOf(parsed.action), home, stdin);
  if ("refused" in loaded) return loaded;
  const ready = { action: parsed.action, ...loaded, text: withoutLastNewline(loaded.body) };
  const problem = contentProblem(ready, scan);
  if (!problem) return ready;
  return { refused: problem, exit: ready.action.kind === "unmute" ? 2 : 1 };
}

const completeRefusalLine = /^Hedge did not unmute the Slack thread(?:\.|: .+\.)$/;

const hasSettledStdout = (stdout: string, generated?: string) => {
  const parts = stdout.replace(/\r\n/g, "\n").split("\n");
  parts.pop();
  const expectedUnknown = unmuteWords(generated).unknown;
  return parts.some((line) => completeRefusalLine.test(line) || line === unmuteUsage || line === expectedUnknown);
};

function hubWords(action: Action, key: string | undefined): string[] {
  const fromStdin = [tokenFlag, "-"];
  if (action.kind === "reply") return [...fromStdin, ...(action.broadcast ? ["--broadcast"] : []), ...(action.keepStatus ? ["--keep-status"] : []), ...(action.threadTs ? [threadTsFlag, action.threadTs] : [])];
  if (action.kind === "edit") return ["edit", action.ts, ...fromStdin];
  if (action.kind === "react") return ["react", action.emoji, ...fromStdin];
  if (action.kind === "status") return ["status", ...fromStdin];
  return ["unmute", ...fromStdin, "--key", key!];
}

function unmuteNote(generated: string | undefined) {
  const note = generated
    ? `hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass --key ${generated} (do not drop --key).`
    : "hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass the same --key value you supplied (do not drop --key).";
  return (code: number, stdout: string) => (code === 0 || hasSettledStdout(stdout, generated) ? undefined : note);
}

export async function slackReplyHubArgs(args: string[], io: HubIo): Promise<HubArgs | Refusal> {
  const ready = await readied(args, io.home, io.stdin());
  if ("help" in ready) return { args };
  if ("refused" in ready) return ready;
  const { action, token, body } = ready;
  const stdin = `${token}\n${body}`;
  if (action.kind !== "unmute") return { args: hubWords(action, undefined), stdin };
  const generated = action.key === undefined ? newUnmuteKey() : undefined;
  return { args: hubWords(action, action.key ?? generated), stdin, noteFailure: unmuteNote(generated) };
}

function routeOf({ action, token, text }: Ready, generated: string | undefined): [string, Record<string, string | true>] {
  if (action.kind === "react") return ["/react", { token, emoji: action.emoji }];
  if (action.kind === "status") return ["/status", { token, text }];
  if (action.kind === "unmute") return ["/unmute", { token, unmuteKey: action.key ?? generated! }];
  if (action.kind === "edit") return ["/edit", { token, ts: action.ts, text }];
  return ["/reply", { token, text, ...(action.broadcast ? { broadcast: true as const } : {}), ...(action.keepStatus ? { keepStatus: true as const } : {}), ...(action.threadTs ? { threadTs: action.threadTs } : {}) }];
}

export async function slackReply(args: string[], deps: ReplyCommandDeps): Promise<number> {
  const ready = await readied(args, deps.home, deps.stdin, deps.scan);
  if ("help" in ready) return deps.print(ready.help), 0;
  if ("refused" in ready) return deps.print(ready.refused), ready.exit;
  const generated = ready.action.kind === "unmute" && ready.action.key === undefined ? newUnmuteKey() : undefined;
  const [route, body] = routeOf(ready, generated);
  return sendToHub(route, body, wordsOf(ready.action, generated), deps);
}

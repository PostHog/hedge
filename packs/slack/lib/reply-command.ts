import { lstatSync, readFileSync, statSync } from "node:fs";
import { agentReactions, type AgentReaction } from "../../../slack-router/wire.ts";
import { boundedText, holdsToken, isReplyToken, isUnmuteKey, newUnmuteKey, replyBodyLimit, replyProblem, replySocketPath, replyWaitMs, statusProblem, unknownOutcome, unmuteKeyShape, writeCauses, type SecretScan } from "./reply.ts";
import { refuseLinks } from "./reply-socket.ts";
import { isSlackTs } from "./router-source.ts";
import type { HubArgs } from "../../../src/sdk/index.ts";

export type ReplyCommandDeps = {
  home: string;
  stateDir: string;
  stdin: ReadableStream<Uint8Array>;
  print: (line: string) => void;
  fetch?: (url: string, init: RequestInit & { unix: string }) => Promise<Response>;
  deadline?: () => AbortSignal;
  scan?: SecretScan;
};

export const replyUsage = "Usage: hedge slack-reply --token-file <file> [--broadcast], with the reply on standard input";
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

async function stdinText(words: Words, deps: ReplyCommandDeps): Promise<string | number> {
  let text: string | undefined;
  try {
    text = await boundedText(deps.stdin);
  } catch {
    return deps.print(`${words.failed}: standard input is not UTF-8 text.`), 1;
  }
  if (text === undefined) return deps.print(`${words.failed}: standard input holds more than ${replyBodyLimit / 1024} KiB.`), 1;
  return text.replace(/\r?\n$/, "");
}

const isAgentReaction = (value: string): value is AgentReaction => agentReactions.some((reaction) => reaction === value);
const wantsHelp = (args: string[]) => args.length === 1 && (args[0] === "--help" || args[0] === "-h");
const badToken = (words: Words) => `${words.failed}: the token file does not hold the 64-character token from the prompt of your thread.`;
const tokenFlag = "--token-file";
const isTokenFile = (value: string | undefined): value is string => !!value && (value === "-" || !value.startsWith("-"));
const tokenLineLimit = 80;

function argvTokenProblem(args: string[], words: Words, usage: string): string | undefined {
  if (args.includes("--token")) return `${words.failed}: the token never goes in an argument, where the process list shows it. Save it to a file with your file tool, and pass that file with --token-file. ${usage}`;
}

export function tokenFromFile(path: string): string | undefined {
  try {
    if (statSync(path).size > tokenLineLimit) return undefined;
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

type Sent = { token: string; text: string };

async function stdinWithToken(words: Words, deps: ReplyCommandDeps): Promise<Sent | number> {
  let all: string | undefined;
  try {
    all = await boundedText(deps.stdin, replyBodyLimit + tokenLineLimit);
  } catch {
    return deps.print(`${words.failed}: standard input is not UTF-8 text.`), 1;
  }
  if (all === undefined) return deps.print(`${words.failed}: standard input holds more than ${replyBodyLimit / 1024} KiB.`), 1;
  const end = all.indexOf("\n");
  const token = (end === -1 ? all : all.slice(0, end)).trim();
  if (!isReplyToken(token)) return deps.print(badToken(words)), 2;
  return { token, text: end === -1 ? "" : all.slice(end + 1).replace(/\r?\n$/, "") };
}

async function tokenAndText(tokenFile: string, words: Words, deps: ReplyCommandDeps, withText: boolean): Promise<Sent | number> {
  if (tokenFile === "-") return stdinWithToken(words, deps);
  const token = tokenFromFile(tokenFile);
  if (token === undefined) return deps.print(`${words.failed}: Hedge could not read the token file ${tokenFile}.`), 1;
  if (!isReplyToken(token)) return deps.print(badToken(words)), 2;
  if (!withText) return { token, text: "" };
  const text = await stdinText(words, deps);
  return typeof text === "number" ? text : { token, text };
}

function reactArgsProblem(args: string[]): string | undefined {
  const inArgv = argvTokenProblem(args, reactWords, reactUsage);
  if (inArgv) return inArgv;
  if (args.length !== 3 || args[1] !== tokenFlag || !isTokenFile(args[2])) return reactUsage;
  if (!isAgentReaction(args[0]!)) return `${reactWords.failed}: the emoji must be one of ${agentReactions.join(", ")}.`;
}

function statusArgsProblem(args: string[]): string | undefined {
  const inArgv = argvTokenProblem(args, statusWords, statusUsage);
  if (inArgv) return inArgv;
  if (args.length !== 2 || args[0] !== tokenFlag || !isTokenFile(args[1])) return `${statusWords.failed}: the status goes on standard input, never in an argument. ${statusUsage}`;
}

type UnmuteArgs = { tokenFile: string; key?: string };

function unmuteArgsOf(args: string[]): UnmuteArgs | string {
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
  return key === undefined ? { tokenFile } : { tokenFile, key };
}

const completeRefusalLine = /^Hedge did not unmute the Slack thread(?:\.|: .+\.)$/;

const hasSettledStdout = (stdout: string, generated?: string) => {
  const parts = stdout.replace(/\r\n/g, "\n").split("\n");
  parts.pop();
  const expectedUnknown = unmuteWords(generated).unknown;
  return parts.some((line) => completeRefusalLine.test(line) || line === unmuteUsage || line === expectedUnknown);
};

const takesText = (args: string[]) => args[0] !== "react" && args[0] !== "unmute";

function tokenOverStdin(args: string[]): { args: string[]; token: string } | undefined {
  const at = args.indexOf(tokenFlag);
  const tokenFile = at === -1 ? undefined : args[at + 1];
  if (!isTokenFile(tokenFile) || tokenFile === "-" || args.lastIndexOf(tokenFlag) !== at) return undefined;
  const token = tokenFromFile(tokenFile);
  if (!token || !isReplyToken(token)) return undefined;
  return { args: args.map((arg, index) => (index === at + 1 ? "-" : arg)), token };
}

export async function slackReplyHubArgs(args: string[], readStdin: () => Promise<string> = () => Bun.stdin.text()): Promise<HubArgs> {
  const moved = tokenOverStdin(args);
  const sent = moved ? { args: moved.args, input: `${moved.token}\n${takesText(args) ? await readStdin() : ""}` } : { args };
  if (args[0] !== "unmute") return sent;
  const parsed = unmuteArgsOf(args.slice(1));
  if (typeof parsed === "string") return sent;
  const generated = parsed.key === undefined ? newUnmuteKey() : undefined;
  const note = generated
    ? `hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass --key ${generated} (do not drop --key).`
    : "hedge slack-reply unmute: outcome unknown. Check the Slack thread, and if you retry, pass the same --key value you supplied (do not drop --key).";
  return { ...sent, args: generated ? [...sent.args, "--key", generated] : sent.args, noteFailure: (code, stdout) => (code === 0 || hasSettledStdout(stdout, generated) ? undefined : note) };
}

function unmuteArgsProblem(args: string[]): string | undefined {
  const parsed = unmuteArgsOf(args);
  return typeof parsed === "string" ? parsed : undefined;
}

type ReplyArgs = { tokenFile: string; broadcast: boolean };

function replyArgsOf(args: string[]): ReplyArgs | string {
  const inArgv = argvTokenProblem(args, replyWords, replyUsage);
  if (inArgv) return inArgv;
  const broadcasts = args.filter((arg) => arg === "--broadcast").length;
  const rest = args.filter((arg) => arg !== "--broadcast");
  if (broadcasts > 1 || rest.length !== 2 || rest[0] !== tokenFlag || !isTokenFile(rest[1])) return replyUsage;
  if (args.indexOf("--broadcast") === 1) return replyUsage;
  return { tokenFile: rest[1]!, broadcast: broadcasts === 1 };
}

function replyArgsProblem(args: string[]): string | undefined {
  const parsed = replyArgsOf(args);
  return typeof parsed === "string" ? parsed : undefined;
}

type EditArgs = { tokenFile: string; ts: string };

function editArgsOf(args: string[]): EditArgs | string {
  const inArgv = argvTokenProblem(args, editWords, editUsage);
  if (inArgv) return inArgv;
  if (args.length !== 3) return editUsage;
  const at = args.indexOf(tokenFlag);
  if (at === -1 || at === 2 || args.lastIndexOf(tokenFlag) !== at) return editUsage;
  const tokenFile = args[at + 1]!;
  const ts = args.find((_, index) => index !== at && index !== at + 1)!;
  if (ts.startsWith("-") || !isTokenFile(tokenFile)) return editUsage;
  if (!isSlackTs(ts)) return `${editWords.failed}: the message_ts is not a Slack message timestamp, such as 1700000000.123456. Use the ts that hedge slack-reply printed.`;
  return { tokenFile, ts };
}

function editArgsProblem(args: string[]): string | undefined {
  const parsed = editArgsOf(args);
  return typeof parsed === "string" ? parsed : undefined;
}

export function slackReplyArgsProblem(args: string[]): string | undefined {
  const [first, ...rest] = args;
  if (first === "react") return wantsHelp(rest) ? undefined : reactArgsProblem(rest);
  if (first === "status") return wantsHelp(rest) ? undefined : statusArgsProblem(rest);
  if (first === "unmute") return wantsHelp(rest) ? undefined : unmuteArgsProblem(rest);
  if (first === "edit") return wantsHelp(rest) ? undefined : editArgsProblem(rest);
  return wantsHelp(args) ? undefined : replyArgsProblem(args);
}

async function react(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(reactHelp), 0;
  const problem = reactArgsProblem(args);
  if (problem) return deps.print(problem), 2;
  const [emoji, , tokenFile] = args as [AgentReaction, string, string];
  const sent = await tokenAndText(tokenFile, reactWords, deps, false);
  if (typeof sent === "number") return sent;
  return sendToHub("/react", { token: sent.token, emoji }, reactWords, deps);
}

async function status(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(statusHelp), 0;
  const refused = statusArgsProblem(args);
  if (refused) return deps.print(refused), 2;
  const sent = await tokenAndText(args[1]!, statusWords, deps, true);
  if (typeof sent === "number") return sent;
  const { token, text } = sent;
  const problem = holdsToken(text, [token]) ? "it holds the reply token" : statusProblem(text, deps.scan);
  if (problem) return deps.print(`${statusWords.failed}: ${problem}.`), 1;
  return sendToHub("/status", { token, text }, statusWords, deps);
}

async function unmute(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(unmuteHelp), 0;
  const parsed = unmuteArgsOf(args);
  if (typeof parsed === "string") return deps.print(parsed), 2;
  const sent = await tokenAndText(parsed.tokenFile, unmuteWords(""), deps, false);
  if (typeof sent === "number") return sent;
  if (parsed.key !== undefined && (parsed.key === sent.token || sent.token.includes(parsed.key))) return deps.print(`${unmuteWords("").failed}: the key is part of the reply token. Leave out --key, and Hedge makes a new key.`), 2;
  const generated = parsed.key === undefined ? newUnmuteKey() : undefined;
  return sendToHub("/unmute", { token: sent.token, unmuteKey: parsed.key ?? generated! }, unmuteWords(generated), deps);
}

async function edit(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(editHelp), 0;
  const parsed = editArgsOf(args);
  if (typeof parsed === "string") return deps.print(parsed), 2;
  const sent = await tokenAndText(parsed.tokenFile, editWords, deps, true);
  if (typeof sent === "number") return sent;
  const { token, text } = sent;
  const problem = holdsToken(text, [token]) ? "it holds the reply token" : statusProblem(text, deps.scan);
  if (problem) return deps.print(`${editWords.failed}: ${problem}.`), 1;
  return sendToHub("/edit", { token, ts: parsed.ts, text }, editWords, deps);
}

export async function slackReply(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (args[0] === "react") return react(args.slice(1), deps);
  if (args[0] === "status") return status(args.slice(1), deps);
  if (args[0] === "unmute") return unmute(args.slice(1), deps);
  if (args[0] === "edit") return edit(args.slice(1), deps);
  if (wantsHelp(args)) return deps.print(help), 0;
  const parsed = replyArgsOf(args);
  if (typeof parsed === "string") return deps.print(parsed), 2;
  const { tokenFile, broadcast } = parsed;
  const words = broadcast ? broadcastWords : replyWords;
  const sent = await tokenAndText(tokenFile, words, deps, true);
  if (typeof sent === "number") return sent;
  const { token, text: reply } = sent;
  const problem = holdsToken(reply, [token]) ? "it holds the reply token" : replyProblem(reply, deps.scan);
  if (problem) return deps.print(`${words.failed}: ${problem}.`), 1;
  return sendToHub("/reply", { token, text: reply, ...(broadcast ? { broadcast: true as const } : {}) }, words, deps);
}

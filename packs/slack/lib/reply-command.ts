import { lstatSync } from "node:fs";
import { agentReactions, type AgentReaction } from "../../../slack-router/wire.ts";
import { boundedText, holdsToken, isReplyToken, replyBodyLimit, replyProblem, replySocketPath, replyWaitMs, statusProblem, unknownOutcome, type SecretScan } from "./reply.ts";
import { refuseLinks } from "./reply-socket.ts";

export type ReplyCommandDeps = {
  home: string;
  stateDir: string;
  stdin: ReadableStream<Uint8Array>;
  print: (line: string) => void;
  fetch?: (url: string, init: RequestInit & { unix: string }) => Promise<Response>;
  deadline?: () => AbortSignal;
  scan?: SecretScan;
};

export const replyUsage = "Usage: hedge slack-reply --token <token>, with the reply on standard input";
const help = `${replyUsage}

Posts the reply in the Slack thread that started this T3 thread, visible to everyone in the channel, sent by Hedge for you.
The prompt of the thread names the token and how long it works. Hedge refuses a reply that looks like it holds a secret or a reply token.
"Posted the reply in the Slack thread." confirms the post, and a line that starts with "Hedge did not post the reply" means Slack got nothing. After any other answer, Slack may show the reply, so read the Slack thread before you post again.`;
const replyWords: Words = { failed: "Hedge did not post the reply", done: "Posted the reply in the Slack thread.", unknown: `hedge slack-reply: ${unknownOutcome}.`, takes: "replies" };
const reactWords: Words = { failed: "Hedge did not add the reaction", done: "Added the reaction to the marked Slack message.", unknown: "hedge slack-reply react: outcome unknown. Slack may show the reaction already, so look at the marked message before you add it again.", takes: "reactions" };
const statusWords: Words = { failed: "Hedge did not write the status", done: "Wrote the status message in the Slack thread.", unknown: "hedge slack-reply status: outcome unknown. Slack may already show this status or its update, so read the Slack thread first, and never send the same status again blindly.", takes: "status messages" };

export const reactUsage = "Usage: hedge slack-reply react <emoji> --token <token>";
export const statusUsage = "Usage: hedge slack-reply status --token <token>, with the status on standard input";
const reactHelp = `${reactUsage}

Adds the shared app's reaction to the Slack message that started this T3 thread, to show your progress. It works while slack.verbosity is updates or live and visible replies are on.
The emoji is one of ${agentReactions.join(", ")}. Hedge cannot remove a reaction, so add each one only once it is true.`;
const statusHelp = `${statusUsage}

Keeps one status message in the Slack thread that started this T3 thread up to date: the first status posts it, and each later one edits it. It works while slack.verbosity is live and visible replies are on.
The status goes on standard input only, never in an argument. Hedge refuses a status that looks like it holds a secret or a reply token, or holds control characters. The router takes one edit every 5 seconds and 30 edits in all.`;

type Words = { failed: string; done: string; unknown: string; takes: string };

const said: Record<string, string> = {
  denied: "the router refused it: the mark is older than 25 hours, the hub was paired again, or visible replies are off for you",
  not_in_channel: "Hedge's Slack app is not in that channel. Invite Hedge to the channel first",
  rate_limited: "Slack or the router limits how often Hedge posts. Read the Slack thread before you try again",
  invalid: "the router found it not valid",
  unavailable: "the router could not reach Slack",
};

const notServing = (words: Words) => `${words.failed}: the Slack trigger on the hub takes no ${words.takes} right now. Check that the Slack trigger runs on the hub and the hub is paired with the shared Slack app.`;

function outcomeOf(status: number, answer: unknown, words: Words): string | undefined {
  if (typeof answer !== "object" || answer === null) return status >= 400 && status < 500 ? `${words.failed}: the hub refused the request.` : words.unknown;
  const { ok, code, message, unknown } = answer as Record<string, unknown>;
  if (status === 200 && ok === true && unknown !== true) return undefined;
  if (unknown === true || status >= 500 || typeof code !== "string" || !Object.hasOwn(said, code)) return words.unknown;
  return `${words.failed}: ${typeof message === "string" && message ? message : said[code]}.`;
}

async function sendToHub(route: string, body: Record<string, string>, words: Words, deps: ReplyCommandDeps): Promise<number> {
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
  deps.print(words.done);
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
const badToken = (words: Words) => `${words.failed}: the token is not the 64-character token from the prompt of your thread.`;

function reactArgsProblem(args: string[]): string | undefined {
  if (args.length !== 3 || args[1] !== "--token") return reactUsage;
  const [emoji, , token] = args as [string, string, string];
  if (!isAgentReaction(emoji)) return `${reactWords.failed}: the emoji must be one of ${agentReactions.join(", ")}.`;
  if (!isReplyToken(token)) return badToken(reactWords);
}

function statusArgsProblem(args: string[]): string | undefined {
  if (args.length !== 2 || args[0] !== "--token") return `${statusWords.failed}: the status goes on standard input, never in an argument. ${statusUsage}`;
  if (!isReplyToken(args[1]!)) return badToken(statusWords);
}

function replyArgsProblem(args: string[]): string | undefined {
  if (args.length !== 2 || args[0] !== "--token") return replyUsage;
  if (!isReplyToken(args[1]!)) return badToken(replyWords);
}

export function slackReplyArgsProblem(args: string[]): string | undefined {
  const [first, ...rest] = args;
  if (first === "react") return wantsHelp(rest) ? undefined : reactArgsProblem(rest);
  if (first === "status") return wantsHelp(rest) ? undefined : statusArgsProblem(rest);
  return wantsHelp(args) ? undefined : replyArgsProblem(args);
}

async function react(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(reactHelp), 0;
  const problem = reactArgsProblem(args);
  if (problem) return deps.print(problem), 2;
  const [emoji, , token] = args as [AgentReaction, string, string];
  return sendToHub("/react", { token, emoji }, reactWords, deps);
}

async function status(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (wantsHelp(args)) return deps.print(statusHelp), 0;
  const refused = statusArgsProblem(args);
  if (refused) return deps.print(refused), 2;
  const token = args[1]!;
  const text = await stdinText(statusWords, deps);
  if (typeof text === "number") return text;
  const problem = holdsToken(text, [token]) ? "it holds the reply token" : statusProblem(text, deps.scan);
  if (problem) return deps.print(`${statusWords.failed}: ${problem}.`), 1;
  return sendToHub("/status", { token, text }, statusWords, deps);
}

export async function slackReply(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (args[0] === "react") return react(args.slice(1), deps);
  if (args[0] === "status") return status(args.slice(1), deps);
  if (wantsHelp(args)) return deps.print(help), 0;
  const refused = replyArgsProblem(args);
  if (refused) return deps.print(refused), 2;
  const token = args[1]!;
  const reply = await stdinText(replyWords, deps);
  if (typeof reply === "number") return reply;
  const problem = holdsToken(reply, [token]) ? "it holds the reply token" : replyProblem(reply, deps.scan);
  if (problem) return deps.print(`${replyWords.failed}: ${problem}.`), 1;
  return sendToHub("/reply", { token, text: reply }, replyWords, deps);
}

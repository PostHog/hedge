import { lstatSync } from "node:fs";
import { holdsToken, isReplyToken, replyBodyLimit, replyProblem, replySocketPath, replyWaitMs, unknownOutcome, type SecretScan } from "./reply.ts";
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
The reply is posted only when this prints "Posted the reply in the Slack thread.", and it is not posted when this prints a line that starts with "Hedge did not post the reply". After any other answer, read the Slack thread before you post again.`;
const notServing = "Hedge did not post the reply: the Slack trigger on the hub takes no replies right now. Check that slack.sharedSource is on and the hub is paired with the shared Slack app.";

async function boundedText(stdin: ReadableStream<Uint8Array>): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stdin.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > replyBodyLimit) return undefined;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

const said: Record<string, string> = {
  denied: "the router refused it: the mark is older than 25 hours, the hub was paired again, or visible replies are off for you",
  not_in_channel: "Hedge's Slack app is not in that channel. Invite Hedge to the channel first",
  rate_limited: "Slack or the router limits how often Hedge posts. Read the Slack thread before you try again",
  invalid: "the router found it not valid",
  unavailable: "the router could not reach Slack",
};

function outcomeOf(status: number, answer: unknown): string | undefined {
  if (typeof answer !== "object" || answer === null) return status >= 400 && status < 500 ? "Hedge did not post the reply: the hub refused the request." : unknownOutcome;
  const { ok, code, message, unknown } = answer as Record<string, unknown>;
  if (status === 200 && ok === true) return undefined;
  if (unknown === true || status >= 500 || typeof code !== "string" || !Object.hasOwn(said, code)) return unknownOutcome;
  return `Hedge did not post the reply: ${typeof message === "string" && message ? message : said[code]}.`;
}

export async function slackReply(args: string[], deps: ReplyCommandDeps): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return deps.print(help), 0;
  if (args.length !== 2 || args[0] !== "--token") return deps.print(replyUsage), 2;
  const token = args[1]!;
  if (!isReplyToken(token)) return deps.print("Hedge did not post the reply: the token is not the 64-character token from the prompt of your thread."), 2;
  let text: string | undefined;
  try {
    text = await boundedText(deps.stdin);
  } catch {
    return deps.print("Hedge did not post the reply: standard input is not UTF-8 text."), 1;
  }
  if (text === undefined) return deps.print(`Hedge did not post the reply: standard input holds more than ${replyBodyLimit / 1024} KiB.`), 1;
  const reply = text.replace(/\r?\n$/, "");
  const problem = holdsToken(reply, (run) => run === token) ? "it holds the reply token" : replyProblem(reply, deps.scan);
  if (problem) return deps.print(`Hedge did not post the reply: ${problem}.`), 1;
  const path = replySocketPath(deps.stateDir);
  try {
    refuseLinks(deps.home, path);
  } catch (error) {
    return deps.print(`Hedge did not post the reply: ${(error as Error).message}.`), 1;
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSocket()) return deps.print(notServing), 1;
  const send = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await send("http://localhost/reply", { unix: path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, text: reply }), signal: (deps.deadline ?? (() => AbortSignal.timeout(replyWaitMs)))() });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return deps.print(code === "ECONNREFUSED" || code === "ENOENT" ? notServing : `hedge slack-reply: ${unknownOutcome}.`), 1;
  }
  let answer: unknown;
  try {
    answer = await response.json();
  } catch {
    answer = undefined;
  }
  const outcome = outcomeOf(response.status, answer);
  if (outcome === unknownOutcome) return deps.print(`hedge slack-reply: ${unknownOutcome}.`), 1;
  if (outcome) return deps.print(outcome), 1;
  deps.print("Posted the reply in the Slack thread.");
  return 0;
}

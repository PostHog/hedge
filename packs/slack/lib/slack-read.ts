import type { Route } from "../../mcp-gateway/lib/route.ts";
import { signInCode } from "../../mcp-gateway/lib/sign-in-lost.ts";
import { SearchFailure, searchPages } from "./pager-search.ts";

export class AccountUnchecked extends Error {}
export const lostThisMinute = "The Slack bridge lost its sign-in or changed its account during this check, so the pager reads nothing more until it checks the Slack account again.";
export const signInOf = (error: unknown) => (error as { signIn?: string } | undefined)?.signIn ?? signInCode(error instanceof Error ? error.message : String(error));
export const stopsReads = (error: unknown) => error instanceof AccountUnchecked || !!signInOf(error);

export type SlackCall = Pick<Route, "call">;
export type Said = { user?: string; author: string; ts: string; text: string };
export type Profile = { id: string; name: string; title: string };
export type SlackReads = ReturnType<typeof slackReads>;

const author = /^(.*?)(?: <[^<>]*>)? \(([A-Z0-9]+)\)$/;
const stamp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:[A-Za-z]{2,6}|[+-]\d\d(?:\d\d)?)$/;
const threadEnd = "There are no more messages in this thread.";
const channelEnd = "There are no more messages available.";

function unreadable(what: string): never {
  throw new SearchFailure(`Slack answered ${what} in a form the pager cannot read.`);
}

function answerOf(text: string, field: string, what: string, more: RegExp, end: string) {
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(text);
  } catch {
    unreadable(what);
  }
  const body = answer[field];
  const paging = answer.pagination_info;
  if (typeof body !== "string" || typeof paging !== "string") unreadable(what);
  const cursor = more.exec(paging)?.[1];
  if (!cursor && paging.trim() !== end) unreadable(what);
  return { body, ...(cursor ? { cursor } : {}) };
}

function messagesOf(body: string, what: string, form: "thread" | "channel"): Said[] {
  const said: Array<Partial<Said> & { lines: string[] }> = [];
  const start = (who: string) => {
    const [, name, user] = author.exec(who) ?? unreadable(what);
    said.push({ author: name!, ...(user!.startsWith("U") || user!.startsWith("W") ? { user } : {}), lines: [] });
  };
  let declared: number | undefined;
  let replies = 0;
  let parents = 0;
  let headed = false;
  body.split("\n").forEach((line, at) => {
    const current = said.at(-1);
    let match: RegExpExecArray | null;
    if (at === 0 && /^Channel: .* \([A-Z0-9]+\)$/.test(line)) return void (headed = true);
    if (form === "thread" && at === 1 && line.startsWith("Participants: ")) return;
    if (form === "channel" && (match = /^=== Message from (.*) at (.*) === ?$/.exec(line)) && stamp.test(match[2]!)) return start(match[1]!);
    if (form === "thread" && line === "=== THREAD PARENT MESSAGE ===" && !said.length) return void parents++;
    if (form === "thread" && (match = /^=== THREAD REPLIES \((\d+)(?: total| of \d+ replies)\) ===$/.exec(line)) && declared === undefined && said.length === 1) return void (declared = Number(match[1]));
    if (form === "thread" && (match = /^--- Reply (\d+) of (\d+) ---$/.exec(line)) && Number(match[1]) === ++replies && Number(match[2]) === declared) return;
    if (form === "thread" && line.startsWith("From: ") && said.length === (declared === undefined ? 0 : replies)) return start(line.slice("From: ".length));
    if (form === "thread" && line.startsWith("Time: ") && current && current.ts === undefined && stamp.test(line.slice("Time: ".length))) return;
    if ((match = /^Message TS: (\d+\.\d+)$/.exec(line)) && current && current.ts === undefined && !current.lines.length) return void (current.ts = match[1]);
    if ((line === ">" || line.startsWith("> ")) && current?.ts !== undefined) return void current.lines.push(line.slice(2));
    if (line === "" || (form === "thread" && line === "No thread messsages" && declared === undefined && said.length === 1)) return;
    unreadable(what);
  });
  const whole = form === "thread" ? parents === 1 && replies === (declared ?? 0) && said.length === 1 + replies : headed;
  if (!whole || said.some((message) => message.ts === undefined)) unreadable(what);
  return said.map(({ lines, ...message }) => ({ ...(message as Said), text: lines.join("\n") }));
}

async function pages(slack: SlackCall, tool: string, args: Record<string, unknown>, read: (text: string) => { messages: Said[]; cursor?: string }, most = Infinity) {
  const messages = new Map<string, Said>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < most; page++) {
    const found = read((await slack.call(tool, { ...args, ...(cursor ? { cursor } : {}) })).text);
    for (const message of found.messages) messages.set(message.ts, message);
    if (!found.cursor) return { messages: [...messages.values()].sort((a, b) => Number(a.ts) - Number(b.ts)), complete: true };
    if (seen.has(found.cursor)) throw new SearchFailure(`Slack repeated a page of ${tool}.`);
    seen.add(found.cursor);
    cursor = found.cursor;
  }
  return { messages: [...messages.values()].sort((a, b) => Number(a.ts) - Number(b.ts)), complete: false };
}

function thread(text: string) {
  const { body, cursor } = answerOf(text, "messages", "a thread read", /To view the next page, use cursor: `([^`]+)`/, threadEnd);
  return { messages: messagesOf(body, "a thread read", "thread"), ...(cursor ? { cursor } : {}) };
}

function channel(text: string) {
  const { body, cursor } = answerOf(text, "messages", "a channel read", /To view the next page, use cursor: `([^`]+)`/, channelEnd);
  return { messages: messagesOf(body, "a channel read", "channel"), ...(cursor ? { cursor } : {}) };
}

function profileOf(text: string): Profile {
  let answer: { result?: unknown };
  try {
    answer = JSON.parse(text);
  } catch {
    unreadable("a profile read");
  }
  if (typeof answer.result !== "string") unreadable("a profile read");
  const field = (name: string) => new RegExp(`^${name}: ?(.*)$`, "m").exec(answer.result as string)?.[1]?.trim();
  const name = field("Real Name") || field("Display Name");
  const id = field("User ID");
  if (!name || !id) unreadable("a profile read");
  return { id, name, title: field("Title") ?? "" };
}

export function slackReads(slack: SlackCall) {
  return {
    thread: async (channelId: string, parentTs: string) => (await pages(slack, "slack_read_thread", { channel_id: channelId, message_ts: parentTs, limit: 1000 }, thread)).messages,
    channel: (channelId: string, oldest: string, latest: string, { limit = 100, most = Infinity } = {}) => pages(slack, "slack_read_channel", { channel_id: channelId, oldest, latest, limit }, channel, most),
    profile: async (user: string) => profileOf((await slack.call("slack_read_user_profile", { user_id: user })).text),
    caller: async () => profileOf((await slack.call("slack_read_user_profile", {})).text).id,
    postedBy: async (user: string, channelId: string, after: number) => (await searchPages(slack, { filters: `from:<@${user}> in:<#${channelId}>`, after: String(after), sort: "timestamp", sort_dir: "asc", limit: 20, include_context: false }, true)).map((hit) => hit.ts),
  };
}

import { createHash } from "node:crypto";
import type { Route } from "../../mcp-gateway/lib/route.ts";

export type OpenSlack = () => Promise<Pick<Route, "call" | "close" | "session">>;
export type ThreadRead = { material: string; hash: string; latestTs: string };
export type ReadThread = (channel: string, threadTs: string) => Promise<ThreadRead>;
type Said = { ts: string; author: string; text: string[] };

const threadLimit = 1000;
const opensParent = "=== THREAD PARENT MESSAGE ===";
const opensReply = /^--- Reply (\d+) of (\d+) ---$/;
const opensReplies = /^=== THREAD REPLIES \((\d+)(?: total| of \d+ replies)\) ===$/;
const author = /\(([A-Z0-9]{2,})\)[^()]*$/;
const stamp = /^Message TS: (\d+\.\d+)$/;
const summary = /^(?:Thread: \d+ repl(?:y|ies) \(latest: [^()]*\)|Reactions: [^\s(),]+ \(\d+\)(?:, [^\s(),]+ \(\d+\))*)$/;

export class UnreadableThread extends Error {
  constructor() {
    super("Slack answered the thread read in a form Hedge cannot read");
  }
}

function saidIn(messages: string): Said[] {
  const said: Said[] = [];
  const replies: Array<[number, number]> = [];
  let total = 0;
  for (const line of messages.split("\n")) {
    const current = said.at(-1);
    const reply = opensReply.exec(line);
    const declared = opensReplies.exec(line);
    if (reply) replies.push([Number(reply[1]), Number(reply[2])]);
    if (line === opensParent || reply) said.push({ ts: "", author: "", text: [] });
    else if (declared) total = Number(declared[1]);
    else if (!current) continue;
    else if (line.startsWith("From: ")) current.author = author.exec(line)?.[1] ?? "";
    else if (stamp.test(line)) current.ts = stamp.exec(line)![1]!;
    else if (line.startsWith(">")) current.text.push(line.replace(/^> ?/, ""));
  }
  const complete = said.length === replies.length + 1 && replies.length === total && replies.every(([at, of], index) => at === index + 1 && of === total);
  if (!complete || new Set(said.map((message) => message.ts)).size !== said.length || said.some((message) => !message.ts || !message.author)) throw new UnreadableThread();
  return said;
}

export const replyCountOf = (material: string) => material.split("\n").filter((line) => opensReply.test(line)).length;

const replyBlocksOf = (material: string) => material.split(/\n(?=--- Reply \d+ of \d+ ---\n)/).filter((block) => opensReply.test(block.split("\n")[0]!)).map((block) => block.trimEnd());
const tsOf = (block: string) => block.split("\n").find((line) => stamp.test(line))?.slice("Message TS: ".length);

export const repliesAfter = (material: string, ts: string) => replyBlocksOf(material).filter((block) => Number(tsOf(block) ?? 0) > Number(ts)).join("\n\n");

export const lastWholeReplyOf = (cut: string) => replyBlocksOf(cut).slice(0, -1).map(tsOf).at(-1);

export class ThreadTooLong extends Error {
  constructor() {
    super(`the thread has more than ${threadLimit} messages, more than Hedge saves`);
  }
}

function ownText(text: string[]) {
  let end = text.length;
  while (end > 0 && summary.test(text[end - 1]!)) end--;
  return text.slice(0, end).join("\n");
}

export function threadRead(answer: string): ThreadRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw new UnreadableThread();
  }
  const { messages, pagination_info: paging, has_more: more, response_metadata: metadata } = (parsed ?? {}) as { messages?: unknown; pagination_info?: unknown; has_more?: unknown; response_metadata?: { next_cursor?: unknown } };
  if (typeof messages !== "string") throw new UnreadableThread();
  if (more === true || !!metadata?.next_cursor || (typeof paging === "string" && paging.startsWith("There are more messages"))) throw new ThreadTooLong();
  if (typeof paging !== "string" || paging.trim() !== "There are no more messages in this thread.") throw new UnreadableThread();
  const said = saidIn(messages);
  const hash = createHash("sha256").update(JSON.stringify(said.map(({ ts, author, text }) => [ts, author, ownText(text)]))).digest("hex");
  const latestTs = said.reduce((latest, message) => (Number(message.ts) > Number(latest) ? message.ts : latest), said[0]!.ts);
  return { material: messages, hash, latestTs };
}

const caller = /^User ID: ([A-Z0-9]{2,})\n/;
const unreadableProfile = () => new Error("Slack answered the gateway's profile read in a form Hedge cannot read, so Hedge reads nothing with it");

function callerOf(answer: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw unreadableProfile();
  }
  const result = (parsed as { result?: unknown } | null)?.result;
  const id = typeof result === "string" ? caller.exec(result)?.[1] : undefined;
  if (!id) throw unreadableProfile();
  return id;
}

export function mcpThreads(open: OpenSlack, pairedUser: string): ReadThread {
  return async (channel, threadTs) => {
    const slack = await open();
    try {
      if (!slack.session) throw new Error("the MCP gateway opened no session, so Hedge cannot tie the thread read to the Slack person it checks, and reads nothing with it");
      const asPaired = async () => {
        if (callerOf((await slack.call("slack_read_user_profile", {})).text) !== pairedUser) throw new Error("the MCP gateway reads Slack as another person than the one this hub is paired as, so Hedge reads nothing with it");
      };
      await asPaired();
      const read = await slack.call("slack_read_thread", { channel_id: channel, message_ts: threadTs, limit: threadLimit });
      await asPaired();
      return threadRead(read.text);
    } finally {
      await slack.close();
    }
  };
}

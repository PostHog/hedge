import { createHash } from "node:crypto";
import type { Route } from "../../mcp-gateway/lib/route.ts";

export type OpenSlack = () => Promise<Pick<Route, "call" | "close">>;
export type ThreadRead = { material: string; hash: string; latestTs: string };
export type ReadThread = (channel: string, threadTs: string) => Promise<ThreadRead>;
type Said = { ts: string; author: string; text: string[] };

const threadLimit = 1000;
const opensMessage = /^(?:=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)$/;
const opensReplies = /^=== THREAD REPLIES \(\d+ total\) ===$/;
const author = /\(([A-Z0-9]{2,})\)[^()]*$/;
const stamp = /^Message TS: (\d+\.\d+)$/;

export class UnreadableThread extends Error {
  constructor() {
    super("Slack answered the thread read in a form Hedge cannot read");
  }
}

function saidIn(messages: string): Said[] {
  const said: Said[] = [];
  for (const line of messages.split("\n")) {
    const current = said.at(-1);
    if (opensMessage.test(line)) said.push({ ts: "", author: "", text: [] });
    else if (!current || line === "" || opensReplies.test(line) || line.startsWith("Time: ")) continue;
    else if (line.startsWith("From: ")) current.author = author.exec(line)?.[1] ?? "";
    else if (stamp.test(line)) current.ts = stamp.exec(line)![1]!;
    else current.text.push(line.replace(/^> ?/, ""));
  }
  if (!said.length || said.some((message) => !message.ts || !message.author)) throw new UnreadableThread();
  return said;
}

export class ThreadTooLong extends Error {
  constructor() {
    super(`the thread has more than ${threadLimit} messages, more than Hedge saves`);
  }
}

export function threadRead(answer: string): ThreadRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw new UnreadableThread();
  }
  const { messages, pagination_info: paging, has_more: more } = (parsed ?? {}) as { messages?: unknown; pagination_info?: unknown; has_more?: unknown };
  if (typeof messages !== "string") throw new UnreadableThread();
  if (more === true || (typeof paging === "string" && paging.startsWith("There are more messages"))) throw new ThreadTooLong();
  if (typeof paging !== "string" || paging.trim() !== "There are no more messages in this thread.") throw new UnreadableThread();
  const said = saidIn(messages);
  const hash = createHash("sha256").update(JSON.stringify(said.map(({ ts, author, text }) => [ts, author, text.join("\n")]))).digest("hex");
  const latestTs = said.reduce((latest, message) => (Number(message.ts) > Number(latest) ? message.ts : latest), said[0]!.ts);
  return { material: messages, hash, latestTs };
}

export function mcpThreads(open: OpenSlack): ReadThread {
  return async (channel, threadTs) => {
    const slack = await open();
    try {
      return threadRead((await slack.call("slack_read_thread", { channel_id: channel, message_ts: threadTs, limit: threadLimit })).text);
    } finally {
      await slack.close();
    }
  };
}

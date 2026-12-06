import { createHash } from "node:crypto";
import type { Route } from "../../mcp-gateway/lib/route.ts";

export type OpenSlack = () => Promise<Pick<Route, "call" | "close">>;
export type ThreadRead = { material: string; hash: string; latestTs: string };
export type ReadThread = (channel: string, threadTs: string) => Promise<ThreadRead>;
type Said = { ts: string; author: string; text: string[] };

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

export function threadRead(answer: string): ThreadRead {
  let messages: unknown;
  try {
    messages = (JSON.parse(answer) as { messages?: unknown }).messages;
  } catch {
    throw new UnreadableThread();
  }
  if (typeof messages !== "string") throw new UnreadableThread();
  const said = saidIn(messages);
  const hash = createHash("sha256").update(JSON.stringify(said.map(({ ts, author, text }) => [ts, author, text.join("\n")]))).digest("hex");
  const latestTs = said.reduce((latest, message) => (Number(message.ts) > Number(latest) ? message.ts : latest), said[0]!.ts);
  return { material: messages, hash, latestTs };
}

export function mcpThreads(open: OpenSlack): ReadThread {
  return async (channel, threadTs) => {
    const slack = await open();
    try {
      return threadRead((await slack.call("slack_read_thread", { channel_id: channel, message_ts: threadTs, limit: 1000 })).text);
    } finally {
      await slack.close();
    }
  };
}

import type { Route } from "../../mcp-gateway/lib/route.ts";

export type SlackMcp = () => Promise<Pick<Route, "call" | "close">>;
export type Found = { channel: string; ts: string; private: boolean; author: string; label: string };
type Hit = Found & { bot: boolean };
type Page = { hits: Hit[]; cursor?: string };

const searchTool = "slack_search_public_and_private";
const kinds = [{ types: "public_channel", private: false }, { types: "private_channel,im,mpim", private: true }] as const;
const maxPages = 10;

function unreadable(): never {
  throw new Error("Slack answered the mention search in a form the pager cannot read.");
}

function hitOf(block: string, fromPrivateSearch: boolean): Hit {
  const channel = /^Channel: (.*) \(ID: ([A-Z0-9]+)\)$/m.exec(block);
  const from = /^From: .*\(ID: ([A-Z0-9]+)\)(.*)$/m.exec(block);
  const ts = /^Message_ts: (\d+\.\d+)$/m.exec(block)?.[1];
  if (!channel || !from || !ts) unreadable();
  const [, label, id] = channel as unknown as [string, string, string];
  const named = label.startsWith("#") && id.startsWith("C");
  return { channel: id, ts, label: named ? label.slice(1) : "", author: from[1]!, bot: from[2]!.includes("[BOT]"), private: fromPrivateSearch || !named };
}

function pageOf(text: string, fromPrivateSearch: boolean): Page {
  let answer: { results?: unknown; pagination_info?: unknown };
  try {
    answer = JSON.parse(text);
  } catch {
    unreadable();
  }
  if (typeof answer.results !== "string" || typeof answer.pagination_info !== "string") unreadable();
  const blocks = answer.results.split(/^### Result \d+ of \d+$/m).slice(1);
  const cursor = /cursor `([^`]+)`/.exec(answer.pagination_info)?.[1];
  return { hits: blocks.map((block) => hitOf(block, fromPrivateSearch)), ...(cursor ? { cursor } : {}) };
}

async function search(slack: Pick<Route, "call">, ownerId: string, after: number, kind: (typeof kinds)[number]): Promise<Hit[]> {
  const hits: Hit[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const { text } = await slack.call(searchTool, {
      filters: `mentions:<@${ownerId}>`, channel_types: kind.types, after: String(after), sort: "timestamp", limit: 20,
      include_context: false, include_bots: false, ...(cursor ? { cursor } : {}),
    });
    const found = pageOf(text, kind.private);
    hits.push(...found.hits);
    if (!found.cursor) return hits;
    if (found.cursor === cursor) throw new Error("Slack repeated a page of the mention search.");
    cursor = found.cursor;
  }
  throw new Error(`The mention search found more than ${maxPages} pages.`);
}

export async function searchMentions(open: SlackMcp, ownerId: string, after: number): Promise<Map<string, Found>> {
  const slack = await open();
  try {
    const found = new Map<string, Found>();
    for (const kind of kinds) {
      for (const { bot, ...hit } of await search(slack, ownerId, after, kind)) {
        if (bot || hit.author === ownerId) continue;
        found.set(`${hit.channel}:${hit.ts}`, hit);
      }
    }
    return found;
  } finally {
    await slack.close();
  }
}

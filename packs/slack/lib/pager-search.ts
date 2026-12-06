import type { Route } from "../../mcp-gateway/lib/route.ts";

export type SlackMcp = () => Promise<Pick<Route, "call" | "close">>;
export type Found = { channel: string; ts: string; private: boolean; author: string; label: string };
type Hit = Found & { bot: boolean };
type Page = { hits: Hit[]; cursor?: string };

const searchTool = "slack_search_public_and_private";
const kinds = [{ types: "public_channel", private: false }, { types: "private_channel,im,mpim", private: true }] as const;

export class SearchFailure extends Error {}
export class NoGatewayKey extends SearchFailure {}

function unreadable(): never {
  throw new SearchFailure("Slack answered the mention search in a form the pager cannot read.");
}

function hitOf(block: string, fromPrivateSearch: boolean): Hit {
  const channel = /^Channel: (.*) \(ID: ([A-Z0-9]+)\)$/m.exec(block);
  const from = /^From: .*\(ID: ([A-Z0-9]+)\)(.*)$/m.exec(block);
  const ts = /^Message_ts: (\d+\.\d+)$/m.exec(block)?.[1];
  if (!channel || !from || !ts) unreadable();
  const [, label, id] = channel as unknown as [string, string, string];
  const named = label.startsWith("#");
  return { channel: id, ts, label: named ? label.slice(1) : "", author: from[1]!, bot: from[2]!.includes("[BOT]"), private: fromPrivateSearch || !named || !id.startsWith("C") };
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
  const headings = [...answer.results.matchAll(/^### (.*)$/gm)].map(([, heading]) => heading);
  const declared = Number(/^# Search Results for:.*\n\n## Messages \((\d+) results?\)\n/.exec(answer.results)?.[1] ?? 0);
  const stamps = answer.results.match(/^Message_ts: /gm)?.length ?? 0;
  if (!blocks.length && answer.results.replace(/^# Search Results for:.*\n/, "").trim() !== "No results found.") unreadable();
  if (headings.length !== declared || stamps !== declared || headings.some((heading, at) => heading !== `Result ${at + 1} of ${declared}`)) unreadable();
  const cursor = /cursor `([^`]+)`/.exec(answer.pagination_info)?.[1];
  if (!cursor && !answer.pagination_info.startsWith("End of results")) unreadable();
  return { hits: blocks.map((block) => hitOf(block, fromPrivateSearch)), ...(cursor ? { cursor } : {}) };
}

async function search(slack: Pick<Route, "call">, ownerId: string, after: number, kind: (typeof kinds)[number]): Promise<Hit[]> {
  const hits: Hit[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { text } = await slack.call(searchTool, {
      filters: `mentions:<@${ownerId}>`, channel_types: kind.types, after: String(after), sort: "timestamp", limit: 20,
      include_context: false, include_bots: false, ...(cursor ? { cursor } : {}),
    });
    const found = pageOf(text, kind.private);
    hits.push(...found.hits);
    if (!found.cursor) return hits;
    if (read.has(found.cursor)) throw new SearchFailure("Slack repeated a page of the mention search.");
    read.add(found.cursor);
    cursor = found.cursor;
  }
}

export async function searchMentions(open: SlackMcp, ownerId: string, after: number, ignoredUsers: string[]): Promise<Map<string, Found>> {
  const slack = await open();
  try {
    const found = new Map<string, Found>();
    for (const kind of kinds) {
      for (const { bot, ...hit } of await search(slack, ownerId, after, kind)) {
        if (bot || hit.author === ownerId || ignoredUsers.includes(hit.author)) continue;
        found.set(`${hit.channel}:${hit.ts}`, hit);
      }
    }
    return found;
  } finally {
    await slack.close();
  }
}

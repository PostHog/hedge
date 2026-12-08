import type { Route } from "../../mcp-gateway/lib/route.ts";

export type SlackMcp = () => Promise<Pick<Route, "call" | "close">>;
export type Found = { channel: string; ts: string; threadTs?: string; private: boolean; author: string; label: string; permalink: string };
type Hit = Found & { bot: boolean };
type Page = { hits: Hit[]; cursor?: string };

const searchTool = "slack_search_public_and_private";
const kinds = [{ types: "public_channel", private: false, only_my_channels: true }, { types: "private_channel,im,mpim", private: true, only_my_channels: false }] as const;
const fields: Array<[RegExp, "optional"?]> = [
  [/^Channel: (.*) \(ID: ([A-Z0-9]+)\)$/], [/^Participants: .*$/, "optional"], [/^From: .*\(ID: ([A-Z0-9]+)\)( {1,2}\[BOT\])? ?$/], [/^Time: .+$/],
  [/^Message_ts: (\d+\.\d+)$/], [/^Reply count: \d+$/, "optional"], [/^Permalink: \[link\]\((https:\/\/[^\s)]+)\)$/], [/^Text: ?.*$/],
];

export class SearchFailure extends Error {}
export class NoGatewayKey extends SearchFailure {}
export class StateNotSaved extends Error {}

export function saving<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    throw new StateNotSaved(`The pager could not save its state: ${(error as { code?: string })?.code ?? (error as Error)?.name ?? "an error"}`);
  }
}

function unreadable(): never {
  throw new SearchFailure("Slack answered the mention search in a form the pager cannot read.");
}

function hitOf(lines: string[], at: number, fromPrivateSearch: boolean): { hit: Hit; next: number } {
  const found: RegExpExecArray[] = [];
  for (const [pattern, optional] of fields) {
    const match = pattern.exec(lines[at] ?? "");
    if (match) at++;
    else if (!optional) unreadable();
    found.push(match!);
  }
  while (lines[at] === ">" || lines[at]?.startsWith("> ") || lines[at] === "") at++;
  if (lines[at++] !== "---") unreadable();
  while (lines[at] === "") at++;
  const [channel, , from, , stamp, , link] = found as [RegExpExecArray, unknown, RegExpExecArray, unknown, RegExpExecArray, unknown, RegExpExecArray];
  const [, label, id] = channel as unknown as [string, string, string];
  const ts = stamp[1]!;
  const threadTs = new URL(link[1]!).searchParams.get("thread_ts") ?? undefined;
  const named = label.startsWith("#");
  return {
    next: at,
    hit: { channel: id, ts, ...(threadTs && threadTs !== ts ? { threadTs } : {}), permalink: link[1]!, label: named ? label.slice(1) : "", author: from[1]!, bot: !!from[2], private: fromPrivateSearch || !named || !id.startsWith("C") },
  };
}

function pageOf(text: string, fromPrivateSearch: boolean): Page {
  let answer: { results?: unknown; pagination_info?: unknown };
  try {
    answer = JSON.parse(text);
  } catch {
    unreadable();
  }
  if (typeof answer.results !== "string" || typeof answer.pagination_info !== "string") unreadable();
  const lines = answer.results.split("\n");
  if (!lines[0]?.startsWith("# Search Results for:")) unreadable();
  const hits: Hit[] = [];
  let at = 1;
  if (lines.slice(1).join("\n").trim() !== "No results found.") {
    const declared = lines[1] === "" ? /^## Messages \((\d+) results?\)$/.exec(lines[2] ?? "")?.[1] : undefined;
    if (declared === undefined) unreadable();
    at = 3;
    for (let result = 1; result <= Number(declared); result++) {
      if (lines[at++] !== `### Result ${result} of ${declared}`) unreadable();
      const { hit, next } = hitOf(lines, at, fromPrivateSearch);
      hits.push(hit);
      at = next;
    }
    if (lines.slice(at).some((line) => line !== "")) unreadable();
  }
  const cursor = /cursor `([^`]+)`/.exec(answer.pagination_info)?.[1];
  if (!cursor && !answer.pagination_info.startsWith("End of results")) unreadable();
  return { hits, ...(cursor ? { cursor } : {}) };
}

export async function searchPages(slack: Pick<Route, "call">, args: Record<string, unknown>, fromPrivateSearch: boolean): Promise<Hit[]> {
  const hits: Hit[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const found = pageOf((await slack.call(searchTool, { ...args, ...(cursor ? { cursor } : {}) })).text, fromPrivateSearch);
    hits.push(...found.hits);
    if (!found.cursor) return hits;
    if (read.has(found.cursor)) throw new SearchFailure("Slack repeated a page of the mention search.");
    read.add(found.cursor);
    cursor = found.cursor;
  }
}

export async function searchMentions(slack: Pick<Route, "call">, ownerId: string, after: number, ignoredUsers: string[]): Promise<Map<string, Found>> {
  const found = new Map<string, Found>();
  const kept = (hits: Hit[]): Found[] => hits.filter((hit) => !hit.bot && hit.author !== ownerId && !ignoredUsers.includes(hit.author)).map(({ bot: _, ...hit }) => hit);
  for (const kind of kinds) {
    const args = { filters: `mentions:<@${ownerId}>`, channel_types: kind.types, after: String(after), sort: "timestamp", limit: 20, include_context: false, include_bots: false, ...(kind.only_my_channels ? { only_my_channels: true } : {}) };
    for (const hit of kept(await searchPages(slack, args, kind.private))) found.set(`${hit.channel}:${hit.ts}`, hit);
  }
  return found;
}

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "../../../src/files/private.ts";
import { SearchFailure, searchMentions, type Found, type SlackMcp } from "./pager-search.ts";

export type SocketMention = { channel: string; channelName: string; ts: string; private?: true };
export type ShadowDeps = {
  ownerId: string; ignoredUsers: string[]; stateDir: string; slackMcp: SlackMcp; now: () => number; log: (line: string) => void; keptFor: number;
  polling: (now: number) => boolean; ignored: (found: Found) => boolean; record: (entry: Record<string, unknown>) => void;
};

const pollEvery = 2 * 60_000;
const overlap = 300;
const coldStart = 900;

export function mentionShadow(deps: ShadowDeps) {
  const checkpointPath = join(deps.stateDir, "mention-pager-search.json");
  let startedAt = -Infinity;
  let running = false;

  const nextFrom = (): number | undefined => {
    try {
      return (JSON.parse(readFileSync(checkpointPath, "utf8")) as { nextFrom?: number }).nextFrom;
    } catch {
      return undefined;
    }
  };

  const keep = async (from: number) => {
    mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
    await writePrivateFile(checkpointPath, `${JSON.stringify({ nextFrom: from })}\n`);
  };

  function compare(after: number, until: number, searched: Found[], socket: SocketMention[]) {
    const kept = Math.max(after, (deps.now() - deps.keptFor) / 1000);
    const within = (ts: string) => Number(ts) >= kept && Number(ts) < until;
    const keyOf = (mention: { channel: string; ts: string }) => `${mention.channel}:${mention.ts}`;
    const left = new Set(searched.filter(deps.ignored).map((found) => found.channel));
    const named = new Set(searched.filter((found) => found.label).map((found) => found.channel));
    const searchedKeys = new Set(searched.map(keyOf));
    const comparable = (mention: SocketMention) => mention.channelName !== mention.channel || named.has(mention.channel) || searchedKeys.has(keyOf(mention));
    const fromSearch = new Map(searched.filter((found) => within(found.ts) && !left.has(found.channel)).map((found) => [keyOf(found), found.private]));
    const fromSocket = new Map(socket.filter((mention) => within(mention.ts) && !left.has(mention.channel) && comparable(mention)).map((mention) => [keyOf(mention), !!mention.private]));
    const counts = {
      socket: fromSocket.size,
      search: fromSearch.size,
      missedBySearch: [...fromSocket.keys()].filter((key) => !fromSearch.has(key)).length,
      extraInSearch: [...fromSearch.keys()].filter((key) => !fromSocket.has(key)).length,
      visibilityMismatch: [...fromSocket].filter(([key, hidden]) => fromSearch.has(key) && fromSearch.get(key) !== hidden).length,
    };
    deps.record({ kind: "shadow", after: kept, until, ...counts });
    deps.log(`mention pager: search shadow from ${kept} to ${until}: Socket Mode ${counts.socket}, search ${counts.search}, missed by search ${counts.missedBySearch}, extra in search ${counts.extraInSearch}, visibility mismatch ${counts.visibilityMismatch}`);
  }

  return async function poll(socket: () => SocketMention[]): Promise<void> {
    const now = deps.now();
    if (running || now - startedAt < pollEvery || !deps.polling(now)) return;
    running = true;
    startedAt = now;
    const nowSeconds = Math.floor(now / 1000);
    const saved = nextFrom();
    const after = Math.max(saved ?? nowSeconds - coldStart, Math.floor((now - deps.keptFor) / 1000));
    try {
      if (saved === undefined) await keep(after);
      const searched = await searchMentions(deps.slackMcp, deps.ownerId, after, deps.ignoredUsers).catch((error: unknown) => {
        throw error instanceof SearchFailure ? error : new SearchFailure("The mention search through the MCP gateway failed.");
      });
      compare(after, nowSeconds - overlap, [...searched.values()], socket());
      await keep(nowSeconds - overlap);
    } catch (error) {
      const reason = (error as Error).message;
      deps.record({ kind: "shadow-failed", after, error: reason });
      deps.log(`mention pager: search shadow failed: ${reason}`);
    } finally {
      running = false;
    }
  };
}

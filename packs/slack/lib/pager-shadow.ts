import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SearchFailure, searchMentions, type Found, type SlackMcp } from "./pager-search.ts";

export type SocketMention = { channel: string; ts: string; private?: true };
export type ShadowDeps = {
  ownerId: string; ignoredUsers: string[]; stateDir: string; slackMcp: SlackMcp; now: () => number; log: (line: string) => void;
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

  const keep = (from: number) => {
    mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(`${checkpointPath}.tmp`, `${JSON.stringify({ nextFrom: from })}\n`, { mode: 0o600 });
    renameSync(`${checkpointPath}.tmp`, checkpointPath);
  };

  function compare(after: number, until: number, searched: Found[], socket: SocketMention[]) {
    const within = (ts: string) => Number(ts) >= after && Number(ts) < until;
    const fromSearch = new Map(searched.filter((found) => within(found.ts) && !deps.ignored(found)).map((found) => [`${found.channel}:${found.ts}`, found.private]));
    const fromSocket = new Map(socket.filter((mention) => within(mention.ts)).map((mention) => [`${mention.channel}:${mention.ts}`, !!mention.private]));
    const counts = {
      socket: fromSocket.size,
      search: fromSearch.size,
      missedBySearch: [...fromSocket.keys()].filter((key) => !fromSearch.has(key)).length,
      extraInSearch: [...fromSearch.keys()].filter((key) => !fromSocket.has(key)).length,
      visibilityMismatch: [...fromSocket].filter(([key, hidden]) => fromSearch.has(key) && fromSearch.get(key) !== hidden).length,
    };
    deps.record({ kind: "shadow", after, until, ...counts });
    deps.log(`mention pager: search shadow from ${after} to ${until}: Socket Mode ${counts.socket}, search ${counts.search}, missed by search ${counts.missedBySearch}, extra in search ${counts.extraInSearch}, visibility mismatch ${counts.visibilityMismatch}`);
  }

  return async function poll(socket: () => SocketMention[]): Promise<void> {
    const now = deps.now();
    if (running || now - startedAt < pollEvery || !deps.polling(now)) return;
    running = true;
    startedAt = now;
    const nowSeconds = Math.floor(now / 1000);
    const after = nextFrom() ?? nowSeconds - coldStart;
    try {
      keep(after);
      const searched = await searchMentions(deps.slackMcp, deps.ownerId, after, deps.ignoredUsers);
      keep(nowSeconds - overlap);
      compare(after, nowSeconds - overlap, [...searched.values()], socket());
    } catch (error) {
      const reason = error instanceof SearchFailure ? error.message : "The mention search through the MCP gateway failed.";
      deps.record({ kind: "shadow-failed", after, error: reason });
      deps.log(`mention pager: search shadow failed: ${reason}`);
    } finally {
      running = false;
    }
  };
}

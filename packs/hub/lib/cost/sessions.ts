import { readSessions } from "../../../base/lib/cost-log.ts";
import type { ShellThread } from "../../../base/lib/t3/index.ts";
import { linkedPullRequests, readT3Threads } from "../../../pull-requests/lib/pr-owners.ts";
import type { Env } from "../coder.ts";

export type SessionsDeps = { home: string; env: Env; now(): number; print(text: string): void; warn(line: string): void };
type ThreadInfo = { parent?: string; prs: Array<{ url: string; state?: string }> };

export const sessionsUsage = "Usage: hedge cost sessions --since <time>";

function sinceOf(args: string[]): number {
  const since = args.length === 3 && args[1] === "--since" ? Date.parse(args[2]!) : Number.NaN;
  if (!Number.isFinite(since)) throw new Error(sessionsUsage);
  return since;
}

function infoOf(thread: ShellThread): ThreadInfo {
  const parent = thread.lineage?.parentThreadId ?? undefined;
  const prs = linkedPullRequests(thread).map((pr) => ({ url: pr.url, ...(pr.snapshot?.state ? { state: pr.snapshot.state } : {}) }));
  return { ...(parent ? { parent } : {}), prs };
}

export async function sessions(args: string[], deps: SessionsDeps): Promise<number> {
  const rows = readSessions(deps.home, deps.env, sinceOf(args), deps.now());
  const named = new Set(rows.flatMap((row) => (row.thread ? [row.thread] : [])));
  const known = named.size ? await readT3Threads(deps.home) : [];
  if (!known) deps.warn("hedge cost sessions: T3 did not answer, so the threads carry no parent or pull requests");
  const threads = known && Object.fromEntries(known.filter((thread) => named.has(thread.id)).map((thread) => [thread.id, infoOf(thread)]));
  deps.print(`${JSON.stringify({ sessions: rows, ...(threads ? { threads } : {}) })}\n`);
  return 0;
}

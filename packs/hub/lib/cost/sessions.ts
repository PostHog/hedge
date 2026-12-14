import { readSessions, type SessionRow } from "../../../base/lib/cost-log.ts";
import type { ShellThread } from "../../../base/lib/t3/index.ts";
import { linkedPullRequests, readT3Threads } from "../../../pull-requests/lib/pr-owners.ts";
import type { Env } from "../process.ts";

export type SessionsDeps = { home: string; env: Env; now(): number; print(text: string): void; warn(line: string): void };
export type PullRequestLink = { url: string; state?: string };
export type ThreadInfo = { parent?: string; prs: PullRequestLink[] };
export type SessionsAnswer = { sessions: SessionRow[]; threads?: Record<string, ThreadInfo> };

export const sessionsUsage = "Usage: hedge cost sessions --since <time>";
export const noT3Warning = "T3 did not answer, so the threads carry no parent or pull requests";

function sinceOf(args: string[]): number {
  const since = args.length === 3 && args[1] === "--since" ? Date.parse(args[2]!) : Number.NaN;
  if (!Number.isFinite(since)) throw new Error(sessionsUsage);
  return since;
}

function infoOf(thread: ShellThread): ThreadInfo {
  const parent = thread.lineage?.parentThreadId;
  const prs = linkedPullRequests(thread).flatMap((pr) => (typeof pr.url === "string" && pr.url ? [{ url: pr.url, ...(typeof pr.snapshot?.state === "string" ? { state: pr.snapshot.state } : {}) }] : []));
  return { ...(typeof parent === "string" && parent ? { parent } : {}), prs };
}

function withAncestors(threads: Map<string, ThreadInfo>, named: Set<string>): Set<string> {
  const kept = new Set<string>();
  for (const id of named) {
    for (let current: string | undefined = id; current && !kept.has(current) && threads.has(current); current = threads.get(current)!.parent) kept.add(current);
  }
  return kept;
}

async function threadsNamed(home: string, named: Set<string>): Promise<Record<string, ThreadInfo> | undefined> {
  if (!named.size) return {};
  try {
    const known = await readT3Threads(home);
    if (!known || known.some((thread) => typeof thread?.id !== "string")) return undefined;
    const threads = new Map(known.map((thread) => [thread.id, infoOf(thread)]));
    return Object.fromEntries([...withAncestors(threads, named)].map((id) => [id, threads.get(id)!]));
  } catch {
    return undefined;
  }
}

export async function sessionsAnswer(home: string, env: Env, since: number, now: number): Promise<SessionsAnswer> {
  const sessions = readSessions(home, env, since, now);
  const threads = await threadsNamed(home, new Set(sessions.flatMap((row) => (row.thread ? [row.thread] : []))));
  return { sessions, ...(threads ? { threads } : {}) };
}

export async function sessions(args: string[], deps: SessionsDeps): Promise<number> {
  const answer = await sessionsAnswer(deps.home, deps.env, sinceOf(args), deps.now());
  if (!answer.threads) deps.warn(`hedge cost sessions: ${noT3Warning}`);
  deps.print(`${JSON.stringify(answer)}\n`);
  return 0;
}

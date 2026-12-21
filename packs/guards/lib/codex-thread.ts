import { lineage, t3Threads, type ReadThreads } from "../../pull-requests/lib/mode.ts";
import type { Env } from "../../pull-requests/lib/decision-ledger.ts";
import { t3CliRunner, withT3Session, type ShellThread, type T3HttpClient } from "../../base/lib/t3/index.ts";

type HookSource = { home: string; env: Env; codexInput?: string; threads?: ReadThreads };
type Ref = { driver: string; nativeId: string; strength: string };
type ActiveThread = ShellThread & { activeProviderThreadId?: string | null };
type Projection = {
  thread: { id: string; activeProviderThreadId: string; providerInstanceId: string };
  providerThreads: { id: string; appThreadId: string; driver: string; status: string; providerInstanceId: string; nativeThreadRef: Ref | null }[];
  runs: { id: string; threadId: string; providerThreadId: string; activeAttemptId: string | null; status: string }[];
  providerTurns: { providerThreadId: string; runAttemptId: string | null; nativeThreadRef?: Ref; nativeTurnRef: Ref | null; status: string }[];
};

const strong = (ref: Ref | null, id: string) => ref?.driver === "codex" && ref.strength === "strong" && ref.nativeId === id;
const only = <T>(items: T[]) => items.length === 1 ? items[0] : undefined;

async function matches(client: T3HttpClient, shell: ActiveThread, session: string, turn: string) {
  const path = `/api/orchestration/threads/${encodeURIComponent(shell.id)}/bounded?deferWork=1&deferTurns=1&pruneOffWindowMessages=1&compactTurnItems=1&dedupeBodies=1&compactItemBodies=1&historyGap=1`;
  const { projection } = await client.get<{ projection: Projection }>(path);
  const { thread, providerThreads, runs, providerTurns } = projection;
  if (thread.id !== shell.id || thread.activeProviderThreadId !== shell.activeProviderThreadId || thread.providerInstanceId !== shell.providerInstanceId) return false;
  const provider = only(providerThreads.filter(p => p.id === thread.activeProviderThreadId));
  if (!provider || provider.appThreadId !== thread.id || provider.providerInstanceId !== thread.providerInstanceId || provider.driver !== "codex" || provider.status !== "active" || !strong(provider.nativeThreadRef, session)) return false;
  const run = only(runs.filter(r => r.id === shell.activeRunId));
  if (!run?.activeAttemptId || run.threadId !== thread.id || run.providerThreadId !== provider.id || run.status !== "running") return false;
  const active = only(providerTurns.filter(t => t.providerThreadId === provider.id && t.runAttemptId === run.activeAttemptId && t.status === "running"));
  return active && strong(active.nativeTurnRef, turn) && (active.nativeThreadRef === undefined || strong(active.nativeThreadRef, session));
}

async function codexThread(home: string, input: string) {
  const { session_id: session, turn_id: turn, hook_event_name, agent_id } = JSON.parse(input);
  if (hook_event_name !== "PreToolUse" || agent_id != null || typeof session !== "string" || !session.trim() || typeof turn !== "string" || !turn.trim()) return;
  const timeoutMs = 5_000;
  return withT3Session(async client => {
    const { threads } = await client.get<{ threads: ActiveThread[] }>("/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
    const running = threads.filter(t => t.status === "running" && t.activeRunId && t.activeProviderThreadId && !t.archivedAt && !t.deletedAt);
    const found = await Promise.all(running.map(async t => await matches(client, t, session, turn) ? t.id : undefined));
    const id = only(found.filter(Boolean));
    if (id && threads.filter(t => t.id === id).length === 1) return { id, threads };
  }, { home, ttl: "1m", timeoutMs, runCli: t3CliRunner({ timeoutMs }) });
}

export async function hookThread<T extends HookSource>(where: T): Promise<T & HookSource> {
  if (!where.codexInput) return where;
  const current = await codexThread(where.home, where.codexInput);
  const supplied = where.env.T3CODE_THREAD_ID;
  if (!current || (supplied && supplied !== current.id)) throw new Error("Cannot match the Codex session and turn to one active T3 thread");
  const threads: ReadThreads = async thread => {
    if (thread) {
      try { lineage(current.threads, thread); return current.threads; } catch {}
    }
    return t3Threads(where.home)(thread);
  };
  return { ...where, threads, env: { ...where.env, T3CODE_THREAD_ID: current.id } };
}

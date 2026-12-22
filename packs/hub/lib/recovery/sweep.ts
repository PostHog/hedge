import { listLocalThreads, recoveryScopes, sendContinue, withT3Session, type ContinueMessage, type StoppedThread, type T3HttpClient, type T3SessionOptions } from "../../../base/lib/t3/index.ts";
import { currentAvailability, type Availability, type ProvidersContext, type Provider } from "./availability.ts";
import { alertOutages, readOutages, saveOutages } from "./outage.ts";
import { startRefused, sweepRefusedStarts, type StartContext } from "./refused-start.ts";
import type { Tries } from "./tries.ts";
import { startRoom } from "../../../base/lib/disk.ts";
import { isQuotaError } from "../../../base/lib/quota.ts";

export type RecoverContext = ProvidersContext & Partial<Pick<StartContext, "room">> & { session?: T3SessionOptions };

const providerOf: Record<string, Provider> = { claudeAgent: "claude", codex: "codex" };
export const maxOutageTries = 4;
const firstOutageWaitMs = 5 * 60_000;
const outageError = /\bapi_error_5\d\d\b|\b(?:500|502|503|504|529)\b|auth_unavailable|provider_unavailable|overloaded|high demand/i;
const connectionCode = /^(?:responseStreamDisconnected|responseStreamConnectionFailed|httpConnectionFailed|provider\.connection_error|claude_request_unanswered)$/;
const connectionError = /connection error|unable to connect to api(?!:)|connection (?:refused|reset|closed|dropped)|\bECONN(?:REFUSED|RESET|ABORTED)\b|\bETIMEDOUT\b|\bEPIPE\b|socket hang up|request timed out|stream disconnected|error sending request|fetch failed/i;
const claudeConnectionResult = /^API Error: (?:Connection (?:error|dropped|refused|closed before the response finished)|Request timed out|Unable to connect to API(?!:))/;
const refusal = /authentication_failed|\b40[13]\b|unauthori[sz]ed|forbidden|invalid (?:x-)?api.key|login required|billing_error|account_on_hold|oauth_org_not_allowed|verification_required|cloud_credential_error/i;

type Sweep = { client: T3HttpClient; context: RecoverContext; availability: () => Promise<Availability>; failed: boolean };

export async function recoverCommand(args: string[], context: RecoverContext): Promise<number> {
  if (args.length) return context.print("Usage: hedge recover"), 2;
  const failed = await withT3Session(async (client) => {
    const now = context.now();
    const threads = await listLocalThreads(client);
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    let report: Promise<Availability> | undefined;
    const sweep: Sweep = { client, context, availability: () => (report ??= currentAvailability(context)), failed: false };
    for (const thread of threads.filter((candidate) => stoppedOnLimit(candidate, now, byId))) await continueLimited(sweep, thread);
    await sweepOutages(sweep, threads, now, byId);
    await sweepStarts(sweep, refusedIn(threads, now), now);
    return sweep.failed;
  }, { ...context.session, scopes: recoveryScopes });
  return failed ? 1 : 0;
}

async function continueLimited(sweep: Sweep, thread: StoppedThread) {
  const provider = await availableProvider(sweep, thread);
  if (!provider) return;
  const sent = await send(sweep, thread, { threadId: thread.id, runId: thread.latestRunId!, commandId: `hedge-limit-resume:${thread.id}:${thread.latestRunId}`, continuesRun: thread.lastErrorClass === "usage_limit" });
  if (sent) sweep.context.print(`${label(thread)}: continued after a usage limit; ${provider} is available.`);
}

function refusedIn(threads: StoppedThread[], now: number): StoppedThread[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  return threads.filter((thread) => startRefused(thread) && !held(thread, now, byId));
}

async function sweepStarts(sweep: Sweep, refused: StoppedThread[], now: number) {
  const { home, env, print, room = startRoom(home, env) } = sweep.context;
  const stillRefused = async () => refusedIn(await listLocalThreads(sweep.client), now);
  try {
    if (!(await sweepRefusedStarts(sweep.client, refused, { home, env, print, room, stillRefused, now }))) sweep.failed = true;
  } catch (error) {
    print(`Could not check for refused scheduled starts: ${(error as Error).message}`);
    sweep.failed = true;
  }
}

async function sweepOutages(sweep: Sweep, threads: StoppedThread[], now: number, byId: Map<string, StoppedThread>) {
  const { home } = sweep.context;
  const saved = readOutages(home);
  const next: Record<string, Tries> = {};
  const ranOut: StoppedThread[] = [];
  for (const thread of threads) {
    const entry = saved[thread.id];
    if (entry && held(thread, now, byId) && (thread.activeRunId || thread.status === "failed")) next[thread.id] = entry;
    if (!stoppedByOutage(thread, now, byId)) continue;
    const kept: Tries = entry ?? { tries: 0 };
    next[thread.id] = kept;
    if (kept.tries >= maxOutageTries) {
      if (!kept.alerted) ranOut.push(thread);
      continue;
    }
    const waitFrom = Math.max(Date.parse(thread.latestRunCompletedAt ?? "") || 0, Date.parse(kept.triedAt ?? "") || 0);
    if (now < waitFrom + firstOutageWaitMs * 2 ** kept.tries || !(await availableProvider(sweep, thread))) continue;
    const tries = kept.tries + 1;
    if (!(await send(sweep, thread, { threadId: thread.id, runId: thread.latestRunId!, commandId: `hedge-outage-resume:${thread.id}:${thread.latestRunId}:${tries}`, continuesRun: false }))) continue;
    next[thread.id] = { tries, triedAt: new Date(now).toISOString() };
    sweep.context.print(`${label(thread)}: retried after a provider error, try ${tries} of ${maxOutageTries}.`);
  }
  if (ranOut.length) {
    const started = await alertOutages(ranOut.map((thread) => ({ name: label(thread), error: thread.lastError ?? thread.lastErrorCode ?? "provider error" })), sweep.context.env);
    if (started) for (const thread of ranOut) next[thread.id] = { ...next[thread.id]!, alerted: true };
    sweep.context.print(started ? `Started an alert thread for ${ranOut.length} threads out of tries.` : "Could not start the alert thread; the next sweep tries again.");
    if (!started) sweep.failed = true;
  }
  await saveOutages(home, next);
}

async function availableProvider(sweep: Sweep, thread: StoppedThread): Promise<Provider | undefined> {
  const provider = providerOf[thread.modelSelection.instanceId]!;
  const status = (await sweep.availability()).providers[provider];
  if (status === "available") return provider;
  sweep.context.print(`${label(thread)}: waits for ${provider}, which is ${status}.`);
}

async function send(sweep: Sweep, thread: StoppedThread, message: ContinueMessage): Promise<boolean> {
  try {
    await sendContinue(sweep.client, message);
    return true;
  } catch (error) {
    sweep.context.print(`${label(thread)}: could not send a continue message: ${(error as Error).message}`);
    sweep.failed = true;
    return false;
  }
}

const label = (thread: StoppedThread) => `${thread.title ?? "Untitled thread"} (${thread.id})`;

function stoppedByError(thread: StoppedThread, now: number, byId?: Map<string, StoppedThread>): boolean {
  if (thread.status !== "failed" || !thread.latestRunId || thread.latestRunStopRequested) return false;
  if (!providerOf[thread.modelSelection.instanceId] || thread.providerInstanceId !== thread.modelSelection.instanceId) return false;
  return !held(thread, now, byId);
}

export function stoppedOnLimit(thread: StoppedThread, now: number, byId?: Map<string, StoppedThread>): boolean {
  return stoppedByError(thread, now, byId) && thread.limitRecovery?.autoResume !== false && usageLimited(thread);
}

export function stoppedByOutage(thread: StoppedThread, now: number, byId?: Map<string, StoppedThread>): boolean {
  if (!stoppedByError(thread, now, byId) || (thread.lastErrorClass !== "provider_error" && thread.lastErrorClass !== "transport_error")) return false;
  if (usageLimited(thread)) return false;
  const text = errorText(thread);
  return outageError.test(text) || (lostConnection(thread) && !refusal.test(text));
}

function lostConnection(thread: StoppedThread): boolean {
  const error = (thread.lastError ?? "").trim();
  if (thread.lastErrorClass === "provider_error") return claudeConnectionResult.test(error);
  return connectionCode.test(thread.lastErrorCode ?? "") || connectionError.test(error);
}

const errorText = (thread: StoppedThread) => `${thread.lastErrorCode ?? ""} ${thread.lastError ?? ""}`;

export function usageLimited(thread: StoppedThread): boolean {
  if (thread.lastErrorClass === "usage_limit") return true;
  if (thread.lastErrorClass !== "provider_error" && thread.lastErrorClass !== "transport_error") return false;
  return isQuotaError(errorText(thread));
}

const maxParentDepth = 64;

function heldSubagent(thread: StoppedThread, byId?: Map<string, StoppedThread>): boolean {
  if (thread.lineage?.relationshipToParent !== "subagent") return false;
  if (thread.creationSource === "provider") return true;
  let current = thread;
  const seen = new Set<string>([thread.id]);
  for (let steps = 0; steps < maxParentDepth; steps++) {
    const parentId = current.lineage?.parentThreadId;
    if (!parentId || seen.has(parentId)) return true;
    seen.add(parentId);
    const parent = byId?.get(parentId);
    if (!parent || parent.archivedAt || parent.deletedAt || parent.settledAt || parent.settledOverride === "settled") return true;
    if (parent.lineage?.relationshipToParent !== "subagent") return false;
    current = parent;
  }
  return true;
}

export function held(thread: StoppedThread, now: number, byId?: Map<string, StoppedThread>): boolean {
  return Boolean(thread.archivedAt || thread.deletedAt || thread.activeRunId || thread.pendingRuntimeRequest
    || thread.settledAt || thread.settledOverride === "settled"
    || (thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now)
    || heldSubagent(thread, byId));
}

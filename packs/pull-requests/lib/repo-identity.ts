import { fold, isUsers, keptOpenSince, live, prRef, refText, type DecisionState, type Ledger, type LedgerEvent, type PrRef } from "./decision-ledger.ts";
import { newestRepoGrants, stricter, threadMode } from "./mode.ts";

export type RepoId = (repository: string) => Promise<number | undefined>;
export type Head = { pr: number; head: string };
type Run = (command: string[]) => { code: number; stdout: string };

const lower = (name: string) => name.toLowerCase();
const refOf = (text: string) => { try { return prRef(text); } catch { return undefined; } };
const repoName = /^[A-Za-z0-9][\w.-]*\/(?!\.+$)[\w.-]+$/;

export const agentGap = (decision: DecisionState) => live(decision) && decision.mark === "🤖" && decision.class === "proof-gap" && decision.effect !== "keep-owed";
const keepsOwed = (decision: DecisionState) => live(decision) && isUsers(decision) && decision.class === "proof-gap" && decision.effect === "keep-owed";
const holdsMerge = (decision: DecisionState) => agentGap(decision) || keepsOwed(decision) || keptOpenSince(decision) !== undefined;

export function onceEach(read: RepoId): RepoId {
  const reads = new Map<string, Promise<number | undefined>>();
  return (repository) => {
    const key = lower(repository);
    if (!reads.has(key)) reads.set(key, read(repository));
    return reads.get(key)!;
  };
}

export function apiAnswer(answer: string, code: number, path: string): unknown {
  const status = Number(answer.match(/^HTTP\/[\d.]+ (\d{3})/)?.[1] ?? 0);
  if (status === 404) return undefined;
  if (code !== 0 || status !== 200) throw new Error(`GitHub answered ${status || `exit ${code}`} for ${path}`);
  return JSON.parse(answer.slice(answer.search(/\r?\n\r?\n/)).trim());
}

export function repoIdIn(answer: string, code: number, path: string): number | undefined {
  const body = apiAnswer(answer, code, path) as { id?: unknown } | undefined;
  if (body === undefined) return undefined;
  if (typeof body.id !== "number") throw new Error(`GitHub gave no repository id for ${path}`);
  return body.id;
}

export const repoIdThrough = (run: Run): RepoId => async (repository) => {
  const path = `repos/${repository}`;
  const { code, stdout } = run(["gh", "api", "-i", path]);
  return repoIdIn(stdout, code, path);
};

async function namesOfRepository(repository: string, names: Set<string>, repoId: RepoId): Promise<Set<string>> {
  if (!names.size) return names;
  const [id, ...ids] = await Promise.all([repository, ...names].map(repoId));
  return new Set([...names].filter((_, index) => id !== undefined && ids[index] === id));
}

function otherNames(decisions: DecisionState[], repository: string, prs: number[]) {
  const names = new Set<string>();
  for (const decision of decisions) {
    for (const ref of decision.scope.prs.flatMap((text) => refOf(text) ?? [])) {
      if (lower(ref.repository) !== lower(repository) && repoName.test(ref.repository) && prs.includes(ref.pr)) names.add(lower(ref.repository));
    }
  }
  return names;
}

const renamedScope = (event: Extract<LedgerEvent, { type: "decide" }>, same: Set<string>, repository: string): LedgerEvent => ({
  ...event,
  decision: { ...event.decision, scope: { ...event.decision.scope, prs: event.decision.scope.prs.map((text) => { const ref = refOf(text); return ref && same.has(lower(ref.repository)) ? refText({ repository, pr: ref.pr }) : text; }) } },
});

export async function followHolds(events: LedgerEvent[], repository: string, heads: Head[], repoId: RepoId): Promise<LedgerEvent[]> {
  const holding = fold(events).filter(holdsMerge);
  const holdIds = new Set(holding.map((decision) => decision.id));
  const mode = threadMode(undefined, { events }).of(repository).mode;
  const otherName = (name: string) => lower(name) !== lower(repository) && repoName.test(name);
  const restricting = new Set(newestRepoGrants(events).filter((grant) => otherName(grant.repo) && grant.mode !== mode && stricter(grant.mode, mode) === grant.mode).map((grant) => lower(grant.repo)));
  const failedAtHead = (event: LedgerEvent) => event.type === "gate" && !event.passed && otherName(event.repository) && heads.some(({ pr, head }) => event.pr === pr && event.commit === head);
  const failing = events.flatMap((event) => event.type === "gate" && failedAtHead(event) ? [lower(event.repository)] : []);
  const same = await namesOfRepository(repository, new Set([...otherNames(holding, repository, heads.map(({ pr }) => pr)), ...restricting, ...failing]), repoId);
  if (!same.size) return events;
  return events.map((event) => {
    if (event.type === "decide" && holdIds.has(event.decision.id)) return renamedScope(event, same, repository);
    if (event.type === "mode" && "repo" in event && restricting.has(lower(event.repo)) && same.has(lower(event.repo))) return { ...event, repo: repository };
    if (event.type === "gate" && failedAtHead(event) && same.has(lower(event.repository))) return { ...event, repository };
    return event;
  });
}

export async function followKeptOwed(events: LedgerEvent[], ref: PrRef, repoId: RepoId): Promise<LedgerEvent[]> {
  const kept = fold(events).filter(keepsOwed);
  const keptIds = new Set(kept.map((decision) => decision.id));
  const same = await namesOfRepository(ref.repository, otherNames(kept, ref.repository, [ref.pr]), repoId);
  if (!same.size) return events;
  return events.map((event) => event.type === "decide" && keptIds.has(event.decision.id) ? renamedScope(event, same, ref.repository) : event);
}

export async function seenUnderOtherNames(decisions: DecisionState[], ref: PrRef, repoId: RepoId): Promise<string[]> {
  const agents = decisions.filter((decision) => decision.mark === "🤖" && decision.class === "proof-gap");
  const same = await namesOfRepository(ref.repository, otherNames(agents, ref.repository, [ref.pr]), repoId).catch(() => new Set<string>());
  return agents.filter((decision) => decision.scope.prs.some((text) => { const other = refOf(text); return other !== undefined && other.pr === ref.pr && same.has(lower(other.repository)); })).map((decision) => decision.id);
}

export const keptOwedLedger = (ledger: Ledger, ref: PrRef, repoId: RepoId): Ledger => ({ read: async () => followKeptOwed(await ledger.read(), ref, repoId), append: (...events) => ledger.append(...events) });

import { fold, isUsers, keptOpenSince, live, prRef, refText, type DecisionState, type Ledger, type LedgerEvent } from "./decision-ledger.ts";
import { newestRepoGrants, stricter, threadMode } from "./mode.ts";

export type RepoId = (repository: string) => Promise<number | undefined>;
export type Layer = { repository: string; pr: number; head?: string };
type Run = (command: string[]) => { code: number; stdout: string };

const lower = (name: string) => name.toLowerCase();
const refOf = (text: string) => { try { return prRef(text); } catch { return undefined; } };
const repoName = /^[A-Za-z0-9][\w.-]*\/(?!\.+$)[\w.-]+$/;

export const agentGap = (decision: DecisionState) => live(decision) && decision.mark === "🤖" && decision.class === "proof-gap" && decision.effect !== "keep-owed";
const keepsOwed = (decision: DecisionState) => live(decision) && isUsers(decision) && decision.class === "proof-gap" && decision.effect === "keep-owed";
const holds = (decision: DecisionState) => agentGap(decision) || keepsOwed(decision) || keptOpenSince(decision) !== undefined;

export function onceEach(read: RepoId): RepoId {
  const reads = new Map<string, Promise<number | undefined>>();
  return (repository) => {
    const key = lower(repository);
    if (!reads.has(key)) reads.set(key, read(repository));
    return reads.get(key)!;
  };
}

/** GitHub's answer to `gh api -i repos/<name>`: the repository's id, undefined when no repository this login can read has that name, and a throw for every other answer. A renamed repository keeps its id and answers its old name through a redirect. */
export function repoIdIn(answer: string, code: number, path: string): number | undefined {
  const status = Number(answer.match(/^HTTP\/[\d.]+ (\d{3})/)?.[1] ?? 0);
  if (status === 404) return undefined;
  if (code !== 0 || status !== 200) throw new Error(`GitHub answered ${status || `exit ${code}`} for ${path}`);
  const id = (JSON.parse(answer.slice(answer.search(/\r?\n\r?\n/)).trim()) as { id?: unknown }).id;
  if (typeof id !== "number") throw new Error(`GitHub gave no repository id for ${path}`);
  return id;
}

export const repoIdThrough = (run: Run): RepoId => async (repository) => {
  const path = `repos/${repository}`;
  const { code, stdout } = run(["gh", "api", "-i", path]);
  return repoIdIn(stdout, code, path);
};

/** The ledger with every record that holds a layer under another name of its repository renamed to the layer's name: a hold, a person's keep-owed and a gate result at the layer's head that name the layer's PR number, and a repository grant stricter than the one the layer's own name gets. A wider grant under another name never carries over. Throws when GitHub cannot answer, so the caller refuses. */
export async function followRenames(events: LedgerEvent[], layers: Layer[], repoId: RepoId): Promise<LedgerEvent[]> {
  const repositories = [...new Map(layers.map(({ repository }) => [lower(repository), repository])).values()];
  const known = new Set(repositories.map(lower));
  const other = (name: string) => !known.has(lower(name)) && repoName.test(name);
  const holding = new Set(fold(events).filter(holds).map((decision) => decision.id));
  const names = new Set<string>();
  for (const event of events) {
    if (event.type === "decide" && holding.has(event.decision.id)) {
      for (const { repository, pr } of event.decision.scope.prs.flatMap((text) => refOf(text) ?? [])) if (other(repository) && layers.some((layer) => layer.pr === pr)) names.add(lower(repository));
    }
    if (event.type === "gate" && other(event.repository) && layers.some(({ pr, head }) => pr === event.pr && head === event.commit)) names.add(lower(event.repository));
  }
  const modes = threadMode(undefined, { events });
  const restricting = new Set<string>();
  for (const grant of newestRepoGrants(events)) {
    if (!other(grant.repo)) continue;
    if (repositories.some((repository) => { const mode = modes.of(repository).mode; return mode !== grant.mode && stricter(grant.mode, mode) === grant.mode; })) restricting.add(lower(grant.repo));
  }
  for (const name of restricting) names.add(name);
  if (!names.size) return events;
  const [ids, found] = await Promise.all([Promise.all(repositories.map(repoId)), Promise.all([...names].map(async (name) => [name, await repoId(name)] as const))]);
  const byId = new Map(ids.flatMap((id, index) => id === undefined ? [] : [[id, repositories[index]!] as const]));
  const renamed = new Map(found.flatMap(([name, id]) => id !== undefined && byId.has(id) ? [[name, byId.get(id)!] as const] : []));
  if (!renamed.size) return events;
  const to = (name: string) => renamed.get(lower(name));
  const rename = (text: string) => { const ref = refOf(text); const name = ref && to(ref.repository); return ref && name ? refText({ repository: name, pr: ref.pr }) : text; };
  return events.map((event) => {
    if (event.type === "decide" && holding.has(event.decision.id)) return { ...event, decision: { ...event.decision, scope: { ...event.decision.scope, prs: event.decision.scope.prs.map(rename) } } };
    if (event.type === "gate" && to(event.repository) && layers.some(({ pr, head }) => pr === event.pr && head === event.commit)) return { ...event, repository: to(event.repository)! };
    if (event.type === "mode" && "repo" in event && restricting.has(lower(event.repo)) && to(event.repo)) return { ...event, repo: to(event.repo)! };
    return event;
  });
}

/** The ledger as `followRenames` reads it for one PR: what the gate weighs. A GitHub failure makes it unreadable, and an unreadable ledger accepts no gap. */
export const followedLedger = (ledger: Ledger, layer: Layer, repoId: RepoId): Ledger => ({ read: async () => followRenames(await ledger.read(), [layer], repoId), append: (...events) => ledger.append(...events) });

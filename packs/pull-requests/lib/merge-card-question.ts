import { cardLabel, choseOption, mergeCardIn, storedCard } from "./pr-card.ts";
import { t3ThreadWords, type ThreadWord, type ThreadWords } from "./proof-answers.ts";
import { typedMergeWord, type LinkedPr, type PrFacts, type TypedAnswer, type TypedIO } from "./typed-word.ts";
import { fold, gateEngineVersion, gateOverride, isScope, keepOpenChoice, keptOpen as keepsOpen, latestHold, live, mergeCardChoice, mergeCardCondition, mergeCardQuestion, prRef, refText, sameThread, type DecisionState, type Env, type LedgerEvent, type PrRef } from "./decision-ledger.ts";
import { isTextList, latestGateResult, type GateResult } from "./proof.ts";
import { grantFor, grantOf, noGrant, rememberingThreads, startedFromSlack, threadMode, threadModeOf, type Mode, type ReadThreads, type ResolvedMode, type ThreadMode } from "./mode.ts";
import { normalized } from "./proof-answers.ts";
import { answeredCap, matchThread } from "../../base/lib/t3/index.ts";

export type Pull = { head: string; base: string; defaultBranch: string; open: boolean; author?: string; labels?: string[]; branch?: string; repository?: string; bot?: boolean; createdAt?: string; closedAt?: string };
export type Grants = { own?: Mode; granted?: Mode; repository: ResolvedMode };
export type GateIO = {
  pull: (repository: string, pr: number) => Promise<Pull | undefined>;
  pullFor: (repository: string, branch: string) => Promise<number | undefined>;
  isIssue: (repository: string, number: number) => Promise<boolean>;
  ledger: () => Promise<LedgerEvent[]>;
  mode?: (repository: string, events: LedgerEvent[]) => Promise<Mode>;
  grants?: (repository: string, events: LedgerEvent[]) => Promise<Grants>;
  login?: () => Promise<string | undefined>;
  words?: () => Promise<ThreadWord[]>;
  fromSlack?: () => Promise<boolean>;
  wordRepos?: string[];
  thread?: string;
} & Omit<TypedIO, "pull">;

export type Layer = { repository: string; pr: number; head: string; base: string };
export type HeldLayer = { layer: Layer; gaps: string[]; queueOnly?: true };
type StackTop = { repository: string; pr: number; via: string };
const stackDepth = 12;

export async function layersOf(target: StackTop, io: GateIO): Promise<Layer[]> {
  const layers: Layer[] = [];
  const seen = new Set<number>();
  let pr: number | undefined = target.pr;
  while (pr !== undefined) {
    if (seen.has(pr)) throw new Error(`the stack below ${target.repository}#${target.pr} loops back to #${pr}`);
    if (seen.size === stackDepth) throw new Error(`the stack below ${target.repository}#${target.pr} is deeper than ${stackDepth} PRs`);
    seen.add(pr);
    const pull = await io.pull(target.repository, pr);
    if (!pull) {
      if (seen.size === 1 && target.via.includes("comment") && await io.isIssue(target.repository, pr)) return [];
      throw new Error(`cannot read ${target.repository}#${pr} on GitHub`);
    }
    if (pull.open) layers.push({ repository: target.repository, pr, head: pull.head, base: pull.base });
    pr = pull.base === pull.defaultBranch ? undefined : await io.pullFor(target.repository, pull.base);
  }
  return layers;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function sharedResults(events: LedgerEvent[], layer: Layer): GateResult[] {
  return events.flatMap((event) => event.type === "gate" && sameRepo(event.repository, layer.repository) && event.pr === layer.pr && event.commit === layer.head
    ? [{ passed: event.passed && event.engineVersion === gateEngineVersion && event.base === layer.base, at: Date.parse(event.at), ...event.onEnd === true ? { onEnd: true as const } : {}, ...isTextList(event.agentGaps) ? { agentGaps: event.agentGaps } : {}, ...isTextList(event.seenGaps) ? { seenGaps: event.seenGaps } : {}, ...isTextList(event.gapCard) ? { gapCard: event.gapCard } : {} }] : []);
}

export function latestPassed(results: GateResult[], decidesAllNow: boolean) {
  const latest = latestGateResult(results);
  return latest?.passed === true && (!latest.onEnd || decidesAllNow);
}

const namesLayer = (decision: DecisionState, layer: Layer) => decision.scope.prs.some((ref) => sameRepo(ref.replace(/#\d+$/, ""), layer.repository) && ref.endsWith(`#${layer.pr}`));
const usersMergeAt = (decision: DecisionState, layer: Layer) => live(decision) && decision.class === "merge" && decision.mark === "👤" && namesLayer(decision, layer);
const overrideAt = (decision: DecisionState, layer: Layer) => usersMergeAt(decision, layer) && decision.scope.kinds?.includes(gateOverride) === true && decision.scope.condition?.startsWith(`${layer.head}:`) === true;
const chosen = (answer: string) => normalized(answer.replace(/^\d{4}-\d{2}-\d{2}\s+/, ""));
const choseMerge = (decision: DecisionState, layer: Layer) => isMergeCard(decision.question, layer, layer.head) && !keepsOpen(decision.answer)
  && choseOption(mergeCardChoice, chosen(decision.answer));
const askedIn = (decision: DecisionState, thread: string | undefined) => thread === undefined || sameThread(decision.where.thread, thread);
const mergeCardAt = (decision: DecisionState, layer: Layer) => usersMergeAt(decision, layer) && decision.scope.condition === mergeCardCondition(layer.head) && choseMerge(decision, layer);
const mergeWordAt = (decision: DecisionState, layer: Layer, thread: string | undefined) => overrideAt(decision, layer) || (mergeCardAt(decision, layer) && askedIn(decision, thread));

export function overrideIn(decisions: DecisionState[], layer: Layer): boolean {
  return decisions.some((decision) => overrideAt(decision, layer));
}

export const agentGap = (decision: DecisionState) => live(decision) && decision.mark === "🤖" && decision.class === "proof-gap" && decision.effect !== "keep-owed";
export const inRepository = (decision: DecisionState, repository: string) => decision.scope.prs.some((ref) => sameRepo(prRef(ref).repository, repository));

function agentGapsAt(results: GateResult[], decisions: DecisionState[], layer: Layer): string[] {
  const latest = latestGateResult(results);
  const counted = latest?.passed && latest.agentGaps ? latest : undefined;
  const unseen = decisions.filter((decision) => agentGap(decision) && namesLayer(decision, layer) && !counted?.seenGaps?.includes(decision.id));
  return [...new Set([...counted?.agentGaps ?? [], ...unseen.map((decision) => decision.id)])];
}

export const isMergeCard = (question: string, ref: PrRef, head: string) => storedCard(question, ref)?.head === head.toLowerCase();

export function mergeCardOf(question: string, ref: PrRef, head: string) {
  const card = mergeCardIn(question, ref);
  if (card?.head !== head.toLowerCase()) return undefined;
  const ids = card.held.map((item) => item.split(" ")[0]);
  return new Set(ids).size === ids.length && new Set(card.gapKinds).size === card.gapKinds.length && fits(mergePrompt(ref, head, card.held, card.gapRefs)) ? card : undefined;
}

const gapsSuffix = (gapRefs: string[]) => gapRefs.length ? ` It accepts the ${gapRefs.join(" and ")} gap${gapRefs.length === 1 ? "" : "s"}.` : "";
export const mergePrompt = (ref: PrRef, head: string, held: string[] = [], gapRefs: string[] = []) =>
  mergeCardQuestion(ref, head, held, cardLabel(ref)) + gapsSuffix(gapRefs);

const kindsOf = (decisions: DecisionState[], id: string) => decisions.find((decision) => decision.id === id)?.scope.kinds ?? [];
export const heldName = (decisions: DecisionState[], id: string) => kindsOf(decisions, id).length ? `${id} for ${kindsOf(decisions, id).join("/")}` : id;
const cardNames = (decisions: DecisionState[], id: string, decision: DecisionState, layer: Layer) => storedCard(decision.question, layer)?.held.includes(heldName(decisions, id).toLowerCase()) === true;

export const heldGaps = (results: GateResult[], decisions: DecisionState[], layer: Layer, thread: string | undefined) => decisions.some((decision) => overrideAt(decision, layer)) ? []
  : agentGapsAt(results, decisions, layer).filter((id) => !decisions.some((decision) => mergeWordAt(decision, layer, thread) && cardNames(decisions, id, decision, layer)));

export const isDream = (pull: Pull) => /^(?:dream|deep)\//.test(pull.branch ?? "") || (pull.labels ?? []).some((label) => /^(?:dream|deep-dream)$/i.test(label));

export function keptOpen(decisions: DecisionState[], layer: Layer, thread: string | undefined) {
  const hold = latestHold(decisions, layer);
  return hold && !decisions.some((decision) => mergeCardAt(decision, layer) && askedIn(decision, thread) && Date.parse(decision.at) > hold.since) ? hold.id : undefined;
}

export type AnswerNeed =
  | { card: false }
  | { card: true; why: "unread-hold"; hold: string }
  | { card: true; why: "kept"; hold: string }
  | { card: true; why: "unanswered" };

function unanswered(decisions: DecisionState[], layer: Layer, counts: (decision: DecisionState) => boolean): AnswerNeed {
  const hold = latestHold(decisions, layer);
  if (decisions.some((decision) => counts(decision) && Date.parse(decision.at) > (hold?.since ?? -Infinity))) return { card: false };
  if (!hold) return { card: true, why: "unanswered" };
  return { card: true, why: hold.since === Infinity ? "unread-hold" : "kept", hold: hold.id };
}

export const isListed = (repository: string, io: GateIO) => isExempt(repository, io.wordRepos ?? []);

export const answerNeed = (decisions: DecisionState[], layer: Layer, thread: string | undefined): AnswerNeed =>
  unanswered(decisions, layer, (decision) => overrideAt(decision, layer) || (thread !== undefined && mergeCardAt(decision, layer) && askedIn(decision, thread)));

export const cardNeed = (decisions: DecisionState[], layer: Layer, thread: string | undefined) => unanswered(decisions, layer, (decision) => mergeCardAt(decision, layer) && askedIn(decision, thread));

export async function byOther(pull: Pull, io: GateIO): Promise<boolean> {
  if (pull.bot || !pull.author) return true;
  const login = await io.login?.().catch(() => undefined);
  return login?.toLowerCase() !== pull.author.toLowerCase();
}

export type Seen = { events: LedgerEvent[]; decisions: DecisionState[] };

async function typedFor(layer: Layer, io: GateIO, { events, decisions }: Seen, mustName: boolean): Promise<TypedAnswer> {
  if (!io.thread || await io.fromSlack?.().catch(() => true)) return { counts: false };
  const results = sharedResults(events, layer);
  const at = { mustName, unseenGaps: heldGaps(results, decisions, layer, io.thread).length > 0, heldSince: latestHold(decisions, layer)?.since };
  return typedMergeWord(layer, io, at).catch((error: Error) => ({ counts: false, why: `it could not be checked (${error.message})` }));
}

export type NamedNeed = { card: false } | { card: true; need: Extract<AnswerNeed, { card: true }>; from: "listed" | "other"; typed?: string };

export async function namedNeed(layer: Layer, pull: Pull, io: GateIO, seen: Seen): Promise<NamedNeed> {
  const listed = isListed(layer.repository, io);
  if (!listed && !await byOther(pull, io)) return { card: false };
  const need = answerNeed(seen.decisions, layer, io.thread);
  if (!need.card) return need;
  const typed: TypedAnswer = need.why === "unread-hold" ? { counts: false } : await typedFor(layer, io, seen, true);
  return typed.counts ? { card: false } : { card: true, need, from: listed ? "listed" : "other", typed: typed.why };
}

export async function rowNeed(layer: Layer, io: GateIO, seen: Seen): Promise<{ queueOnly?: true } | undefined> {
  if ((await namedNeed(layer, (await io.pull(layer.repository, layer.pr))!, io, seen)).card) return {};
  return cardNeed(seen.decisions, layer, io.thread).card && await io.fromSlack?.().catch(() => true) ? { queueOnly: true } : undefined;
}

export type DirectNeed =
  | { card: false }
  | (Extract<AnswerNeed, { card: true }> | { card: true; why: "dream" } | { card: true; why: "slack" } | { card: true; why: "word"; mode: Mode; grants: Grants }) & { typed?: string };

async function directCard(layer: Layer, pull: Pull, io: GateIO, { events, decisions }: Seen): Promise<DirectNeed> {
  const need = cardNeed(decisions, layer, io.thread);
  if (!need.card || need.why !== "unanswered") return need;
  if (await io.fromSlack?.()) return { card: true, why: "slack" };
  const grants = await io.grants?.(layer.repository, events) ?? { repository: noGrant };
  if (grants.own === "full") return { card: false };
  if (isDream(pull)) return { card: true, why: "dream" };
  if (grants.granted === "full") return { card: false };
  const mode = grants.granted ?? grants.repository.mode;
  const ownTooling = grants.repository.mode === "full" && grants.repository.repo !== undefined && grants.repository.repo !== "*" && mode !== "supervised";
  if (ownTooling && !await byOther(pull, io)) return { card: false };
  return { card: true, why: "word", mode, grants };
}

export async function directNeed(layer: Layer, pull: Pull, io: GateIO, seen: Seen): Promise<DirectNeed> {
  const named = await namedNeed(layer, pull, io, seen);
  if (named.card) return { ...named.need, typed: named.typed };
  const need = await directCard(layer, pull, io, seen);
  if (!need.card || need.why === "slack" || need.why === "unread-hold") return need;
  const typed = await typedFor(layer, io, seen, isDream(pull) || isListed(layer.repository, io) || await byOther(pull, io));
  return typed.counts ? { card: false } : { ...need, typed: typed.why };
}

export const gateCommand = ({ repository, pr, head }: Layer) => `hedge proof gate --repo ${repository} --pr ${pr} --commit ${head}`;
export const fits = (question: string) => question.length < answeredCap;

export type CardLayers = { layers: Layer[]; top: Layer; gaps: string[]; lower: HeldLayer[]; ungated: Layer[]; gapCard?: string[] };

export async function cardLayers(ref: PrRef, io: GateIO, events: LedgerEvent[], decisions: DecisionState[], skips: (repository: string) => boolean): Promise<CardLayers> {
  const layers = await layersOf({ ...ref, via: "merge card" }, io);
  const top = layers.find((layer) => layer.pr === ref.pr)!;
  const ungated: Layer[] = [];
  const lower: HeldLayer[] = [];
  let gaps: string[] = [];
  let gapCard: string[] | undefined;
  for (const layer of layers) {
    const results = sharedResults(events, layer);
    const mode = io.mode ? await io.mode(layer.repository, events) : "supervised";
    const skipped = skips(layer.repository);
    if (!skipped && !overrideIn(decisions, layer) && !latestPassed(results, mode !== "supervised")) ungated.push(layer);
    const scans = !skipped || decisions.some((decision) => agentGap(decision) && inRepository(decision, layer.repository));
    const held = mode === "full" || !scans ? [] : heldGaps(results, decisions, layer, io.thread);
    if (layer.pr === top.pr) { gaps = held; gapCard = latestGateResult(results)?.gapCard; continue; }
    const need = held.length ? {} : await rowNeed(layer, io, { events, decisions });
    if (need) lower.push({ layer, gaps: held, ...need });
  }
  return { layers, top, gaps, lower, ungated, ...gapCard ? { gapCard } : {} };
}

export const exactQuestion = (decisions: DecisionState[], { layer, gaps }: HeldLayer, gapRefs?: string[]) => mergePrompt(layer, layer.head, gaps.map((id) => heldName(decisions, id)), gapRefs);

export const tooLongLayer = (decisions: DecisionState[], { top, gaps, lower }: CardLayers, thread: string | undefined) =>
  [{ layer: top, gaps }, ...lower.filter((held) => !keptOpen(decisions, held.layer, thread))].find((held) => !fits(exactQuestion(decisions, held)));

function repositoryList(given: unknown, key: string): string[] {
  const value = given ?? "";
  if (typeof value !== "string") throw new Error(`${key} is not text`);
  return value.toLowerCase().split(/[\s,]+/).filter(Boolean);
}

export const exemptList = (value: unknown) => repositoryList(value, "guards.merge-gate-exempt");

export const wordReposSetting = "guards.merge-word-repos";

export function wordRepos(settings: Record<string, unknown>): string[] {
  const entries = repositoryList(settings[wordReposSetting], wordReposSetting);
  const wrong = entries.findIndex((entry) => entry === "*" || entry.endsWith(".git") || !isScope(entry));
  if (wrong >= 0) throw new Error(`${wordReposSetting}: entry ${wrong + 1} is neither owner/name nor owner/*`);
  return entries;
}

export function settingsIn(file: string, text: string): Record<string, unknown> {
  const settings = JSON.parse(text) as unknown;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${file} is not a JSON object`);
  return settings as Record<string, unknown>;
}

export const isExempt = (repository: string, exempt: string[]) => {
  const slug = repository.toLowerCase();
  return exempt.some((entry) => entry === slug || (entry.endsWith("/*") && slug.startsWith(entry.slice(0, -1))));
};

export type GithubApi = (path: string, fields?: Record<string, string | number>) => Promise<unknown>;

export const githubApi = (env: Env, signal?: AbortSignal): GithubApi => async (path, fields = {}) => {
  if (signal?.aborted) throw new Error(`the read of ${path} was stopped`);
  const child = Bun.spawn(["gh", "api", "-i", path, ...Object.entries(fields).flatMap(([key, value]) => [typeof value === "number" ? "-F" : "-f", `${key}=${value}`])], { stdout: "pipe", stderr: "pipe", timeout: 8_000, env: { ...process.env, ...env, GH_PAGER: "cat" } });
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const status = Number(stdout.match(/^HTTP\/[\d.]+ (\d{3})/)?.[1] ?? 0);
    if (status === 404) return undefined;
    if (code !== 0 || status !== 200) throw new Error(`GitHub answered ${status || `exit ${code}`} for ${path}`);
    return JSON.parse(stdout.slice(stdout.search(/\r?\n\r?\n/)).trim()) as unknown;
  } finally { signal?.removeEventListener("abort", stop); }
};

const factsQuery = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  body reviewDecision
  latestOpinionatedReviews(first: 100) { nodes { state author { login } } pageInfo { hasNextPage } }
  userContentEdits(first: 100) { nodes { editedAt diff } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
} } }`;
const checksQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes {
    ... on CheckRun { name conclusion startedAt isRequired(pullRequestNumber: $number) checkSuite { workflowRun { workflow { name } } } }
    ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
  } } } } } }
} } }`;
type Commits<T> = { commits: { nodes: { commit: { statusCheckRollup: T | null } }[] } };
type FactsAnswer = Commits<{ state: string }> & {
  body: string; reviewDecision: string | null;
  latestOpinionatedReviews: { nodes: { state: string; author: { login: string } | null }[]; pageInfo: { hasNextPage: boolean } };
  userContentEdits: { nodes: { editedAt: string; diff: string | null }[] } | null;
};
type ReportedCheck = { name?: string; conclusion?: string | null; startedAt?: string | null; checkSuite?: { workflowRun: { workflow: { name: string } } | null }; context?: string; state?: string; isRequired: boolean };
type ChecksAnswer = Commits<{ contexts: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: ReportedCheck[] } }>;

async function askPr<T>(api: GithubApi, query: string, { repository, pr }: PrRef, more: Record<string, string> = {}): Promise<T> {
  const [owner, name] = repository.split("/") as [string, string];
  const answer = await api("graphql", { query, owner, name, number: pr, ...more }) as { data?: { repository?: { pullRequest?: T | null } | null } | null; errors?: unknown } | undefined;
  const found = answer?.data?.repository?.pullRequest;
  return found && !answer.errors ? found : fail(`GitHub showed no reviews and checks of ${repository}#${pr}`);
}

const mostCheckPages = 5;
const isGreen = ({ conclusion, state }: ReportedCheck) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion ?? state ?? "");

async function waitingChecks(api: GithubApi, ref: PrRef): Promise<string[]> {
  const latest = new Map<string, ReportedCheck>();
  let after: string | undefined;
  for (let page = 0; page < mostCheckPages; page++) {
    const { contexts } = (await askPr<ChecksAnswer>(api, checksQuery, ref, after ? { after } : {})).commits.nodes[0]?.commit.statusCheckRollup ?? fail(`GitHub showed no checks of ${refText(ref)}`);
    for (const check of contexts.nodes) {
      const key = `${check.checkSuite?.workflowRun?.workflow.name} / ${check.name ?? check.context}`;
      const known = latest.get(key);
      if (!known || !check.startedAt || (known.startedAt && check.startedAt >= known.startedAt)) latest.set(key, check);
    }
    if (!contexts.pageInfo.hasNextPage) {
      const checks = [...latest.values()];
      const required = checks.filter(({ isRequired }) => isRequired);
      return (required.length ? required : checks).filter((check) => !isGreen(check)).map(({ name, context }) => name ?? context ?? "a check");
    }
    after = contexts.pageInfo.endCursor;
  }
  return fail(`${refText(ref)} has more checks than Hedge reads`);
}

async function prFacts(api: GithubApi, ref: PrRef): Promise<PrFacts> {
  const found = await askPr<FactsAnswer>(api, factsQuery, ref);
  if (found.latestOpinionatedReviews.pageInfo.hasNextPage) return fail(`${refText(ref)} has more reviews than one read shows`);
  const checks = found.commits.nodes[0]?.commit.statusCheckRollup?.state;
  return {
    body: found.body,
    edits: found.userContentEdits?.nodes.map(({ editedAt, diff }) => ({ at: editedAt, ...diff === null ? {} : { body: diff } })),
    objections: found.latestOpinionatedReviews.nodes.filter(({ state }) => state === "CHANGES_REQUESTED").map(({ author }) => author?.login ?? "a reviewer"),
    review: found.reviewDecision ?? undefined,
    waiting: checks === undefined || checks === "SUCCESS" ? [] : await waitingChecks(api, ref),
  };
}

const fail = (why: string): never => { throw new Error(why); };

export function githubGateIO(env: Env, read: ReadThreads, api: GithubApi, ledger: () => Promise<LedgerEvent[]>, home: string, words: (since: string) => ThreadWords = (since) => t3ThreadWords(home, false, since)): GateIO {
  const thread = env.T3CODE_THREAD_ID || undefined;
  const threads = rememberingThreads(read);
  let slack: Promise<boolean> | undefined;
  let selected: Promise<ThreadMode> | undefined;
  let own: Promise<ResolvedMode | undefined> | undefined;
  let login: Promise<unknown> | undefined;
  const facts = new Map<string, Promise<PrFacts>>();
  let history: { since: string; words: Promise<ThreadWord[]> } | undefined;
  return {
    pull: async (repository, pr) => {
      const pull = await api(`repos/${repository}/pulls/${pr}`) as { head: { sha: string; ref: string }; base: { ref: string; repo: { default_branch: string; full_name?: string } }; state: string; created_at?: string; closed_at?: string | null; user?: { login?: string; type?: string }; labels?: { name?: string }[] } | undefined;
      return pull && { head: pull.head.sha, base: pull.base.ref, defaultBranch: pull.base.repo.default_branch, open: pull.state === "open", author: pull.user?.login, labels: (pull.labels ?? []).flatMap((label) => label.name ?? []), branch: pull.head.ref, repository: pull.base.repo.full_name, bot: pull.user?.type === "Bot", createdAt: pull.created_at, closedAt: pull.closed_at ?? undefined };
    },
    pullFor: async (repository, branch) => {
      const head = `head=${repository.split("/")[0]}:${encodeURIComponent(branch)}`;
      const list = async (query: string) => await api(`repos/${repository}/pulls?${query}&${head}`) as { number: number }[] | undefined ?? fail(`GitHub showed no pull request list for the branch ${branch} in ${repository}`);
      const open = await list("state=open&per_page=2");
      if (open.length > 1) throw new Error(`more than one open PR in ${repository} has the head branch ${branch}`);
      return (open[0] ?? (await list("state=closed&sort=created&direction=desc&per_page=1"))[0])?.number;
    },
    isIssue: async (repository, number) => {
      const issue = await api(`repos/${repository}/issues/${number}`) as { pull_request?: unknown } | undefined;
      return issue !== undefined && issue.pull_request === undefined;
    },
    ledger,
    fromSlack: () => slack ??= startedFromSlack(home, thread, threads),
    mode: async (repository, events) => (await (selected ??= threadModeOf(home, events, thread, threads))).of(repository).mode,
    grants: async (repository, events) => ({
      own: thread ? grantFor(events, [thread])?.mode : undefined,
      granted: (await (own ??= grantOf(events, thread, threads)))?.mode,
      repository: threadMode(undefined, { events }).of(repository),
    }),
    login: async () => (await (login ??= api("user")) as { login?: string } | undefined)?.login,
    typed: (since) => {
      if (!history || since < history.since) history = { since, words: thread ? words(since)(thread) : Promise.resolve([]) };
      return history.words;
    },
    linked: async () => (matchThread(await threads(thread), thread ?? "", (item) => item.id)?.pullRequests ?? [])
      .flatMap(({ repository, number, linkedAt, source }): LinkedPr[] => source === "stack-dismissed" ? [] : [{ repository, pr: number, ...linkedAt ? { linkedAt } : {} }]),
    facts: (repository, pr) => {
      const key = `${repository}#${pr}`;
      const known = facts.get(key) ?? prFacts(api, { repository, pr });
      facts.set(key, known);
      return known;
    },
    thread,
  };
}

const layerName = ({ repository, pr }: Layer) => `${repository}#${pr}`;
export const recordCommand = (layer: Layer) => `\`hedge decision record --mark 👤 --class merge --pr ${layerName(layer)} --condition '${layer.head}: merge card'\``;

export type CardRow = { layer: Layer; question: string };

export const cardRows = (decisions: DecisionState[], held: HeldLayer[], gapRefs?: string[]): CardRow[] => held.map((one, at) => ({ layer: one.layer, question: exactQuestion(decisions, one, at === held.length - 1 ? gapRefs : undefined) }));

export const stackCard = (rows: CardRow[]) => `one card with exactly these questions, lowest layer first, each with two single-select options, "${mergeCardChoice}" and "${keepOpenChoice}": ${rows.map(({ question }) => `"${question}"`).join(", ")}. `
  + `Put any context in your message before the card. Record each answer, either one, in this thread with ${rows.map(({ layer }) => recordCommand(layer)).join(", ")}. When your question tool takes fewer questions, ask the lowest ones first, and the rest after you record those answers.`;
const threadLabel = (thread: string | undefined) => thread ? `thread ${thread}` : "no thread: T3CODE_THREAD_ID is unset, and the merge hook refuses a merge without one";

export type OpenGap = { kind: string; ref: string; reason: string };

export async function mergeQuestionLines(ref: PrRef, seed: Pull, given: GateIO, open?: OpenGap[]): Promise<string[]> {
  if (!seed.open) return [];
  const io: GateIO = { ...given, pull: (repository, pr) => sameRepo(repository, ref.repository) && pr === ref.pr ? Promise.resolve(seed) : given.pull(repository, pr) };
  const events = await io.ledger();
  const decisions = fold(events);
  const layered = await cardLayers(ref, io, events, decisions, () => false);
  const { top, gaps, lower } = layered;
  const ungated = layered.ungated.filter((layer) => !open || layer.pr !== top.pr);
  if (ungated.length) return [`merge question: not yet: hedge proof gate has not passed at the head of ${ungated.map(layerName).join(", ")}. Run ${ungated.map((layer) => `\`${gateCommand(layer)}\``).join(", ")} until it exits 0, then run this gate again`];
  const need = await directNeed(top, seed, io, { events, decisions });
  if (need.card && need.why === "unread-hold") return [`merge question: cannot be asked yet: "${keepOpenChoice}" (${need.hold}) holds ${layerName(top)} with a time the merge hook cannot read, so the hook refuses its merge after every "${mergeCardChoice}" answer, newer ones too. Fix that time in the decision ledger, then run the gate again`];
  const topNeedsCard = !!open || need.card || gaps.length > 0;
  if (!topNeedsCard && !lower.length) return [];
  const long = tooLongLayer(decisions, layered, io.thread);
  if (long) return [`merge question: cannot be asked yet: the exact question for ${layerName(long.layer)} is ${exactQuestion(decisions, long).length} characters, and T3 keeps ${answeredCap}, so the recorded answer would not name every held decision. Clear some held decisions with a gate pass that does not rely on them, then run the gate again`];
  const kept = lower.toReversed().flatMap(({ layer }) => {
    const hold = keptOpen(decisions, layer, io.thread);
    return hold ? [`${layerName(layer)} is held by "${keepOpenChoice}" (${hold}): ask what should change before you ask its card again`] : [];
  });
  if (kept.length) return [`merge question: not yet: ${kept.join("; ")}. Then run this gate again`];
  const rows = cardRows(decisions, lower.toReversed());
  if (open) {
    if (rows.length) return [`merge question: first ask ${stackCard(rows)} Then run this gate again`];
    const refs = open.map((gap) => gap.ref);
    if (refs.join() !== layered.gapCard?.join()) return ["merge question: the latest gate changed. Run this gate again."];
    const question = exactQuestion(decisions, { layer: top, gaps }, refs);
    if (!mergeCardOf(question, top, top.head)) return [];
    return [`gaps the card accepts: ${open.map(({ kind, reason }) => `${kind}: ${reason}`).join("; ")}`,
      `merge question with the gaps (thread ${io.thread ?? "unset"}): ${question}`,
      `Show the gaps and their reasons in your message, then ask that question as one card in place of the gap cards, with the options "${mergeCardChoice}" and "${keepOpenChoice}", and record the answer, either one, with ${recordCommand(top)}. "${mergeCardChoice}" accepts the gaps at ${top.head.slice(0, 12)} and is the merge word for it. Copy the record IDs. Run the gate again. A replacement gap needs a new answer.`];
  }
  const hold = need.card && need.why === "kept" ? need.hold : undefined;
  return [
    ...rows.length ? [`merge questions (${threadLabel(io.thread)}): ask ${stackCard([...rows, ...topNeedsCard ? cardRows(decisions, [{ layer: top, gaps }]) : []])}`]
      : [`merge question (${threadLabel(io.thread)}): ${exactQuestion(decisions, { layer: top, gaps })}`],
    ...hold ? [`merge hold: "${keepOpenChoice}" holds ${layerName(top)} (${hold}): only a newer "${mergeCardChoice}" answer to this exact card, asked in this thread, lifts it, in mode full too`] : [],
  ];
}

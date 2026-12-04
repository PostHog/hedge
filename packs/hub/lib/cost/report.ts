import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { costDir, jsonRows, keptSince, stateHome, utcDay, type SessionRow } from "../../../base/lib/cost-log.ts";
import type { Env, Result } from "../coder.ts";
import { requireHubRole, underLock } from "../hub-job.ts";
import { quote, remoteHedge } from "../machine.ts";
import type { RequestRow } from "./collect.ts";
import prices from "./prices.json";
import { sessionsAnswer, type PullRequestLink, type SessionsAnswer, type ThreadInfo } from "./sessions.ts";

export type Peers = { aliases: string[]; ask(alias: string, command: string): Promise<Result> };
export type ReportDeps = { home: string; env: Env; now(): number; print(text: string): void; warn(line: string): void; peers(): Peers };
export type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number; unclassified: number };
export type Spend = { tokens: Tokens; pp: number };
type ThreadRow = Spend & { thread: string; repo?: string; parent?: string; prs: PullRequestLink[]; skills: Record<string, Spend> };
type SubscriptionRow = { subscription: string; provider: string; rise: number; allocated: number; unallocated: number; noBaseline?: true };
type Span = { from: number; to: number };
type Unreached = { machine: string; reason: string };
export type Daily = {
  day: string; builtAt: number; threads: ThreadRow[]; unattributed: Spend & { requests: number; sessions: number };
  coverage: { requests: number; joined: number; weight: number; joinedWeight: number };
  subscriptions: SubscriptionRow[]; drainGaps: Span[]; unfinishedDrains: number[]; reached: string[]; unreached: Unreached[]; unpriced: string[];
  lineage: Record<string, ThreadInfo>; baseline: Baseline;
};
type Gathered = { sessions: SessionRow[]; lineage: Record<string, ThreadInfo>; reached: string[]; unreached: Unreached[]; missed: string[] };
type DrainRow = { at: number; state: string };
type Mark = { used: number; at: number };
type Baseline = Record<string, Mark>;
type Place = { at: number; thread?: string; repo?: string; skill?: string };
type Price = { input: number; cacheRead: number; cacheWrite: number; output: number };

export const reportUsage = "Usage: hedge cost report [--day <YYYY-MM-DD> | --last <days>] [--json]";
export const noSkill = "(none)";
const dayMs = 86_400_000;
const gapMs = 10 * 60_000;
const weekMs = 7 * dayMs;
export const isDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(Date.parse(day) || 0).toISOString().startsWith(day);
const priceTable = prices.providers as Record<string, { fallback: string; models: Record<string, Price> }>;
const sessionKey = (provider: string, session: string) => `${provider}\0${session}`;
const rounded = (value: number) => Math.round(value * 10_000) / 10_000;
export const noTokens = (): Tokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unclassified: 0 });
export const tokenTotal = (tokens: Tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.unclassified;
export const dailyDir = (home: string, env: Env) => join(costDir(home, env), "daily");

export function addSpend(into: Spend, tokens: Tokens, pp: number) {
  for (const name of Object.keys(into.tokens) as Array<keyof Tokens>) into.tokens[name] += tokens[name];
  into.pp += pp;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function sessionRowOf(value: unknown): SessionRow[] {
  if (!isRecord(value) || typeof value.at !== "number" || !text(value.provider) || !text(value.session)) return [];
  const fields = Object.fromEntries((["thread", "repo", "branch", "skill"] as const).flatMap((name) => (text(value[name]) ? [[name, value[name]]] : [])));
  return [{ at: value.at, provider: value.provider as string, session: value.session as string, ...fields, ...(value.prompt === true ? { prompt: true as const } : {}) }];
}

function threadInfoOf(value: unknown): ThreadInfo {
  const info = isRecord(value) ? value : {};
  const prs = (Array.isArray(info.prs) ? info.prs : []).flatMap((pr) => (isRecord(pr) && text(pr.url) ? [{ url: pr.url as string, ...(text(pr.state) ? { state: pr.state as string } : {}) }] : []));
  return { ...(text(info.parent) ? { parent: info.parent as string } : {}), prs };
}

function answerOf(stdout: string): SessionsAnswer | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    if (!isRecord(value) || !Array.isArray(value.sessions)) return undefined;
    const threads = isRecord(value.threads) ? Object.fromEntries(Object.entries(value.threads).map(([id, info]) => [id, threadInfoOf(info)])) : undefined;
    return { sessions: value.sessions.flatMap(sessionRowOf), ...(threads ? { threads } : {}) };
  } catch {
    return undefined;
  }
}

async function gather(deps: ReportDeps, since: number): Promise<Gathered> {
  const peers = deps.peers();
  const command = remoteHedge(`cost sessions --since ${quote(new Date(since).toISOString())}`);
  const answers: Array<[string, SessionsAnswer | Unreached]> = [["this hub", await sessionsAnswer(deps.home, deps.env, since, deps.now())]];
  answers.push(...await Promise.all(peers.aliases.map(async (alias): Promise<[string, SessionsAnswer | Unreached]> => {
    const answer = await peers.ask(alias, command);
    const parsed = answer.code === 0 ? answerOf(answer.stdout) : undefined;
    return [alias, parsed ?? { machine: alias, reason: answer.code === 0 ? "an answer it could not read" : `exit ${answer.code}` }];
  })));
  const gathered: Gathered = { sessions: [], lineage: Object.create(null), reached: [], unreached: [], missed: [] };
  for (const [machine, answer] of answers) {
    if ("reason" in answer) { gathered.unreached.push(answer); gathered.missed.push(machine); continue; }
    gathered.sessions.push(...answer.sessions);
    gathered.reached.push(machine);
    if (answer.threads && Object.keys(answer.threads).length) gathered.reached.push(`T3 on ${machine}`);
    if (!answer.threads) {
      gathered.unreached.push({ machine, reason: "T3 did not answer, so its threads have no parent or pull requests" });
      gathered.missed.push(`T3 on ${machine}`);
    }
    Object.assign(gathered.lineage, answer.threads);
  }
  return gathered;
}

function timelines(sessions: SessionRow[]): Map<string, Place[]> {
  const bySession = Map.groupBy(sessions.toSorted((a, b) => a.at - b.at), (row) => sessionKey(row.provider, row.session));
  return new Map([...bySession].map(([key, rows]) => {
    let skill: string | undefined;
    return [key, rows.map((row) => {
      skill = row.prompt ? undefined : row.skill ?? skill;
      return { at: row.at, ...(row.thread ? { thread: row.thread } : {}), ...(row.repo ? { repo: row.repo } : {}), ...(skill ? { skill } : {}) };
    })];
  }));
}

function placeAt(places: Place[], at: number): Place {
  const before = places.findLast((place) => place.at <= at);
  if (before) return before;
  const { skill: _, ...first } = places[0]!;
  return first;
}

function weigher(unpriced: Set<string>) {
  return (row: RequestRow) => {
    const provider = priceTable[row.provider];
    const price = provider?.models[row.model];
    if (!price) unpriced.add(`${row.provider} ${row.model}`);
    const used = price ?? provider?.models[provider.fallback];
    return used ? (row.input + row.unclassified) * used.input + row.cacheRead * used.cacheRead + row.cacheWrite * used.cacheWrite + row.output * used.output : 0;
  };
}

function cycles(rows: RequestRow[]) {
  const firstSeen = new Map<number, number>();
  for (const row of rows) if (row.week) firstSeen.set(row.week.resetsAt, Math.min(firstSeen.get(row.week.resetsAt) ?? row.at, row.at));
  const weeks = [...firstSeen.keys()].sort((a, b) => a - b);
  const weekAt = (at: number) => {
    const open = weeks.filter((end) => at < end && at >= end - weekMs);
    return open.findLast((end) => firstSeen.get(end)! <= at) ?? open[0];
  };
  return Map.groupBy(rows, (row) => row.week?.resetsAt ?? weekAt(row.at));
}

const markKey = (subscription: string, resetsAt: number) => `${subscription} ${resetsAt}`;

function observed(previous: RequestRow[]): Baseline {
  const baseline: Baseline = {};
  for (const row of previous.toSorted((a, b) => a.at - b.at)) {
    if (!row.week) continue;
    const key = markKey(row.subscription, row.week.resetsAt);
    baseline[key] = { used: Math.max(baseline[key]?.used ?? row.week.used, row.week.used), at: row.at };
  }
  return baseline;
}

function quota(rows: RequestRow[], marks: Baseline, from: number, gaps: Span[], weightOf: (row: RequestRow) => number) {
  const crossesGap = (from: number, to: number) => gaps.some((gap) => gap.from < to && gap.to > from);
  const pp = new Map<RequestRow, number>();
  const subscriptions: SubscriptionRow[] = [];
  for (const [subscription, list] of Map.groupBy(rows.toSorted((a, b) => a.at - b.at), (row) => row.subscription)) {
    const total: SubscriptionRow = { subscription, provider: list[0]!.provider, rise: 0, allocated: 0, unallocated: 0 };
    for (const [resetsAt, cycle] of cycles(list)) {
      let mark: Mark | undefined = resetsAt === undefined ? undefined : marks[markKey(subscription, resetsAt)] ?? (resetsAt - weekMs >= from ? { used: 0, at: resetsAt - weekMs } : undefined);
      if (resetsAt !== undefined && !mark && cycle.some((row) => row.week)) total.noBaseline = true;
      let rise = 0;
      let lost = 0;
      for (const row of cycle) {
        if (!row.week) continue;
        const step = mark ? row.week.used - mark.used : 0;
        if (step > 0) {
          rise += step;
          if (crossesGap(mark!.at, row.at)) lost += step;
        }
        mark = { used: Math.max(mark?.used ?? row.week.used, row.week.used), at: row.at };
      }
      const weight = cycle.reduce((sum, row) => sum + weightOf(row), 0);
      const allocated = weight > 0 ? rise - lost : 0;
      for (const row of cycle) pp.set(row, weight > 0 ? (allocated * weightOf(row)) / weight : 0);
      total.rise += rise;
      total.allocated += allocated;
      total.unallocated += rise - allocated;
    }
    subscriptions.push({ ...total, rise: rounded(total.rise), allocated: rounded(total.allocated), unallocated: rounded(total.unallocated) });
  }
  return { pp, subscriptions };
}

function unfinished(rows: DrainRow[], from: number, to: number): number[] {
  const ended = new Set(rows.filter((row) => row.state !== "started").map((row) => row.at));
  return rows.filter((row) => row.state === "started" && !ended.has(row.at) && row.at >= from && row.at < to).map((row) => row.at);
}

function gapsBetween(rows: DrainRow[], from: number, to: number): Span[] {
  const marks = rows.filter((row) => row.state === "done").map((row) => row.at).sort((a, b) => a - b);
  if (marks.length && marks.at(-1)! < to) marks.push(to);
  return marks.slice(1).flatMap((at, index) => (at - marks[index]! >= gapMs && marks[index]! < to && at > from ? [{ from: marks[index]!, to: at }] : []));
}

const requestsOf = (home: string, env: Env, day: string) => jsonRows<RequestRow>(join(costDir(home, env), "requests", `${day}.jsonl`));
type Loaded = { day: string; requests: RequestRow[]; previous: RequestRow[] };
const tokensOf = (row: RequestRow): Tokens => ({ input: row.input, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite, output: row.output, unclassified: row.unclassified });
export const roundedSpend = <T extends Spend>(spend: T): T => ({ ...spend, pp: rounded(spend.pp) });

function build(deps: ReportDeps, { day, requests }: Loaded, baseline: Baseline, gathered: Gathered, drainRows: DrainRow[]): Daily {
  const from = Date.parse(day);
  const to = Math.min(from + dayMs, deps.now());
  const gaps = gapsBetween(drainRows, from - dayMs, to);
  const unpriced = new Set<string>();
  const weightOf = weigher(unpriced);
  const { pp, subscriptions } = quota(requests, baseline, from, gaps, weightOf);
  const places = timelines(gathered.sessions);
  const threads = new Map<string, ThreadRow>();
  const unattributed = { tokens: noTokens(), pp: 0, requests: 0, sessions: 0 };
  const unattributedSessions = new Set<string>();
  const coverage = { requests: 0, joined: 0, weight: 0, joinedWeight: 0 };
  for (const row of requests.toSorted((a, b) => a.at - b.at)) {
    const timeline = places.get(sessionKey(row.provider, row.session)) ?? (row.parent ? places.get(sessionKey(row.provider, row.parent)) : undefined);
    const place = timeline && placeAt(timeline, row.at);
    const tokens = tokensOf(row);
    const share = pp.get(row) ?? 0;
    const weight = weightOf(row);
    coverage.requests += 1;
    coverage.weight += weight;
    if (!place?.thread) {
      addSpend(unattributed, tokens, share);
      unattributed.requests += 1;
      unattributedSessions.add(sessionKey(row.provider, row.session));
      continue;
    }
    coverage.joined += 1;
    coverage.joinedWeight += weight;
    const info = Object.hasOwn(gathered.lineage, place.thread) ? gathered.lineage[place.thread]! : { prs: [] };
    const thread = threads.get(place.thread) ?? { thread: place.thread, ...info, tokens: noTokens(), pp: 0, skills: Object.create(null) as Record<string, Spend> };
    if (place.repo) thread.repo = place.repo;
    addSpend(thread, tokens, share);
    addSpend((thread.skills[place.skill ?? noSkill] ??= { tokens: noTokens(), pp: 0 }), tokens, share);
    threads.set(place.thread, thread);
  }
  return {
    day,
    builtAt: deps.now(),
    threads: [...threads.values()].map((thread) => ({ ...roundedSpend(thread), skills: Object.fromEntries(Object.entries(thread.skills).map(([skill, spend]) => [skill, roundedSpend(spend)])) })).sort((a, b) => b.pp - a.pp || tokenTotal(b.tokens) - tokenTotal(a.tokens)),
    unattributed: roundedSpend({ ...unattributed, sessions: unattributedSessions.size }),
    coverage: { ...coverage, weight: rounded(coverage.weight), joinedWeight: rounded(coverage.joinedWeight) },
    subscriptions, drainGaps: gaps.filter((gap) => gap.to > from), unfinishedDrains: unfinished(drainRows, from, to), reached: gathered.reached, unreached: gathered.unreached, unpriced: [...unpriced].sort(), lineage: gathered.lineage, baseline,
  };
}

const savedPath = (home: string, env: Env, day: string) => join(dailyDir(home, env), `${day}.json`);
const savedDaily = (path: string) => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Daily) : undefined);

function write(home: string, env: Env, daily: Daily) {
  const path = savedPath(home, env, daily.day);
  mkdirSync(dailyDir(home, env), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(daily, null, 1)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

type Rebuilt = { daily: Daily; kept?: string };

function rebuild(deps: ReportDeps, item: Loaded, gathered: Gathered, drainRows: DrainRow[]): Rebuilt {
  const saved = savedDaily(savedPath(deps.home, deps.env, item.day));
  const daily = build(deps, item, item.previous.length || !saved ? observed(item.previous) : saved.baseline, gathered, drainRows);
  const lost = (saved?.reached ?? []).filter((source) => gathered.missed.includes(source));
  if (lost.length) return { daily: saved!, kept: `this run did not reach ${lost.join(", ")}, and the saved one did` };
  if (saved && daily.coverage.joined < saved.coverage.joined) return { daily: saved, kept: `this run joined ${daily.coverage.joined} requests to a thread, and the saved one joined ${saved.coverage.joined}` };
  write(deps.home, deps.env, daily);
  return { daily };
}

const keptNote = (kept: string) => `Kept the saved report: ${kept}.`;

const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "none");
const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
const links = (thread: ThreadRow) => [...thread.prs.map((pr) => pr.url), ...(thread.parent ? [`parent ${thread.parent}`] : [])].join("  ") || "no PR";

function render(daily: Daily, path: string): string {
  const lines = [`Cost on ${daily.day} (UTC), saved to ${path}.`, "", "Threads:"];
  for (const thread of daily.threads) {
    lines.push(`  ${thread.pp.toFixed(2)} pp  ${tokenTotal(thread.tokens)} tokens  ${thread.repo ?? "no repo"}  ${thread.thread}  ${links(thread)}`);
    lines.push(`    skills: ${Object.entries(thread.skills).map(([skill, spend]) => `${skill} ${spend.pp.toFixed(2)} pp`).join(", ")}`);
  }
  if (!daily.threads.length) lines.push("  none");
  const { unattributed, coverage } = daily;
  lines.push("", `Unattributed: ${unattributed.pp.toFixed(2)} pp, ${tokenTotal(unattributed.tokens)} tokens in ${unattributed.requests} requests of ${unattributed.sessions} sessions.`);
  lines.push(`Join coverage: ${percent(coverage.joined, coverage.requests)} of ${coverage.requests} requests, ${percent(coverage.joinedWeight, coverage.weight)} of weighted tokens.`, "", "Subscriptions:");
  for (const sub of daily.subscriptions) lines.push(`  ${sub.subscription} (${sub.provider}): rose ${sub.rise} pp, ${sub.allocated.toFixed(2)} pp allocated, ${sub.unallocated.toFixed(2)} pp not.${sub.noBaseline ? " The day before gave no value, so the rise starts at the day's first value." : ""}`);
  if (!daily.subscriptions.length) lines.push("  none");
  lines.push("", `Drain gaps of 10 minutes or more: ${daily.drainGaps.map((gap) => `${clock(gap.from)} to ${clock(gap.to)}`).join(", ") || "none"}.`);
  lines.push(`Drains that started and never ended: ${daily.unfinishedDrains.map(clock).join(", ") || "none"}.`);
  if (daily.unreached.length) lines.push(`Not reached: ${daily.unreached.map((item) => `${item.machine} (${item.reason})`).join("; ")}.`);
  if (daily.unpriced.length) lines.push(`Weighted at their provider's fallback price: ${daily.unpriced.join(", ")}.`);
  lines.push("", `${prices.note} Use of a subscription outside the proxy raises its weekly use too, and the report cannot tell it apart.`);
  return `${lines.join("\n")}\n`;
}

function parse(args: string[], now: number): { days: string[]; json: boolean; last: boolean } {
  const options = new Map<string, string>();
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const name = args[index]!;
    if (name === "--json") json = true;
    else if ((name === "--day" || name === "--last") && args[index + 1] && !options.has(name)) options.set(name, args[++index]!);
    else throw new Error(reportUsage);
  }
  const day = options.get("--day");
  const last = Number(options.get("--last"));
  if (options.size > 1 || (day !== undefined && !isDay(day))) throw new Error(reportUsage);
  if (!options.has("--last")) return { days: [day ?? utcDay(now)], json, last: false };
  if (!Number.isInteger(last) || last < 1 || last > 13 || json) throw new Error(reportUsage);
  return { days: Array.from({ length: last }, (_, index) => utcDay(Date.parse(utcDay(now)) - (last - index) * dayMs)), json, last: true };
}

export async function report(args: string[], deps: ReportDeps): Promise<number> {
  requireHubRole(deps.home, "cost report");
  const parsed = parse(args, deps.now());
  let ran = false;
  const code = await underLock({ ...deps, log: deps.warn, env: { ...deps.env, XDG_STATE_HOME: stateHome(deps.home, deps.env) }, self: hostname() }, "cost-report", "hedge cost report", () => {
    ran = true;
    return run(parsed, deps);
  });
  return ran ? code : 1;
}

async function run({ days, json, last }: ReturnType<typeof parse>, deps: ReportDeps): Promise<number> {
  const loaded = days.map((day): Loaded => ({ day, requests: requestsOf(deps.home, deps.env, day), previous: requestsOf(deps.home, deps.env, utcDay(Date.parse(day) - dayMs)) }));
  const ready = loaded.filter((item) => item.requests.length);
  const gathered = ready.length ? await gather(deps, keptSince(deps.now())) : undefined;
  const drainRows = gathered ? jsonRows<DrainRow>(join(costDir(deps.home, deps.env), "drains.jsonl")) : [];
  if (last) {
    for (const item of loaded) {
      if (!item.requests.length) { deps.print(`${item.day}: no request rows, so its report stays as it was.\n`); continue; }
      const { daily, kept } = rebuild(deps, item, gathered!, drainRows);
      deps.print(`${item.day}: ${kept ? keptNote(kept) : `${daily.threads.length} threads, join coverage ${percent(daily.coverage.joined, daily.coverage.requests)}.`}\n`);
    }
    return 0;
  }
  const path = savedPath(deps.home, deps.env, days[0]!);
  const built: Partial<Rebuilt> = gathered ? rebuild(deps, ready[0]!, gathered, drainRows) : { daily: savedDaily(path) };
  if (!built.daily) throw new Error(`No request rows for ${days[0]}. hedge cost collect writes them on the hub, and keeps 14 days.`);
  if (built.kept && json) deps.warn(keptNote(built.kept));
  deps.print(json ? `${JSON.stringify(built.daily)}\n` : `${built.kept ? `${keptNote(built.kept)}\n\n` : ""}${render(built.daily, path)}`);
  return 0;
}

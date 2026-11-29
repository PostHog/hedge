import { existsSync, readFileSync } from "node:fs";
import { snapshotFile } from "../../base/lib/settings-snapshot.ts";
import { agentRefusal, hubLedger, sameThread, type AskClass, type Env, type Ledger, type LedgerEvent, type ModeGrant, type Tier } from "./decision-ledger.ts";
import { askedAbove, askedFor, chainOf, counted, fullHeldAtAuto, grantedBy, grantFor, modeName, sameGrant, settingsMode, stricter, t3Reader, unreadLedger, type Lineage, type Mode, type ResolvedMode, type T3Reader } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";

export type Action = { kind: "decide"; class: AskClass; kinds?: string[]; tier: Tier } | { kind: "merge" };
export type Answers = Record<string, ThreadWord[] | null>;
export type Reads = { events: LedgerEvent[] | null; lineage: Lineage; answers: Answers; settings: string[]; repository?: string };
export type HoldName = "ledger" | "lineage" | "card" | "settings" | "session" | "merge word" | "ungraded" | "panel" | "critical";
export type Hold = { name: HoldName; why: string };
export type Authorization = ResolvedMode & { holds: Hold[] };
type Authority = ResolvedMode & { held: Hold[] };

const authorityKey = "pull-requests.authority";

export function authorize(reads: Reads, action: Action): Authorization {
  const { held, ...authority } = authorityOf(reads);
  const rule = ruleHolds(authority.mode, action);
  return { ...authority, holds: rule.length ? [...held, ...rule] : [] };
}

function ruleHolds(mode: Mode, action: Action): Hold[] {
  if (action.kind === "merge") return mode === "full" ? [] : [{ name: "merge word", why: `in mode ${mode} a merge waits on the user's merge word for its head` }];
  const refusal = agentRefusal(action.tier, action.class, action.kinds, mode !== "supervised");
  if (refusal === "ungraded") return [{ name: "ungraded", why: "the PR has no Tier line in its merge-risk callout at HEAD" }];
  if (refusal === "panel") return [{ name: "panel", why: `in mode ${mode} a panel gap is the user's to accept` }];
  return refusal ? [{ name: "critical", why: `the PR is critical at HEAD, and in mode ${mode} an agent decides only process there` }] : [];
}

function authorityOf(reads: Reads): Authority {
  if (!reads.events) return { ...unreadLedger, held: [{ name: "ledger", why: "the decision ledger could not be read" }] };
  const chain = counted(reads.lineage);
  const { kept, cards } = heardGrants(reads, chain);
  const grant = grantFor(kept, chain);
  if (grant) {
    const said = `${grant.at.slice(0, 10)} in thread ${grant.thread}`;
    return { mode: grant.mode, from: grant.inherited ? `inherited from thread ${grant.for}, granted ${said}` : `granted ${said}`, held: cards };
  }
  if (!reads.lineage.complete) {
    const why = "the thread's lineage could not be read in full, so it has no grant of its own to go by";
    return { mode: "supervised", from: why, held: [...cards, { name: "lineage", why }] };
  }
  const defaults = defaultOf(reads.settings, reads.repository);
  return { ...defaults, held: [...cards, ...defaults.held] };
}

function heardGrants(reads: Reads, chain: string[]) {
  let kept = reads.events ?? [];
  const cards: Hold[] = [];
  for (let grant = grantFor(kept, chain); grant?.mode === "full" && !heard(grant, reads); grant = grantFor(kept, chain)) {
    const unheard = grant;
    const unread = !reads.answers[unheard.thread];
    cards.push({ name: "card", why: `the full grant of ${unheard.at.slice(0, 10)} in thread ${unheard.thread} counts not: ${unread ? "T3 could not read that thread" : "that thread holds no card answer that matches it"}` });
    kept = kept.filter((event) => event.type !== "mode" || event.mode !== "full" || !sameGrant(event, unheard));
  }
  return { kept, cards };
}

const heard = (grant: ModeGrant, reads: Reads) => askedAbove(grant, reads.lineage) && (reads.answers[grant.thread] ?? []).some((answer) =>
  answer.id === grant.message && answer.source === "question" && Date.parse(answer.at) === Date.parse(grant.at)
  && sameThread(askedFor(answer.answered) ?? "", grant.for) && grantedBy(answer.text) === grant.mode);

function defaultOf([primary = "{}", ...others]: string[], repository?: string): Authority {
  let base: ResolvedMode;
  try { base = settingsMode(primary, repository); }
  catch (error) {
    const why = `the settings could not be read (${(error as Error).message})`;
    return { mode: "supervised", from: why, held: [{ name: "settings", why }] };
  }
  const modeOf = (text: string) => { try { return settingsMode(text, repository).mode; } catch { return "supervised" as const; } };
  let mode = base.mode;
  for (const other of others) {
    if (modeOf(other) !== base.mode) mode = stricter(mode, modeOf(fullHeldAtAuto(other)));
  }
  if (mode === base.mode) return { ...base, held: [] };
  const why = `this session started with settings that give ${modeName(mode)}`;
  return { mode, from: `${base.from}, held at ${mode}: ${why}`, held: [{ name: "session", why }] };
}

const isModeAnswer = (answer: ThreadWord) => answer.source === "question" && grantedBy(answer.text) !== undefined && askedFor(answer.answered) !== undefined;

export async function threadReads(thread: string | undefined, events: LedgerEvent[] | null, reader: T3Reader): Promise<Pick<Reads, "lineage" | "answers">> {
  if (!thread) return { lineage: { threads: [], complete: true }, answers: {} };
  try {
    return await reader(async (reads) => {
      const lineage = await chainOf(thread, reads.threads);
      const asked = [...new Set((events ?? []).flatMap((event) => event.type === "mode" && event.mode === "full" && lineage.threads.some((link) => sameThread(link, event.for)) ? [event.thread] : []))];
      const answers = await Promise.all(asked.map(async (at) => [at, await reads.words(at).then((words) => words.filter(isModeAnswer), () => null)] as const));
      return { lineage, answers: Object.fromEntries(answers) };
    });
  } catch {
    return { lineage: { threads: [thread], complete: false }, answers: {} };
  }
}

export function snapshotSettings(home: string): string | undefined {
  const file = snapshotFile(home);
  if (!existsSync(file)) return undefined;
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

const withoutAuthority = (text: string) => {
  const { [authorityKey]: _, ...rest } = JSON.parse(text) as Record<string, unknown>;
  return rest;
};

export async function authorizedEnv(home: string, env: Env, reader: T3Reader = t3Reader(home), ledger?: Pick<Ledger, "read">): Promise<Env> {
  if (!env.HEDGE_SETTINGS) return env;
  const thread = env.T3CODE_THREAD_ID || undefined;
  const events = thread ? await (ledger ?? hubLedger(home, env)).read().catch(() => null) : [];
  const plan = withoutAuthority(env.HEDGE_SETTINGS);
  const snapshot = snapshotSettings(home);
  const settings = [snapshot ?? fullHeldAtAuto(JSON.stringify(plan)), ...snapshot === undefined ? [] : [JSON.stringify(plan)], ...env.HEDGE_SESSION_SETTINGS ? [env.HEDGE_SESSION_SETTINGS] : []];
  const authority = { events: events && events.filter((event) => event.type === "mode"), ...await threadReads(thread, events, reader), settings };
  return { ...env, HEDGE_SETTINGS: JSON.stringify({ ...plan, [authorityKey]: authority }) };
}

export function readsOf(env: Env, repository?: string): Reads {
  if (!env.HEDGE_SETTINGS) throw new Error("run this command as hedge <command>, so it gets your settings");
  const settings = JSON.parse(env.HEDGE_SETTINGS) as Record<string, unknown>;
  const given = settings[authorityKey] as Omit<Reads, "repository"> | undefined;
  return { ...given ?? { events: [], lineage: { threads: [], complete: true }, answers: {}, settings: [JSON.stringify(withoutAuthority(env.HEDGE_SETTINGS))] }, repository };
}

export const threadMode = (env: Env, repository?: string) => authorize(readsOf(env, repository), { kind: "merge" });
export const decidesAlone = (env: Env, repository?: string) => threadMode(env, repository).mode !== "supervised";

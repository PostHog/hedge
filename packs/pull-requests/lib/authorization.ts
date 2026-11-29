import { existsSync, readFileSync } from "node:fs";
import { snapshotCurrent, snapshotFile } from "../../base/lib/settings-snapshot.ts";
import { agentRefusal, hubLedger, sameThread, type AskClass, type Env, type Ledger, type LedgerEvent, type ModeGrant, type Tier } from "./decision-ledger.ts";
import { askedAbove, askedFor, chainOf, counted, fullHeldAtAuto, grantedBy, grantFor, modeName, modes, sameGrant, settingsMode, stricter, t3Reader, unreadLedger, type Lineage, type Mode, type ResolvedMode, type T3Reader } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";

export type Target = { repository?: string; tier: Tier; name?: string };
export type Action = { kind: "decide"; class: AskClass; kinds?: string[]; prs: Target[] } | { kind: "merge"; repository?: string };
export type Answers = Record<string, ThreadWord[] | null>;
export type SettingsReads = { applied: string | null; current: boolean; session?: string };
export type Reads = { events: LedgerEvent[] | null; lineage: Lineage; answers: Answers; settings: SettingsReads };
export type Unread = { unread: string };
export type HoldName = "reads" | "ledger" | "lineage" | "card" | "settings" | "unheard" | "session" | "merge word" | "ungraded" | "panel" | "critical";
export type Hold = { name: HoldName; why: string; target?: string };
export type Authorization = ResolvedMode & { holds: Hold[]; alone: boolean };
type Authority = ResolvedMode & { unread: Hold[]; lowered: Hold[] };

const authorityKey = "pull-requests.authority";
const unreadNames: HoldName[] = ["reads", "ledger", "lineage", "card", "settings"];
export const isUnread = (hold: Hold) => unreadNames.includes(hold.name);

export function authorize(reads: Reads | Unread, action: Action): Authorization {
  if ("unread" in reads) return { mode: "supervised", from: reads.unread, holds: [{ name: "reads", why: reads.unread }], alone: false };
  const repositories = action.kind === "merge" ? [action.repository] : [...new Set(action.prs.map((pr) => pr.repository))];
  const authorities = (repositories.length ? repositories : [undefined]).map((repository) => authorityOf(reads, repository));
  const strictest = authorities.reduce((one, other) => stricter(one.mode, other.mode) === one.mode ? one : other);
  const unread = [...new Map(authorities.flatMap((one) => one.unread).map((hold) => [hold.why, hold])).values()];
  const rule = ruleHolds(strictest.mode, action);
  const holds = [...unread, ...rule.length ? [...strictest.lowered, ...rule] : []];
  return { mode: strictest.mode, from: strictest.from, holds, alone: holds.length === 0 && (action.kind === "merge" || strictest.mode !== "supervised") };
}

function ruleHolds(mode: Mode, action: Action): Hold[] {
  if (action.kind === "merge") return mode === "full" ? [] : [{ name: "merge word", why: `in mode ${mode} a merge waits on the user's merge word for its head` }];
  return action.prs.flatMap(({ tier, name }): Hold[] => {
    const refusal = agentRefusal(tier, action.class, action.kinds, mode !== "supervised");
    const target = name ? { target: name } : {};
    if (refusal === "ungraded") return [{ name: "ungraded", why: "the PR has no Tier line in its merge-risk callout at HEAD", ...target }];
    if (refusal === "panel") return [{ name: "panel", why: `in mode ${mode} a panel gap is the user's to accept`, ...target }];
    return refusal ? [{ name: "critical", why: `the PR is critical at HEAD, and in mode ${mode} an agent decides only process there`, ...target }] : [];
  });
}

function authorityOf(reads: Reads, repository?: string): Authority {
  if (!reads.events) return { ...unreadLedger, unread: [{ name: "ledger", why: "the decision ledger could not be read" }], lowered: [] };
  const chain = counted(reads.lineage);
  const { kept, unread, lowered } = heardGrants(reads, chain);
  const grant = grantFor(kept, chain);
  if (grant) {
    const said = `${grant.at.slice(0, 10)} in thread ${grant.thread}`;
    return { mode: grant.mode, from: grant.inherited ? `inherited from thread ${grant.for}, granted ${said}` : `granted ${said}`, unread, lowered };
  }
  if (!reads.lineage.complete) {
    const why = "the thread's lineage could not be read in full, so it has no grant of its own to go by";
    return { mode: "supervised", from: why, unread: [...unread, { name: "lineage", why }], lowered };
  }
  const defaults = defaultOf(reads.settings, repository);
  return { ...defaults, unread: [...unread, ...defaults.unread], lowered: [...lowered, ...defaults.lowered] };
}

function heardGrants(reads: Reads, chain: string[]) {
  let kept = reads.events ?? [];
  const unread: Hold[] = [];
  const lowered: Hold[] = [];
  for (let grant = grantFor(kept, chain); grant?.mode === "full" && !heard(grant, reads); grant = grantFor(kept, chain)) {
    const unheard = grant;
    const said = `the full grant of ${unheard.at.slice(0, 10)} in thread ${unheard.thread} counts not`;
    if (reads.answers[unheard.thread]) lowered.push({ name: "unheard", why: `${said}: that thread holds no card answer that matches it` });
    else unread.push({ name: "card", why: `${said}: T3 could not read that thread` });
    kept = kept.filter((event) => event.type !== "mode" || event.mode !== "full" || !sameGrant(event, unheard));
  }
  return { kept, unread, lowered };
}

const heard = (grant: ModeGrant, reads: Reads) => askedAbove(grant, reads.lineage) && (reads.answers[grant.thread] ?? []).some((answer) =>
  answer.id === grant.message && answer.source === "question" && Date.parse(answer.at) === Date.parse(grant.at)
  && sameThread(askedFor(answer.answered) ?? "", grant.for) && grantedBy(answer.text) === grant.mode);

const unreadSettings = (why: string): Authority => ({ mode: "supervised", from: why, unread: [{ name: "settings", why }], lowered: [] });

function defaultOf({ applied, current, session }: SettingsReads, repository?: string): Authority {
  if (applied === null) return unreadSettings("this machine has no applied settings: run hedge apply");
  if (!current) return unreadSettings("the profile's settings changed since the last hedge apply: run hedge apply");
  let base: ResolvedMode;
  let held: Mode;
  try {
    base = settingsMode(applied, repository);
    held = session === undefined ? base.mode : settingsMode(session, repository).mode === base.mode ? base.mode : stricter(base.mode, settingsMode(fullHeldAtAuto(session), repository).mode);
  } catch (error) {
    return unreadSettings(`the settings could not be read (${(error as Error).message})`);
  }
  if (held === base.mode) return { ...base, unread: [], lowered: [] };
  const why = `this session started with settings that give ${modeName(held)}`;
  return { mode: held, from: `${base.from}, held at ${held}: ${why}`, unread: [], lowered: [{ name: "session", why }] };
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

export function snapshotSettings(home: string): string | null {
  const file = snapshotFile(home);
  if (!existsSync(file)) return null;
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

export type Sources = { home: string; thread?: string; session?: string; current: () => Promise<boolean>; events: () => Promise<LedgerEvent[]>; reader: T3Reader };

export async function collectReads({ home, thread, session, current, events: read, reader }: Sources): Promise<Reads> {
  const events = await read().catch(() => null);
  const applied = snapshotSettings(home);
  const [threads, fresh] = await Promise.all([threadReads(thread, events, reader), applied === null ? false : current().catch(() => false)]);
  return { events: events && events.filter((event) => event.type === "mode"), ...threads, settings: { applied, current: fresh, ...session === undefined ? {} : { session } } };
}

const withoutAuthority = (text: string) => {
  const { [authorityKey]: _, ...rest } = JSON.parse(text) as Record<string, unknown>;
  return rest;
};

export async function authorizedEnv(home: string, env: Env, reader: T3Reader = t3Reader(home), ledger?: Pick<Ledger, "read">): Promise<Env> {
  if (!env.HEDGE_SETTINGS) return env;
  const plan = withoutAuthority(env.HEDGE_SETTINGS);
  const reads = await collectReads({
    home, thread: env.T3CODE_THREAD_ID || undefined, session: env.HEDGE_SESSION_SETTINGS || undefined, reader,
    current: () => snapshotCurrent(home, plan), events: () => (ledger ?? hubLedger(home, env)).read(),
  });
  return { ...env, HEDGE_SETTINGS: JSON.stringify({ ...plan, [authorityKey]: reads }) };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const answerFields = ["thread", "id", "text", "answered", "at", "source"];
const isAnswers = (value: unknown) => isRecord(value) && Object.values(value).every((words) => words === null || (Array.isArray(words) && words.every((word) => isRecord(word) && answerFields.every((field) => typeof word[field] === "string"))));
const isEvents = (value: unknown) => value === null || (Array.isArray(value) && value.every((event) => isRecord(event) && typeof event.type === "string"
  && (event.type !== "mode" || (modes.includes(event.mode as Mode) && ["for", "thread", "message", "at"].every((field) => typeof event[field] === "string")))));
const isSettings = (value: unknown) => isRecord(value) && (value.applied === null || typeof value.applied === "string") && typeof value.current === "boolean" && (value.session === undefined || typeof value.session === "string");

export function decodeReads(value: unknown): Reads | Unread {
  const malformed = { unread: "the reads Hedge collects for this command are malformed, so it cannot tell what the thread may do" };
  if (!isRecord(value) || !isEvents(value.events) || !isAnswers(value.answers) || !isSettings(value.settings)) return malformed;
  const lineage = value.lineage;
  if (!isRecord(lineage) || !isStrings(lineage.threads) || typeof lineage.complete !== "boolean") return malformed;
  return value as Reads;
}

export function readsOf(env: Env): Reads | Unread {
  if (!env.HEDGE_SETTINGS) throw new Error("run this command as hedge <command>, so it gets your settings");
  const settings = JSON.parse(env.HEDGE_SETTINGS) as Record<string, unknown>;
  if (!(authorityKey in settings)) return { unread: "this command ran without the reads Hedge collects for it, so it cannot tell what the thread may do: run it as hedge <command>" };
  return decodeReads(settings[authorityKey]);
}

export const threadMode = (env: Env, repository?: string) => authorize(readsOf(env), { kind: "merge", repository });
export const mayDecide = (env: Env, decisionClass: AskClass, prs: Target[], kinds?: string[]) => authorize(readsOf(env), { kind: "decide", class: decisionClass, kinds, prs });
export const decidesAlone = (env: Env, repository?: string) => mayDecide(env, "review", [{ repository, tier: "non-critical" }]).alone;

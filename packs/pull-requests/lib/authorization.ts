import { readFileSync, statSync } from "node:fs";
import { remoteHub } from "../../hub/lib/hub-transport.ts";
import { snapshotFile, snapshotText } from "../../base/lib/settings-snapshot.ts";
import { agentRefusal, askClasses, brakeDays, brakeOf, hubLedger, sameThread, validEvent, type AskClass, type Brake, type Env, type Ledger, type LedgerEvent, type ModeGrant, type Tier } from "./decision-ledger.ts";
import { askedAbove, askedFor, chainOf, counted, fullHeldAtAuto, grantedBy, grantFor, grantRowFor, modeName, modes, sameGrant, settingsMode, stricter, t3Reader, unreadLedger, type Lineage, type Mode, type ResolvedMode, type T3Reader } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";

export type Target = { repository?: string; tier: Tier; name?: string };
export type Recording = { recording?: true; council?: true };
export type GateFacts = { gaps: string[]; word: boolean };
export type Action = ({ kind: "decide"; class: AskClass; kinds?: string[]; prs: Target[] } & Recording) | { kind: "merge"; repository?: string; gate?: GateFacts };
export type Answers = Record<string, ThreadWord[] | null>;
export type Snapshot = { text: string | null; problem?: string };
export type Routes = { applied: string; session: string };
export type SettingsReads = { applied: string | null; current: boolean; session?: string; problem?: string; routes?: Routes };
export type Braked = Brake & { class: AskClass };
export type Reads = { events: ModeGrant[] | null; brakes: Braked[]; lineage: Lineage; answers: Answers; settings: SettingsReads };
export type Unread = { unread: string };
export type HoldName = "reads" | "ledger" | "lineage" | "card" | "settings" | "supervised" | "brake" | "council" | "merge word" | "ungraded" | "panel" | "critical";
export type Hold = { name: HoldName; why: string; step?: string; target?: string };
export type Authorization = ResolvedMode & { holds: Hold[] };
type Authority = ResolvedMode & { sources: Hold[] };

const authorityKey = "pull-requests.authority";
const sourceNames: HoldName[] = ["reads", "ledger", "lineage", "card", "settings"];
export const isUnread = (hold: Hold) => sourceNames.includes(hold.name);
export const alone = (answer: Authorization) => answer.holds.length === 0;

const wordClears: HoldName[] = ["card", "lineage"];
const t3Step = "run it again when T3 answers";
const applyStep = "run hedge apply; hedge update runs it after it moves the engine, so run it yourself when that apply failed";
const readsHold = (why: string): Hold => ({ name: "reads", why, step: "run it as hedge <command>" });

export function authorize(reads: Reads | Unread, action: Action): Authorization {
  if ("unread" in reads) return { mode: "supervised", from: reads.unread, holds: [readsHold(reads.unread)] };
  const repositories = action.kind === "merge" ? [action.repository] : [...new Set(action.prs.map((pr) => pr.repository))];
  const authorities = (repositories.length ? repositories : [undefined]).map((repository) => authorityOf(reads, repository));
  const strictest = authorities.reduce((one, other) => stricter(one.mode, other.mode) === one.mode ? one : other);
  const sources = [...new Map(authorities.flatMap((one) => one.sources).map((hold) => [`${hold.name}: ${hold.why}`, hold])).values()];
  const cleared = action.kind === "merge" && action.gate?.word ? sources.filter((hold) => !wordClears.includes(hold.name)) : sources;
  return { mode: strictest.mode, from: strictest.from, holds: [...cleared, ...ruleHolds(strictest.mode, action, reads.brakes)] };
}

function ruleHolds(mode: Mode, action: Action, brakes: Braked[]): Hold[] {
  if (action.kind === "merge") {
    if (mode === "full" || action.gate?.gaps.length === 0) return [];
    const gaps = action.gate ? `an agent accepted proof gaps of ${action.gate.gaps.join("; ")} itself, so ` : "";
    return [{ name: "merge word", why: `${gaps}in mode ${mode} a merge waits on the user's merge word for its head` }];
  }
  const supervised = mode === "supervised";
  const brake = action.recording ? brakes.find((one) => one.class === action.class) : undefined;
  return [...action.prs.flatMap(({ tier, name }): Hold[] => {
    const refusal = agentRefusal(tier, action.class, action.kinds, !supervised);
    const target = name ? { target: name } : {};
    if (refusal === "ungraded") return [{ name: "ungraded", why: "the PR has no Tier line in its merge-risk callout at HEAD", ...target }];
    if (refusal === "panel") return [{ name: "panel", why: `in mode ${mode} a panel gap is the user's to accept`, ...target }];
    return refusal ? [{ name: "critical", why: `the PR is critical at HEAD, and in mode ${mode} an agent decides only process there`, ...target }] : [];
  }), ...supervised ? [{ name: "supervised" as const, why: "in mode supervised the user decides every ask, so an agent records none alone" }] : [],
  ...brake ? [{ name: "brake" as const, why: `the user reversed decisions ${brake.ids[0]} and ${brake.ids[1]} within ${brakeDays} days`, step: "ask the user, and record their answer with hedge decision lift" }] : [],
  ...action.council && mode !== "full" ? [{ name: "council" as const, why: "the council decides a read the review arbiter escalates only in mode full" }] : []];
}

function authorityOf(reads: Reads, repository?: string): Authority {
  const chain = counted(reads.lineage);
  const settings = defaultOf(reads.settings, repository);
  const routes = reads.settings.routes;
  const ledger: Hold[] = [
    ...reads.events ? [] : [{ name: "ledger" as const, why: "the decision ledger could not be read", step: "run it again when the hub answers" }],
    ...routes && routes.applied !== routes.session ? [{ name: "ledger" as const, why: `the applied settings keep the decision ledger on ${routes.applied}, but this session's settings keep it on ${routes.session}, so a decision on one can be missing from the other`, step: "start a new session, so it runs with the applied settings" }] : [],
  ];
  const { kept, cards, notes } = heardGrants(reads, chain);
  const grant = reads.events ? grantFor(kept, chain) : undefined;
  const lineage: Hold[] = grant || reads.lineage.complete ? [] : [{ name: "lineage", why: "the thread's lineage could not be read in full, so it has no grant of its own to go by", step: t3Step }];
  const sources = [...ledger, ...settings.hold ? [settings.hold] : [], ...cards, ...lineage];
  const note = notes.length ? `; ${notes.join("; ")}` : "";
  if (grant) {
    const said = `${grant.at.slice(0, 10)} in thread ${grant.thread}`;
    return { mode: grant.mode, from: `${grant.inherited ? `inherited from thread ${grant.for}, granted ${said}` : `granted ${said}`}${note}`, sources };
  }
  if (!reads.events) return { ...unreadLedger, sources };
  if (lineage.length) return { mode: "supervised", from: lineage[0]!.why, sources };
  return { mode: settings.mode, from: `${settings.from}${note}`, sources };
}

function heardGrants(reads: Reads, chain: string[]) {
  let kept = reads.events ?? [];
  const cards: Hold[] = [];
  const notes: string[] = [];
  for (let found = grantRowFor(kept, chain); found?.row.mode === "full" && !heard(found.row, reads); found = grantRowFor(kept, chain)) {
    const unheard = found.row;
    const said = `the full grant of ${unheard.at.slice(0, 10)} in thread ${unheard.thread} counts not`;
    if (reads.answers[unheard.thread]) notes.push(`${said}: that thread holds no card answer that matches it`);
    else cards.push({ name: "card", why: `${said}: T3 could not read that thread`, step: t3Step });
    kept = kept.filter((event) => event !== unheard && (event.mode !== "full" || !sameGrant(event, unheard)));
  }
  return { kept, cards, notes };
}

const heard = (grant: ModeGrant, reads: Reads) => askedAbove(grant, reads.lineage) && (reads.answers[grant.thread] ?? []).some((answer) =>
  answer.id === grant.message && answer.source === "question" && Date.parse(answer.at) === Date.parse(grant.at)
  && sameThread(askedFor(answer.answered) ?? "", grant.for) && grantedBy(answer.text) === grant.mode);

type Default = ResolvedMode & { hold?: Hold };
const unreadSettings = (why: string): Default => ({ mode: "supervised", from: why, hold: { name: "settings", why, step: applyStep } });

function defaultOf({ applied, current, session, problem }: SettingsReads, repository?: string): Default {
  if (problem) return unreadSettings(`the applied settings could not be read (${problem})`);
  if (applied === null) return unreadSettings("this machine has no applied settings");
  if (!current) return unreadSettings("the profile's settings changed since the last hedge apply");
  let base: ResolvedMode;
  let held: Mode;
  try {
    base = settingsMode(applied, repository);
    held = session === undefined ? base.mode : settingsMode(session, repository).mode === base.mode ? base.mode : stricter(base.mode, settingsMode(fullHeldAtAuto(session), repository).mode);
  } catch (error) {
    return unreadSettings(`the settings could not be read (${(error as Error).message})`);
  }
  if (held === base.mode) return base;
  return { mode: held, from: `${base.from}, held at ${held}: this session started with settings that give ${modeName(held)}` };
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

export function readSnapshot(home: string): Snapshot {
  const file = snapshotFile(home);
  try {
    if ((statSync(file).mode & 0o777) !== 0o600) return { text: null, problem: "its file is not private to you" };
    return { text: readFileSync(file, "utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { text: null } : { text: null, problem: (error as Error).message };
  }
}

export type Sources = { snapshot: Snapshot; thread?: string; session?: string; current: (applied: string) => Promise<boolean>; events: () => Promise<LedgerEvent[]>; reader: T3Reader; route: (settings: string) => string | undefined };

export const ledgerRoute = (home: string) => (settings: string) => { try { return remoteHub(home, { HEDGE_SETTINGS: settings }) ?? "this machine"; } catch { return undefined; } };

export async function collectReads({ snapshot, thread, session, current, events: read, reader, route }: Sources): Promise<Reads> {
  const events = await read().catch(() => null);
  const applied = snapshot.text;
  const [threads, fresh] = await Promise.all([threadReads(thread, events, reader), applied === null ? false : current(applied).catch(() => false)]);
  const [appliedRoute, sessionRoute] = applied !== null && session !== undefined ? [route(applied), route(session)] : [];
  const routes = appliedRoute && sessionRoute ? { routes: { applied: appliedRoute, session: sessionRoute } } : {};
  const settings: SettingsReads = { applied, current: fresh, ...session === undefined ? {} : { session }, ...snapshot.problem ? { problem: snapshot.problem } : {}, ...routes };
  const brakes = events ? askClasses.flatMap((one) => { const brake = brakeOf(events, one); return brake ? [{ class: one, ...brake }] : []; }) : [];
  return { events: events && events.flatMap((event) => event.type === "mode" ? [event] : []), brakes, ...threads, settings };
}

const withoutAuthority = (text: string) => {
  const { [authorityKey]: _, ...rest } = JSON.parse(text) as Record<string, unknown>;
  return rest;
};

export async function authorizedEnv(home: string, env: Env, reader: T3Reader = t3Reader(home), ledger?: Pick<Ledger, "read">): Promise<Env> {
  if (!env.HEDGE_SETTINGS) return env;
  const plan = withoutAuthority(env.HEDGE_SETTINGS);
  const reads = await collectReads({
    snapshot: readSnapshot(home), thread: env.T3CODE_THREAD_ID || undefined, session: env.HEDGE_SESSION_SETTINGS || undefined, reader,
    current: async (applied) => applied === snapshotText(plan), events: () => (ledger ?? hubLedger(home, env)).read(), route: ledgerRoute(home),
  });
  return { ...env, HEDGE_SETTINGS: JSON.stringify({ ...plan, [authorityKey]: reads }) };
}

class Malformed extends Error {}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown) => { if (!isRecord(value)) throw new Malformed(); return value; };
const text = (value: unknown) => { if (typeof value !== "string") throw new Malformed(); return value; };
const flag = (value: unknown) => { if (typeof value !== "boolean") throw new Malformed(); return value; };
const list = (value: unknown) => { if (!Array.isArray(value)) throw new Malformed(); return value as unknown[]; };
const optional = <T>(value: unknown, decode: (value: unknown) => T) => value === undefined ? undefined : decode(value);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]) => { if (!(allowed as readonly unknown[]).includes(value)) throw new Malformed(); return value as T; };

const decodeGrant = (value: unknown): ModeGrant => {
  const row = record(value);
  if (!validEvent(row) || row.type !== "mode") throw new Malformed();
  return { type: "mode", mode: row.mode, for: row.for, words: row.words, thread: row.thread, message: row.message, machine: row.machine, at: row.at };
};

const decodeWord = (value: unknown): ThreadWord => {
  const word = record(value);
  return { thread: text(word.thread), id: text(word.id), text: text(word.text), answered: text(word.answered), at: text(word.at), source: oneOf(word.source, ["question", "typed"] as const) };
};

const decodeBrake = (value: unknown): Braked => {
  const brake = record(value);
  const ids = list(brake.ids).map(text);
  const at = text(brake.at);
  if (ids.length !== 2 || !Number.isFinite(Date.parse(at))) throw new Malformed();
  return { class: oneOf(brake.class, askClasses), ids: [ids[0]!, ids[1]!], at };
};

const decodeSettings = (value: unknown): SettingsReads => {
  const settings = record(value);
  const session = optional(settings.session, text);
  const problem = optional(settings.problem, text);
  const routes = optional(settings.routes, (value) => { const given = record(value); return { applied: text(given.applied), session: text(given.session) }; });
  return { applied: settings.applied === null ? null : text(settings.applied), current: flag(settings.current), ...session === undefined ? {} : { session }, ...problem === undefined ? {} : { problem }, ...routes ? { routes } : {} };
};

export function decodeReads(value: unknown): Reads | Unread {
  try {
    const reads = record(value);
    const lineage = record(reads.lineage);
    const answers = Object.fromEntries(Object.entries(record(reads.answers)).map(([thread, words]) => [thread, words === null ? null : list(words).map(decodeWord)]));
    return {
      events: reads.events === null ? null : list(reads.events).map(decodeGrant),
      brakes: list(reads.brakes).map(decodeBrake),
      lineage: { threads: list(lineage.threads).map(text), complete: flag(lineage.complete) },
      answers, settings: decodeSettings(reads.settings),
    };
  } catch {
    return { unread: "the reads Hedge collects for this command are malformed, so it cannot tell what the thread may do" };
  }
}

export function readsOf(env: Env): Reads | Unread {
  if (!env.HEDGE_SETTINGS) throw new Error("run this command as hedge <command>, so it gets your settings");
  let settings: unknown;
  try { settings = JSON.parse(env.HEDGE_SETTINGS); } catch { return { unread: "this command's settings are not JSON, so it cannot tell what the thread may do" }; }
  if (!isRecord(settings) || !(authorityKey in settings)) return { unread: "this command ran without the reads Hedge collects for it, so it cannot tell what the thread may do" };
  return decodeReads(settings[authorityKey]);
}

export const threadMode = (env: Env, repository?: string) => authorize(readsOf(env), { kind: "merge", repository });
export const mayDecide = (env: Env, decisionClass: AskClass, prs: Target[], kinds?: string[], recording: Recording = {}) => authorize(readsOf(env), { kind: "decide", class: decisionClass, kinds, prs, ...recording });
export const decidingAlone = (repository?: string): Action => ({ kind: "decide", class: "review", prs: [{ repository, tier: "non-critical" }] });
export const decidesAlone = (env: Env, repository?: string) => alone(authorize(readsOf(env), decidingAlone(repository)));

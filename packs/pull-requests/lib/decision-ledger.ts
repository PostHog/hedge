import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { checkParents } from "../../../src/files/install.ts";
import { waitLock } from "../../../src/lock.ts";
import { hedgeOnHub, HubUnreachable, remoteHub, runSsh, type Env, type Ssh, type SshResult } from "../../hub/lib/hub-transport.ts";

export const askClasses = ["proof-gap", "review", "merge", "deploy", "secret", "design", "scope", "status"] as const;
export type AskClass = (typeof askClasses)[number];
export const marks = ["👤", "👍", "🤖"] as const;
export type Mark = (typeof marks)[number];
export type UsersMark = "👤" | "👍";
export type Effect = "accept" | "keep-owed";

export type Decision = {
  id: string; at: string; class: AskClass; mark: Mark; question: string; answer: string;
  rejected?: string; reason?: string;
  scope: { prs: string[]; kinds?: string[]; condition?: string };
  effect?: Effect;
  where: { thread: string; message?: string; machine: string; link?: string };
};
export type Reversal = { type: "reverse"; id: string; words: string; thread?: string; message?: string; comment?: string; machine: string; at: string };
type GrantRow = { type: "mode"; mode: "supervised" | "auto" | "full"; words: string; thread: string; message: string; machine: string; at: string };
export type ModeGrant = GrantRow & { for: string };
export type RepoGrant = GrantRow & { repo: string };
export const isScope = (scope: string) => /^(?:\*|[A-Za-z0-9][\w-]*\/(?:\*|(?!\.+$)[\w.-]+))$/.test(scope);
export type GateResult = { type: "gate"; repository: string; pr: number; commit: string; passed: boolean; machine: string; at: string; landed?: boolean; onEnd?: true; agentGaps?: string[]; seenGaps?: string[] };
export type LedgerEvent =
  | { type: "decide"; decision: Decision }
  | { type: "void"; id: string; reason: string; at: string }
  | Reversal
  | ModeGrant
  | RepoGrant
  | GateResult;

export const gateOverride = "gate-override";
export const overrideChoice = "Override the gate";
export const mergeCardChoice = "Merge";
export const keepOpenChoice = "Keep it open";
export const normalized = (text: string) => text.toLowerCase().replace(/[`*_"“”‘’']/g, "").replace(/\s+/g, " ").trim();
export const keptOpen = (answer: string) => [keepOpenChoice, `${keepOpenChoice} (Recommended)`].map(normalized).includes(normalized(answer.replace(/^\d{4}-\d{2}-\d{2}\s+/, "")));
const heldAt = (at: string) => Number.isNaN(Date.parse(at)) ? Infinity : Date.parse(at);

export function keptOpenSince(decision: DecisionState): number | undefined {
  if (decision.class !== "merge") return undefined;
  const first = decision.reversed ?? decision;
  return first.mark === "👤" && keptOpen(first.answer) ? heldAt(decision.at) : undefined;
}
export const mergeCardCondition = (head: string) => `${head}: merge card`;
export const mergeCardQuestion = ({ repository, pr }: PrRef, head: string, held: string[] = []) =>
  `Merge [${repository}#${pr}](https://github.com/${repository}/pull/${pr}) at ${head}?${held.length ? ` An agent accepted ${held.join(", ")}.` : ""}`;
const heldList = /^ an agent accepted d-[a-z0-9]+(?: for [a-z-]+(?:\/[a-z-]+)*)?(?:, d-[a-z0-9]+(?: for [a-z-]+(?:\/[a-z-]+)*)?)*\.$/;
export function isMergeCard(question: string, ref: PrRef, head: string): boolean {
  const asked = question.replace(/\s+/g, " ").trim().toLowerCase();
  const card = mergeCardQuestion(ref, head).toLowerCase();
  return asked === card || (asked.startsWith(card) && heldList.test(asked.slice(card.length)));
}
export const namesHead = (text: string, head: string) => new RegExp(`(?<![0-9a-f])${head}(?![0-9a-f])`, "i").test(text);
export const namesId = (text: string, id: string) => new RegExp(`(?<![\\w-])${id.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`).test(text);

export { HubUnreachable, type Env, type Ssh, type SshResult };

export type Ledger = { read(): Promise<LedgerEvent[]>; append(...events: LedgerEvent[]): Promise<void> };
const lines = (events: LedgerEvent[]) => events.map((event) => JSON.stringify(event) + "\n").join("");

const relativePath = ".local/state/hedge/decisions.jsonl";
export const ledgerPath = (home: string) => join(home, relativePath);

const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isRef = (value: string) => refPattern.test(value);
const isFilled = (value: unknown): value is string => isText(value) && value.trim() !== "";
const isTime = (value: unknown): value is string => isText(value) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value));

type RawEvent = { type?: unknown; mode?: unknown; for?: unknown; repo?: unknown; repository?: unknown; pr?: unknown; commit?: unknown; passed?: unknown; machine?: unknown; id?: unknown; class?: unknown; reason?: unknown; words?: unknown; at?: unknown; thread?: unknown; message?: unknown; comment?: unknown; decision?: Partial<Record<keyof Decision, unknown>> } | null;
const inThread = (event: NonNullable<RawEvent>) => isFilled(event.words) && isTime(event.at) && isFilled(event.thread) && isFilled(event.message);
const heardEvent = (event: NonNullable<RawEvent>) => inThread(event) || (isFilled(event.words) && isTime(event.at) && isFilled(event.comment));

export function validEvent(value: unknown): value is LedgerEvent {
  const event = value as RawEvent;
  if (event?.type === "void") return isText(event.id) && isText(event.reason);
  if (event?.type === "reverse") return isFilled(event.id) && heardEvent(event);
  if (event?.type === "mode") return ["supervised", "auto", "full"].includes(event.mode as string) && (("for" in event) !== ("repo" in event)) && ("for" in event ? isFilled(event.for) : isText(event.repo) && isScope(event.repo)) && isFilled(event.machine) && inThread(event);
  if (event?.type === "gate") {
    return isText(event.repository) && /^[\w.-]+\/[\w.-]+$/.test(event.repository) && Number.isInteger(event.pr) && (event.pr as number) > 0
      && isText(event.commit) && /^[0-9a-f]{40}$/.test(event.commit) && typeof event.passed === "boolean" && isFilled(event.machine) && isTime(event.at);
  }
  const decision = event?.type === "decide" ? event.decision : undefined;
  if (!decision || !isText(decision.id) || !isText(decision.at) || !isText(decision.question) || !isText(decision.answer)) return false;
  if (!(askClasses as readonly unknown[]).includes(decision.class) || !(marks as readonly unknown[]).includes(decision.mark)) return false;
  if (decision.effect !== undefined && decision.effect !== "accept" && decision.effect !== "keep-owed") return false;
  const scope = decision.scope as Decision["scope"] | undefined;
  const where = decision.where as Decision["where"] | undefined;
  return isTexts(scope?.prs) && scope.prs.length > 0 && scope.prs.every(isRef) && (scope.kinds === undefined || isTexts(scope.kinds)) && isText(where?.thread);
}

function parseEvents(text: string): LedgerEvent[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const event: unknown = JSON.parse(line);
      return validEvent(event) ? [event] : [];
    } catch { return []; }
  });
}

export type LedgerClock = { now(): number; sleep(ms: number): Promise<void> };
const realClock: LedgerClock = { now: () => performance.now(), sleep: Bun.sleep };
const lockRelativePath = ".local/state/hedge/decisions.lock";
export const ledgerLockPath = (home: string) => join(home, lockRelativePath);
const ledgerLockWaitMs = 5_000;
const ledgerLockPollMs = 25;

const holding = Symbol("decisions.lock");
export type LedgerHeld = { readonly path: string; readonly [holding]: () => boolean };

export class LedgerBusy extends Error {}

function syncDir(dir: string) {
  const file = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(file); } finally { closeSync(file); }
}

export async function withLedgerLock<T>(home: string, work: (held: LedgerHeld) => Promise<T> | T, clock: LedgerClock = realClock): Promise<T> {
  await checkParents(home, lockRelativePath);
  mkdirSync(dirname(ledgerLockPath(home)), { recursive: true, mode: 0o700 });
  await checkParents(home, lockRelativePath);
  const lock = await waitLock(ledgerLockPath(home), clock.sleep, ledgerLockWaitMs, ledgerLockPollMs, clock.now);
  if (!lock) throw new LedgerBusy(`another Hedge process held ${ledgerLockPath(home)} for ${ledgerLockWaitMs / 1000} seconds, so nothing was written. Run the same command again`);
  let held = true;
  try {
    return await work({ path: ledgerPath(home), [holding]: () => held && lock.atPath() });
  } finally {
    held = false;
    lock.release();
  }
}

function openLedger(path: string) {
  try { return openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`Will not write the decision ledger through a symlink: ${path}`);
    throw error;
  }
}

function endsMidLine(file: number) {
  const { size } = fstatSync(file);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  return readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
}

function writeAll(file: number, text: string) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) {
    const written = writeSync(file, bytes, at);
    if (!(written > 0)) throw new Error("a write to the decision ledger made no progress");
    at += written;
  }
}

export function appendUnder(held: LedgerHeld, events: LedgerEvent[]) {
  if (!held[holding]()) throw new Error("appendUnder needs the decisions.lock that withLedgerLock still holds at its path, so nothing was written");
  if (!events.length) return;
  const unwritable = events.findIndex((event) => !writableEvent(event));
  if (unwritable >= 0) throw new Error(`event ${unwritable + 1} of ${events.length} is not a whole decision ledger event. Nothing was written`);
  const file = openLedger(held.path);
  try {
    if (!fstatSync(file).isFile()) throw new Error(`${held.path} is not a regular file`);
    writeAll(file, (endsMidLine(file) ? "\n" : "") + lines(events));
    try {
      fsyncSync(file);
      for (let dir = dirname(held.path), left = 4; left > 0; dir = dirname(dir), left--) syncDir(dir);
    } catch (error) { throw new Error(unsyncedReason((error as Error).message)); }
  } finally { closeSync(file); }
}

const unsyncedReason = (cause: string) => `the events are in the decision ledger but not synced to disk (${cause}). Look for them in ~/.local/state/hedge/decisions.jsonl on the machine that holds the decision ledger before you run the same command again`;

export function localLedger(home: string, clock: LedgerClock = realClock): Ledger {
  const path = ledgerPath(home);
  return {
    read: async () => {
      try { return parseEvents(await readFile(path, "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    },
    append: (...events) => withLedgerLock(home, (held) => appendUnder(held, events), clock),
  };
}

const keysWithin = (value: object, allowed: readonly string[]) => Object.keys(value).every((key) => allowed.includes(key));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);

function writableDecision(value: unknown): boolean {
  if (!isRecord(value) || "voided" in value || "reversed" in value) return false;
  const { scope, where } = value;
  return isFilled(value.id) && isTime(value.at) && isText(value.question) && isText(value.answer)
    && optional(value.rejected, isText) && optional(value.reason, isText)
    && isRecord(scope) && keysWithin(scope, ["prs", "kinds", "condition"]) && optional(scope.kinds, isTexts) && optional(scope.condition, isText)
    && isRecord(where) && isFilled(where.machine) && optional(where.message, isText) && optional(where.link, isText);
}

function writableGate(event: Record<string, unknown>): boolean {
  return optional(event.landed, (value) => typeof value === "boolean") && optional(event.onEnd, (value) => value === true)
    && optional(event.agentGaps, isTexts) && optional(event.seenGaps, isTexts);
}

export function writableEvent(value: unknown): value is LedgerEvent {
  if (!validEvent(value) || !isRecord(value)) return false;
  if (value.type === "decide") return writableDecision(value.decision);
  if (value.type === "void") return isFilled(value.id) && isTime(value.at);
  if (value.type === "reverse") return isFilled(value.machine) && optional(value.thread, isText) && optional(value.message, isText) && optional(value.comment, isText);
  if (value.type === "gate") return writableGate(value);
  return true;
}

export function sentEvents(text: string, count: number): LedgerEvent[] {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("--events takes the number of events sent, 1 or more");
  if (!text.endsWith("\n")) throw new Error("the events end mid-line, so the connection likely dropped. Nothing was written");
  const sent = text.slice(0, -1).split("\n");
  if (sent.length !== count) throw new Error(`${sent.length} lines came, not the ${count} sent. Nothing was written`);
  return sent.map((line, index) => {
    let event: unknown;
    try { event = JSON.parse(line); } catch { throw new Error(`line ${index + 1} is not JSON. Nothing was written`); }
    if (!writableEvent(event)) throw new Error(`line ${index + 1} is not a whole decision ledger event. Nothing was written`);
    return event;
  });
}

const remoteFile = `"$HOME/${relativePath}"`;

export const ledgerBusyExit = 75;
export const appendedLine = (count: number) => `appended ${count}`;
const unknownAppend = ({ code, stdout, stderr }: SshResult) => (code === 1 && /\bUnknown command append\b/.test(stderr)) || (code === 2 && /^hedge: unknown command decision$/m.test(stdout));
const lastLine = (text: string) => text.trim().split("\n").at(-1);
const answered = ({ code, stdout, stderr }: SshResult) => code > 0 && code < 128 && code !== ledgerBusyExit
  ? `${stderr}\n${stdout}`.split("\n").find((line) => /^hedge[: ]/.test(line)) ?? (lastLine(stderr) || lastLine(stdout) || `exit ${code}`)
  : undefined;

function sshLedger(hub: string, ssh: Ssh): Ledger {
  const unreachable = ({ stderr }: SshResult) => new HubUnreachable(`hub ${hub} unreachable over SSH${stderr.trim() ? ` (${stderr.trim().split("\n").at(-1)})` : ""}`);
  return {
    read: async () => {
      const result = await ssh(hub, `f=${remoteFile}; [ ! -e "$f" ] || cat "$f"`);
      if (result.code !== 0) throw unreachable(result);
      return parseEvents(result.stdout);
    },
    append: async (...events) => {
      if (!events.length) return;
      const result = await ssh(hub, hedgeOnHub(hub, ["decision", "append", "--events", String(events.length)]), lines(events));
      if (result.code === 0 && result.stdout.split("\n").includes(appendedLine(events.length))) return;
      if (result.code === 0) throw new HubUnreachable(`the hub ${hub} ended the append without saying it synced the events`);
      if (result.code === ledgerBusyExit) throw new LedgerBusy(`the hub ${hub} held decisions.lock for ${ledgerLockWaitMs / 1000} seconds, so nothing was written. Run the same command again`);
      if (unknownAppend(result)) throw new Error(`the hub ${hub} runs a Hedge too old to take decision ledger appends, so nothing was written. Run hedge update on ${hub}, then run the same command again`);
      const answer = answered(result);
      if (answer) throw new Error(`the hub ${hub} answered the append with an error: ${answer.replace(/^hedge: /, "")}`);
      throw unreachable(result);
    },
  };
}


export function hubLedger(home: string, env: Env, ssh: Ssh = runSsh): Ledger & { source: string } {
  const hub = remoteHub(home, env);
  return hub ? { ...sshLedger(hub, ssh), source: `hub:${hub}` } : { ...localLedger(home), source: "local" };
}

export const thisMachine = (env: Env) => env.CODER_WORKSPACE_NAME?.trim() || hostname();

export type DecisionState = Decision & { voided?: { reason: string; at: string }; reversed?: { at: string; mark: Mark; answer: string; rejected?: string } };

const threadKey = (thread: string) => thread.slice(thread.lastIndexOf(":") + 1);
export const sameThread = (a: string, b: string) => threadKey(a) === threadKey(b);

export const messageKey = ({ thread, message }: Decision["where"]) => message && `${thread}/${message}`;

export type AnswerUse = { decision: string } | { reversal: string };
const reversalKey = (reversal: Reversal) => reversal.thread !== undefined && reversal.message !== undefined ? `${reversal.thread}/${reversal.message}` : undefined;

function replay(events: LedgerEvent[]) {
  const decisions = new Map<string, DecisionState>();
  const answers = new Map<string, AnswerUse>();
  const unheard = new Set<string>();
  for (const event of events) {
    if (event.type === "gate" || event.type === "mode") continue;
    if (event.type === "decide") {
      const message = messageKey(event.decision.where);
      if (decisions.has(event.decision.id) || (message && answers.has(message))) continue;
      if (message) answers.set(message, { decision: event.decision.id });
      decisions.set(event.decision.id, { ...event.decision });
    } else if (event.type === "void") {
      if (unheard.has(`${event.id}@${event.at}`)) continue;
      const decision = decisions.get(event.id);
      if (decision && !decision.reversed) decision.voided = { reason: event.reason, at: event.at };
    } else {
      const decision = decisions.get(event.id);
      const answer = reversalKey(event);
      if (answer && answers.has(answer)) { unheard.add(`${event.id}@${event.at}`); continue; }
      if (!decision || decision.reversed || decision.voided) continue;
      if (answer) answers.set(answer, { reversal: event.id });
      const { rejected, ...rest } = decision;
      decisions.set(event.id, { ...rest, mark: "👤", answer: event.words, reversed: { at: event.at, mark: decision.mark, answer: decision.answer, ...rejected ? { rejected } : {} } });
    }
  }
  return { decisions: [...decisions.values()], answers };
}

export const fold = (events: LedgerEvent[]): DecisionState[] => replay(events).decisions;
export const answerUse = (events: LedgerEvent[], message: string | undefined) => message === undefined ? undefined : replay(events).answers.get(message);

export type PrRef = { repository: string; pr: number };
const refPattern = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/;

export function prRef(value: string): PrRef {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull|issues)\/([1-9]\d*)\/?$/.exec(value) ?? refPattern.exec(value);
  if (!match) throw new Error(`--pr takes owner/repo#number or a PR URL, not ${value}`);
  return { repository: match[1]!, pr: Number(match[2]) };
}

export const refText = ({ repository, pr }: PrRef) => `${repository}#${pr}`;
const sameRef = (a: PrRef, b: PrRef) => a.repository.toLowerCase() === b.repository.toLowerCase() && a.pr === b.pr;
export const covers = (decision: Decision, ref: PrRef) => decision.scope.prs.some((text) => sameRef(prRef(text), ref));

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function namesPr(question: string, { repository, pr }: PrRef) {
  const [owner, repo] = repository.split("/").map(escape) as [string, string];
  const patterns = [
    `(?<![\\w./-])(?:(?:${owner}/)?${repo})?#${pr}(?!\\d)`,
    `(?<![\\w./-])(?:https?://)?(?:www\\.)?github\\.com/${owner}/${repo}/(?:pull|issues)/${pr}(?!\\d)`,
  ];
  return patterns.some((pattern) => new RegExp(pattern, "i").test(question));
}

export const namesKind = (question: string, kind: string) => new RegExp(`(?<![\\w-])${escape(kind)}(?![\\w-])`, "i").test(question);

const who = (mark: Mark) => mark === "🤖" ? "agent" : "the user";

const rejectedText = (rejected: string | undefined) => rejected ? ` Rejected: ${rejected}.` : "";

export function decisionLine(decision: DecisionState) {
  const { reversed } = decision;
  const replaced = reversed ? ` (reversed ${reversed.at.slice(0, 10)} from ~~${reversed.mark} ${reversed.answer}${rejectedText(reversed.rejected)}~~)` : "";
  const state = decision.voided ? ` voided: ${decision.voided.reason}` : "";
  return `- ${decision.mark} **${decision.question}** ${decision.answer}${rejectedText(decision.rejected)}${replaced} (${who(decision.mark)}, ${decision.class}, thread ${decision.where.thread}) [${decision.id}]${state}`;
}

export const live = (decision: DecisionState) => !decision.voided && !decision.reversed;
export const isUsers = (decision: Decision) => decision.mark === "👤" || decision.mark === "👍";
const gapDecision = (decision: DecisionState, ref: PrRef, kind: string, effect: Effect) =>
  live(decision) && decision.class === "proof-gap" && decision.effect === effect && decision.scope.kinds?.includes(kind) && covers(decision, ref);

export function usersAcceptance(decisions: DecisionState[], ref: PrRef, kind: string) {
  return decisions.findLast((decision) => isUsers(decision) && gapDecision(decision, ref, kind, "accept"));
}

export function agentsAcceptance(decisions: DecisionState[], ref: PrRef, kind: string) {
  return decisions.findLast((decision) => decision.mark === "🤖" && gapDecision(decision, ref, kind, "accept"));
}

export function keptOwed(decisions: DecisionState[], ref: PrRef, kind: string) {
  return decisions.findLast((decision) => isUsers(decision) && gapDecision(decision, ref, kind, "keep-owed"));
}

export type Tier = "critical" | "non-critical" | "ungraded";

export const riskCalloutOf = (body: string) => /<!--\s*merge-risk\s*-->([\s\S]*?)<!--\s*\/merge-risk\s*-->/.exec(body)?.[1];

const rollbackCostHigh = /^[\s>*-]*Rollback cost\s*\**\s*:[^\w\n]*high\b/im;
const oneWayDoorBullet = /^[\s>]*[-*]\s*\**one-way door\**\s*:/im;

export function isOneWayDoor(callout: string) {
  const declaration = callout.split("\n").find((line) => /Merge risk:/i.test(line)) ?? "";
  return /\bone-way door\b/i.test(declaration) || rollbackCostHigh.test(callout) || oneWayDoorBullet.test(callout);
}

export function tierOf(body: string): Tier {
  const callout = riskCalloutOf(body);
  const line = callout && /^[\s>*-]*\**Tier\**:\**\s*\**\s*(non-critical|critical)\b/im.exec(callout);
  return line ? line[1]!.toLowerCase() as Tier : "ungraded";
}

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { answeredCap } from "../../base/lib/t3/index.ts";
import { HubUnreachable, remoteHub, runSsh, type Env, type Ssh, type SshResult } from "../../hub/lib/hub-transport.ts";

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
export const proofKinds = ["live-run", "ui-walk", "prod-shape", "cross-version", "shadow-diff", "post-deploy-watch", "dev-observed"] as const;
export const gapKinds = [...proofKinds, "ci", "judge", "panel"] as const;
const anyLink = /<[a-z][\w+.-]*:\/\/[^\s<>]+>|(?<![\w.\/@-])(?:[a-z][\w+.-]*:\/\/|(?:www\.)?github\.com\/)[^\s<>()[\]"'`]+/gi;
const shortRef = /(?<![\w.\/)-])(?:([\w.-]+)\/)?([\w.-]+)?#(\d+)(?!\d)/g;
const githubHosts = new Set(["github.com", "www.github.com"]);
const namePart = /^(?!\.\.?$)[\w.-]+$/;
type PrMention = { repository?: string; name?: string; pr: number };
const withoutProse = (link: string): string => {
  const trimmed = link.replace(/[,:;!?*_~]+$|(?<![\/.])\.$/, "");
  return trimmed === link ? link : withoutProse(trimmed);
};
const linkMention = (raw: string): PrMention[] => {
  const link = withoutProse(raw.replace(/^<(.*)>$/, "$1"));
  const url = URL.parse(/^[a-z][\w+.-]*:\/\//i.test(link) ? link : `https://${link}`);
  if (!url || !/^https?:$/.test(url.protocol) || !githubHosts.has(url.hostname) || url.port || url.username || url.password) return [];
  const [owner = "", repo = "", kind = "", number = ""] = url.pathname.split("/").slice(1);
  const plainPath = !/\\|\/\.{1,2}(?=\/|$)|%/.test(link.split(/[?#]/)[0]!);
  if (plainPath && namePart.test(owner) && namePart.test(repo) && /^(?:pull|issues)$/i.test(kind) && /^\d+$/.test(number)) return [{ repository: `${owner}/${repo}`, pr: Number(number) }];
  return /\/(?:pull|issues)(?:\/|$)/i.test(link) ? [{ pr: Number.NaN }] : [];
};
const prMentions = (text: string): PrMention[] => [
  ...[...text.matchAll(anyLink)].flatMap(([link]) => linkMention(link)),
  ...[...text.replace(anyLink, " ").matchAll(shortRef)].map((match) => match[1] ? { repository: `${match[1]}/${match[2]}`, pr: Number(match[3]) } : { ...match[2] ? { name: match[2] } : {}, pr: Number(match[3]) }),
];
const refersTo = (mention: PrMention, ref: PrRef) => mention.pr === ref.pr && (mention.repository ? sameRepository(mention.repository, ref.repository) : !mention.name || sameRepository(mention.name, ref.repository.split("/")[1]!));
const sameRepository = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const namesPr = (question: string, ref: PrRef) => prMentions(question).some((mention) => refersTo(mention, ref));
export const namesAnyPr = (text: string) => prMentions(text).length > 0;
export function onlyPr(text: string): PrRef | undefined {
  const mentions = prMentions(text);
  const named = mentions.find((mention): mention is PrRef => mention.repository !== undefined);
  return named && mentions.every((mention) => refersTo(mention, named)) ? named : undefined;
}
export const namesFullSha = (text: string) => /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i.test(text);
const heldId = String.raw`d-[a-z0-9]+(?: for [a-z-]+(?:\/[a-z-]+)*)?`;
const plain = (question: string) => question.replace(/\s+/g, " ").trim();

const pullUrl = String.raw`https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?`;
const refForm = String.raw`(?:[\w.-]+\/[\w.-]+#\d+|${pullUrl}|\[(?:(?:[\w.-]+\/)?[\w.-]+)?#\d+\]\(${pullUrl}\))`;
const prSlot = String.raw`${refForm}(?: \(${refForm}\))?`;
const headSlot = String.raw`at (?:(?:its |the )?head )?(?<head>[0-9a-f]{40})`;
const kind = `(?:${gapKinds.join("|")})`;
const heldItem = String.raw`(?:${heldId}|d-[a-z0-9]+ \(${kind}(?:\/${kind})*\)|\(${heldId}\))`;
const heldClause = String.raw`,? (?:with|accepting) (?:the )?(?:agent-accepted )?(?:(?<labels>${kind}(?:(?:, | and )${kind})*) )?(?:gaps? )?(?:accepted )?${heldItem}(?:(?:,? and |, )${heldItem})*(?: accepted)?`;
const heldTail = String.raw`(?<tail> an agent accepted ${heldId}(?:, ${heldId})*\.)?`;
const mergeShape = new RegExp(String.raw`^(?:(?:should|shall|can|may) (?:i|we) |ready to )?merge (?:(?:the )?(?:pr|pull request) )?${prSlot} ${headSlot}(?<rest>${heldClause})?\?${heldTail}$`, "i");
const levelShape = new RegExp(String.raw`^(?:which|what) review level (?:does|should|will) ${prSlot}(?: ${headSlot})? get\?$`, "i");

function card(question: string, shape: RegExp, ref: PrRef) {
  const asked = onlyPr(question);
  if (question.length >= answeredCap || !asked || !sameRef(asked, ref)) return undefined;
  return shape.exec(plain(question))?.groups ?? undefined;
}

export function isLevelCard(question: string, ref: PrRef, head?: string) {
  const asked = card(question, levelShape, ref);
  return asked !== undefined && (asked.head === undefined || asked.head.toLowerCase() === head?.toLowerCase());
}

const heldReference = new RegExp(String.raw`(?<![\w-])(d-[a-z0-9]+)(?: for ([a-z-]+(?:\/[a-z-]+)*)| \((${kind}(?:\/${kind})*)\))?(?![\w-])`, "gi");
const heldIn = (text = "") => [...text.matchAll(heldReference)].map(([, id, named, listed]) => `${id}${named ?? listed ? ` for ${named ?? listed}` : ""}`.toLowerCase());
const kindsOf = (names: string[]) => new Set(names.flatMap((name) => name.split(" for ")[1]?.split("/") ?? []));
function readHeld(groups: Record<string, string | undefined> | undefined) {
  const clause = heldIn(groups?.rest);
  const labels = groups?.labels?.toLowerCase().split(/, | and /);
  const only = clause.length === 1 && !clause[0]!.includes(" for ") ? clause[0] : undefined;
  const named = labels && only ? [`${only} for ${labels.join("/")}`] : clause;
  const kinds = kindsOf(named);
  const agree = !labels || (kinds.size === new Set(labels).size && labels.every((label) => kinds.has(label)));
  return { names: [...new Set([...named, ...heldIn(groups?.tail)])], agree };
}
export const heldNames = (question: string) => readHeld(mergeShape.exec(plain(question))?.groups).names;
const heldKey = (name: string) => { const [id, kinds] = name.toLowerCase().split(" for "); return kinds ? `${id} for ${[...new Set(kinds.split("/"))].sort().join("/")}` : id!; };
export const inLedgerOrder = (names: string[], decisions: Decision[]) => names.map((name) => {
  const id = name.split(" for ")[0]!;
  const kinds = decisions.find((decision) => decision.id === id)?.scope.kinds;
  const stored = kinds?.length ? `${id} for ${kinds.join("/")}` : id;
  return heldKey(stored) === heldKey(name) ? stored : name;
});
export const namesHeld = (question: string, name: string) => heldNames(question).map(heldKey).includes(heldKey(name));
export function isMergeCard(question: string, ref: PrRef, head: string) {
  const asked = card(question, mergeShape, ref);
  const held = readHeld(asked);
  return asked?.head?.toLowerCase() === head.toLowerCase() && held.agree && mergeCardQuestion(ref, head, held.names).length < answeredCap;
}
export const namesHead = (text: string, head: string) => new RegExp(`(?<![0-9a-f])${head}(?![0-9a-f])`, "i").test(text);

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

function validEvent(value: unknown): value is LedgerEvent {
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

export function localLedger(home: string): Ledger {
  const path = ledgerPath(home);
  return {
    read: async () => {
      try { return parseEvents(await readFile(path, "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    },
    append: async (...events) => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const torn = await readFile(path, "utf8").then((text) => text !== "" && !text.endsWith("\n"), () => false);
      await appendFile(path, (torn ? "\n" : "") + lines(events), { mode: 0o600 });
    },
  };
}

const remoteFile = `"$HOME/${relativePath}"`;

function sshLedger(hub: string, ssh: Ssh): Ledger {
  const unreachable = ({ stderr }: SshResult) => new HubUnreachable(`hub ${hub} unreachable over SSH${stderr.trim() ? ` (${stderr.trim().split("\n").at(-1)})` : ""}`);
  return {
    read: async () => {
      const result = await ssh(hub, `f=${remoteFile}; [ ! -e "$f" ] || cat "$f"`);
      if (result.code !== 0) throw unreachable(result);
      return parseEvents(result.stdout);
    },
    append: async (...events) => {
      const result = await ssh(hub, `umask 077 && f=${remoteFile} && mkdir -p "$(dirname "$f")" && t=$(mktemp "$f.XXXXXX") && { [ ! -s "$f" ] || [ -z "$(tail -c 1 "$f")" ] || printf '\\n' >> "$t"; } && cat >> "$t" && cat "$t" >> "$f"; s=$?; rm -f "$t"; exit $s`, lines(events));
      if (result.code !== 0) throw unreachable(result);
    },
  };
}

export function hubLedger(home: string, env: Env, ssh: Ssh = runSsh): Ledger {
  const hub = remoteHub(home, env);
  return hub ? sshLedger(hub, ssh) : localLedger(home);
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

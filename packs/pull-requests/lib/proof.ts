import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { access, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { normalized, type HeardAnswer } from "./proof-answers.ts";
import { agentsAcceptance, covers, fold, keptOwed, usersAcceptance, type Decision, type DecisionState, type Ledger, type Mark, type PrRef, type Tier } from "./decision-ledger.ts";
import type { Family, Usage } from "./proof-models.ts";
import { quietReason, type DeltaKind, type QuietStep, type SameTree } from "./proof-delta.ts";
import { captureText, runnerCapture, type Capture } from "./proof-provenance.ts";
import { isProductionFile } from "./proof-checkout.ts";
import { panelOutcome, unansweredPanelCause } from "./proof-panel.ts";
import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import { isReviewName, ledgerRoot, type PullHead } from "./proof-store.ts";
import { answeredFindings, answerNumbers, fenceLine, fieldsOutsideCode, knownBlockers, statedSeverity, numbersPast, spans, unanswered, unlistedKnown } from "./proof-findings.ts";
import type { Growth } from "./proof-end-table.ts";
import type { Thread } from "./pr-threads.ts";
import type { CiPolicy } from "./pr-ci.ts";
import { capOf, confirmationReads, extraFinalReads, finalCeilingOf, isPin, type Level, type Pin, type ReadLimits } from "./review-level.ts";
import { endTableNote, gradeOf, shellQuoted, type Autonomy } from "./proof-autonomy.ts";
import type { Mode } from "./mode.ts";

export type ProofIdentity = { repository: string; pr: number; commit: string };
const sha = /^[0-9a-f]{40}$/;

export function prDirectory(home: string, { repository, pr }: PrRef) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.split("/").some((part) => part === "." || part === "..")) throw new Error(`Invalid repository ${repository || "(none)"}. Use owner/name`);
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error("Use a positive PR number and a full commit SHA");
  const exact = join(ledgerRoot(home), repository, String(pr));
  return existsSync(exact) ? exact : recordedSpelling(ledgerRoot(home), repository, String(pr)) ?? exact;
}

function recordedSpelling(root: string, repository: string, pr: string) {
  const [owner, name] = repository.toLowerCase().split("/");
  const variants = (directory: string, part: string) => (existsSync(directory) ? readdirSync(directory) : []).filter((entry) => entry.toLowerCase() === part).sort();
  for (const ownerSpelling of variants(root, owner!)) for (const nameSpelling of variants(join(root, ownerSpelling), name!)) {
    const directory = join(root, ownerSpelling, nameSpelling, pr);
    if (existsSync(directory)) return directory;
  }
  return undefined;
}

export function pullRequestDirectory(home: string, identity: ProofIdentity) {
  const directory = prDirectory(home, identity);
  if (!sha.test(identity.commit)) throw new Error("Use a positive PR number and a full commit SHA");
  return directory;
}

export function proofDirectory(home: string, identity: ProofIdentity) {
  return join(pullRequestDirectory(home, identity), identity.commit);
}

export type GateResult = { passed: boolean; at: number; onEnd?: true; agentGaps?: string[]; seenGaps?: string[] };

export const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export const latestGateResult = (results: GateResult[]) => results.toSorted((a, b) => a.at - b.at || Number(b.passed) - Number(a.passed)).at(-1);

const screenshotSignatures = [
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from("ffd8ff", "hex"),
  Buffer.from("GIF87a"),
  Buffer.from("GIF89a"),
];

export function isScreenshot(path: string, bytes: Buffer): boolean {
  if (!/\.(png|jpg|jpeg|webp|gif)$/i.test(path)) return false;
  const webp = bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  return webp || screenshotSignatures.some((signature) => bytes.subarray(0, signature.length).equals(signature));
}

export const uiWalkRule = "A UI walk keeps only screenshots of the running app";

export const proofName = (source: string, bytes: Buffer) => createHash("sha256").update(bytes).digest("hex") + extname(source).toLowerCase();

export async function saveProof(home: string, identity: ProofIdentity, source: string, kind?: string): Promise<string> {
  const bytes = await readFile(source);
  if (!bytes.length) throw new Error(`${source} is empty. Save the output that shows the behavior`);
  const extension = extname(source).toLowerCase();
  if (!/^\.[a-z0-9]{1,10}$/.test(extension)) throw new Error("Proof files need a simple file extension");
  if (kind === "ui-walk" && !isScreenshot(source, bytes)) throw new Error(uiWalkRule);
  const name = proofName(source, bytes);
  const directory = kind === undefined ? proofDirectory(home, identity) : join(proofDirectory(home, identity), evidenceKind(kind));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = join(directory, name);
  try { await writeFile(destination, bytes, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return destination;
}

type Reuse = { from: string; reason: string; recordedAt: string };
const reusePath = (home: string, identity: ProofIdentity, kind: ProofKind) => join(pullRequestDirectory(home, identity), "reused", kind, `${identity.commit}.json`);

export async function reuseProof(home: string, identity: ProofIdentity, kind: string, from: string, reason: string) {
  const owed = proofKind(kind);
  if (!reason.trim()) throw new Error("--reuse-from needs --reason with why the evidence of that commit still proves HEAD");
  if (from === identity.commit) throw new Error("That commit is HEAD. Save its evidence instead");
  if (!(await provedCommits(home, identity, owed)).has(from)) throw new Error(`${short(from)} has no ${owed} evidence to reuse`);
  const reuse: Reuse = { from: (await provedCommits(home, identity, owed)).get(from)?.reuse?.from ?? from, reason, recordedAt: new Date().toISOString() };
  await writeJson(reusePath(home, identity, owed), reuse);
  return reuse;
}

export type LockRound = (directory: string) => Promise<void>;
export type LockBudget = <T>(reviews: string, step: () => Promise<T>) => Promise<T>;

async function reserve(reviews: string, name: string, record: object, { lock, now, pullHead, panel, pin }: Stamping) {
  const temporary = join(reviews, `.reservation-${crypto.randomUUID()}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    await lock?.(temporary);
    await writeFile(join(temporary, "round.json"), JSON.stringify({ ...record, ...pullHead ? { pullHead } : {}, ...panel ? { panel } : {}, ...pin ? { pin } : {}, reservationId: crypto.randomUUID(), startedAt: now().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, join(reviews, name));
    return true;
  } catch (error) {
    if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

const finalReadPrefix = "final-";
const finalReadPhases = ["review", "babysit"] as const;
type FinalReadPhase = (typeof finalReadPhases)[number];

const reviewNames = async (reviews: string) => (await entries(reviews)).filter(isReviewName);

function finalReadPhase(value: string): FinalReadPhase {
  if (!(finalReadPhases as readonly string[]).includes(value)) throw new Error("Final read phase must be review or babysit");
  return value as FinalReadPhase;
}

type Spent = { spent: number; names: string[]; reservations: string[]; finished: string[] };
type ReservedAs = { reservationId?: string; startedAt?: string; commit?: string; scope?: string; phase?: FinalReadPhase; conflictRead?: boolean; confirmation?: boolean };
const reservationOf = ({ reservationId, startedAt, commit, scope, phase }: ReservedAs) => JSON.stringify([reservationId, startedAt, commit, scope, phase]);

export async function savedFindings(directory: string) {
  try { return await readFile(join(directory, "findings.md"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

async function reviewsSpent(reviews: string, dropping: string[] = []): Promise<Spent> {
  const rounds = await Promise.all((await reviewNames(reviews)).filter((name) => !dropping.includes(name)).map(async (name) => {
    const round = await readJson<ReservedAs | undefined>(join(reviews, name, "round.json"), undefined);
    if (!round) return undefined;
    const finished = await savedFindings(join(reviews, name)) !== undefined;
    return { name, reservation: reservationOf(round), finished, spends: !round.conflictRead };
  }));
  const present = rounds.filter((round) => round !== undefined).sort((a, b) => a.name.localeCompare(b.name));
  return { spent: present.filter(({ spends }) => spends).length, names: present.map(({ name }) => name), reservations: present.map(({ reservation }) => reservation), finished: present.filter(({ finished }) => finished).map(({ name }) => name) };
}

async function otherStores(home: string, identity: ProofIdentity) {
  const own = join(pullRequestDirectory(home, identity), "reviews");
  const seen = new Set([await inodeOf(own)]);
  const others: string[] = [];
  for (const directory of await spellingsOf(home, identity)) {
    const reviews = join(directory, "reviews");
    const inode = await inodeOf(reviews);
    if (inode === undefined || seen.has(inode)) continue;
    seen.add(inode);
    others.push(reviews);
  }
  return others;
}

const inodeOf = (path: string) => stat(path, { bigint: true }).then(({ dev, ino }) => `${dev}:${ino}`, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });

const reservationsIn = async (reviews: string) => (await Promise.all((await reviewNames(reviews)).map((name) => readJson<ReservedAs | undefined>(join(reviews, name, "round.json"), undefined)))).filter((round) => round !== undefined);

async function readsSpent(home: string, identity: ProofIdentity, dropping: string[] = []) {
  const spent = await reviewsSpent(join(pullRequestDirectory(home, identity), "reviews"), dropping);
  const elsewhere = (await Promise.all((await otherStores(home, identity)).map(reservationsIn))).flat();
  return { ...spent, spent: spent.spent + elsewhere.filter((round) => !round.conflictRead).length, elsewhere: elsewhere.length };
}

export const readsOf = async (home: string, identity: ProofIdentity) => {
  const { names, elsewhere } = await readsSpent(home, identity);
  return names.length + elsewhere;
};

async function spellingsOf(home: string, identity: ProofIdentity) {
  const [owner, name] = identity.repository.toLowerCase().split("/");
  const matching = async (directory: string, part: string) => (await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; })).filter((entry) => entry.toLowerCase() === part).map((entry) => join(directory, entry));
  const names = (await Promise.all((await matching(ledgerRoot(home), owner!)).map((directory) => matching(directory, name!)))).flat();
  return [...new Set([pullRequestDirectory(home, identity), ...names.map((directory) => join(directory, String(identity.pr)))])];
}

export const levelLockDirectory = (home: string, identity: ProofIdentity) => join(dirname(ledgerRoot(home)), "proof-level-locks", ...identity.repository.toLowerCase().split("/"), String(identity.pr));

async function reservationPlaces(home: string, identity: ProofIdentity) {
  const spellings = (await spellingsOf(home, identity)).map((directory) => join(directory, "reviews"));
  const inodes = await Promise.all(spellings.map(inodeOf));
  const reviews = spellings.filter((_, index) => inodes[index] === undefined || inodes.indexOf(inodes[index]) === index);
  return (await Promise.all(reviews.map(async (directory) => {
    const dropped = droppedDirectory(directory);
    return [...(await reviewNames(directory)).map((round) => join(directory, round)), ...(await entries(dropped)).filter((entry) => droppedEntry.test(entry)).map((entry) => join(dropped, entry))];
  }))).flat();
}

const confirmationsOf = async (home: string, identity: ProofIdentity) => (await Promise.all((await reservationPlaces(home, identity)).map((directory) => readJson<ReservedAs | undefined>(join(directory, "round.json"), undefined)))).filter((round) => round?.confirmation).length;

export async function pinnedLevel(home: string, identity: ProofIdentity): Promise<Pin | undefined> {
  const rounds = await Promise.all((await reservationPlaces(home, identity)).map(pinOf));
  return rounds.filter((round) => round !== undefined).sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0]?.pin;
}

async function pinOf(directory: string) {
  const round = await readJson<{ startedAt?: string; pin?: unknown } | undefined>(join(directory, "round.json"), undefined);
  return round && isPin(round.pin) ? { startedAt: round.startedAt ?? "", pin: round.pin } : undefined;
}

async function requireSamePin(identity: ProofIdentity, pin: Pin | undefined, pinNow: (() => Promise<Pin>) | undefined) {
  const now = pin && await pinNow?.();
  if (now && (now.level !== pin!.level || (now.user === true) !== (pin!.user === true))) throw new Error(`The review level of ${identity.repository}#${identity.pr} is ${now.level}${now.user ? ", set by the user," : ""} now: another command set or pinned it while this one resolved ${pin!.level}${pin!.user ? ", set by the user" : ""}. Run this command again`);
}

const budgetState = (weighed: unknown) => JSON.stringify(weighed, (_, value) => typeof value === "bigint" ? String(value) : value);

async function reserveWeighed<T>(reviews: string, lockBudget: LockBudget, snapshot: () => Promise<T>, permit: (weighed: T) => Promise<Permitted>, reserveIt: (weighed: T, permitted: Permitted) => Promise<Reserved>) {
  const weighed = await lockBudget(reviews, snapshot);
  const permitted = await permit(weighed);
  return lockBudget(reviews, async () => {
    if (budgetState(await snapshot()) !== budgetState(weighed)) throw new Error(`The reviews changed while this one weighed the budget. ${weighAgain}`);
    return reserveIt(weighed, permitted);
  });
}

const weighAgain = "Run this command again to weigh it anew";

const noRecreateNote = "Never close and recreate the PR or split a small fix into a stack to reset a spent read budget.";
const knownIssuesStep = `For each open non-blocking major, list it in a "## Known issues" section of the PR body, one "- major: <file:line> <finding>" item each, and answer its finding "<n>. known: <why>". An open blocker holds the merge; the user's merge word accepts listed majors. ${noRecreateNote}`;
type Stop = { lead: string; next: string };
const budgetLead = (limits: ReadLimits) => `The review budget of ${capOf(limits)} reads at review level ${limits.level} is spent`;
const ceilingLead = (limits: ReadLimits) => `The review ceiling of ${finalCeilingOf(limits)} reads (${capOf(limits)} base + ${extraFinalReads} post-stage final reads) at review level ${limits.level} is spent`;
const budgetSpent = (limits: ReadLimits): Stop => ({ lead: `${budgetLead(limits)}.`, next: knownIssuesStep });
const revertSince = (latest: string) => `If no further read runs, cut or revert only the unread production commit(s) since ${short(latest)} (never a merge of the base: the gate carries a revert of a PR commit).`;
const fixesUnread = (limits: ReadLimits, latest: string): Stop => ({ lead: `${budgetLead(limits)}, and no read checks the production changes since ${short(latest)}.`, next: `${revertSince(latest)} When a merge of the base holds them, such as a conflict resolution, a revert cannot reach them, and the PR stays held until a read checks them. ${knownIssuesStep}` });
const roundSpent = (limits: ReadLimits): Stop => ({ lead: `${budgetLead(limits)}.`, next: `If no further read runs, no Known issues item stands in for an unreviewed production change; revert only unread production commits. ${knownIssuesStep}` });

const decideFinalDelta = (stop: Stop, remaining: number) => `${stop.lead} Up to ${remaining} narrow --scope final read${remaining === 1 ? "" : "s"} remain${remaining === 1 ? "s" : ""} with --agent '<your reason>' (for fixes from a review bot, StampHog, the judge, or a proof failure). It lands in the ledger as a 🤖 review decision, and ${endTableNote}. When no read is worth it: ${stop.next}`;
const finalOnlyPastBudget = (stop: Stop, limits: ReadLimits, remaining: number) => `${stop.lead} Past the base budget of ${capOf(limits)} reads at review level ${limits.level}, --agent runs only narrow --scope final reads (${remaining} remaining), never another full or fixes panel. Run --scope final --base <sha> --agent '<your reason>', or stop: ${stop.next}`;
const askUser = (identity: ProofIdentity, lead: string, next: string) => `${lead} Stop here, or ask the user for one --override read instead of closing and recreating the PR. Question: "${roundQuestion} ${identity.repository}#${identity.pr}: ${lead}" Options: "${runOption}", "${stopOption}". When they choose "${runOption}", run this command again with --override '<date> "${runOption}"'. When they choose "${stopOption}": ${next}`;
const overrideCardHint = (identity: ProofIdentity, lead: string) => `The user's --override runs one: when the user asks for it, confirm it with your question tool. Question: "${roundQuestion} ${identity.repository}#${identity.pr}: ${lead}" Options: "${runOption}", "${stopOption}". When they choose "${runOption}", run this command again with --override '<date> "<their full option label>"' (such as '${runOption}', including " (Recommended)" if present, replacing --agent or --standing).`;
const autoCeilingReached = (identity: ProofIdentity, limits: ReadLimits, next: string) => `${ceilingLead(limits)}. Do not ask the user for another round. ${next} ${overrideCardHint(identity, `${ceilingLead(limits)}.`)}`;
const confirmationsLeft = (left: number) => left ? `Mode full has ${left} of ${confirmationReads} confirmation reads left: run --scope final --base <the latest reviewed commit> --agent '<your reason>' when hedge proof gate fails only because HEAD is not reviewed, and HEAD descends from that commit; push HEAD first, and run hedge proof gate to see any other hold.` : `No further agent read runs in mode full: its ${confirmationReads} confirmation reads are spent.`;
const fullCeilingReached = (identity: ProofIdentity, limits: ReadLimits, next: string, left: number) => `${ceilingLead(limits)}. ${confirmationsLeft(left)} After them, revert or cut the unread commit, and list a finding a finished read left open under Known issues. Do not ask the user for another round. ${next} ${overrideCardHint(identity, `${ceilingLead(limits)}.`)}`;

type Permitted = { conflictRead?: true; quietRead?: true; pastBudget?: true; confirmation?: true; from?: string };

const cutAfter = 3;
const cutAlone = (identity: ProofIdentity, suffix: string, again: string) => `hedge decision record --mark 🤖 --class scope --pr ${identity.repository}#${identity.pr} --question 'Cut <what>${suffix}' --answer 'Cut' --rejected 'No cut' --reason '<why>'. Then run this command again${again}. Ask the user nothing about it.`;
const cutAsked = (identity: ProofIdentity, suffix: string) => `ask the user with your question tool, in a question that names ${identity.repository}#${identity.pr}, names the concrete cut, and ends with '${suffix.trim()}', with options "Cut" and "No cut", and record their answer with hedge decision record --mark 👤 --class scope --pr ${identity.repository}#${identity.pr}. Then run this command again.`;
const cutFirst = (identity: ProofIdentity, stop: Stop | undefined, reads: string[], suffix: string, alone: boolean) => `${stop ? `${stop.lead} ` : ""}Final reads ${listed(reads)} each found a blocker or major the PR introduced. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: ${alone ? cutAlone(identity, suffix, stop ? " with --agent '<your reason>'" : "") : cutAsked(identity, suffix)} When no read is worth it: ${stop?.next ?? knownIssuesStep}`;
const listed = (names: string[]) => `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

async function failingReads(home: string, identity: ProofIdentity) {
  const reads: StoredReview[] = [];
  for (const review of (await allFinishedReviews(home, identity)).reverse()) {
    if (!review.name.startsWith(finalReadPrefix)) break;
    if (!await foundIntroducedBug(review.directory, true)) {
      if (review.conflictRead || review.quietRead) continue;
      break;
    }
    reads.unshift(review);
  }
  return reads;
}

const modeOf = async (permit: Permit): Promise<Mode> => await permit.mode?.() ?? "supervised";

async function requireCut(home: string, identity: ProofIdentity, stop: Stop | undefined, permit: Permit) {
  const reads = await failingReads(home, identity);
  if (reads.length < cutAfter) return;
  const last = reads.at(-1)!;
  const findings = createHash("sha256").update(`${last.commit}\n`).update(await readFile(join(last.directory, "findings.md"))).digest("hex").slice(0, 12);
  const suffix = ` after ${last.name} (findings ${findings})?`;
  const cuts = await permit.scopeCut?.() ?? [];
  if (!cuts.some((question) => question.endsWith(suffix))) throw new Error(cutFirst(identity, stop, reads.map(({ name }) => name), suffix, await modeOf(permit) !== "supervised"));
}

type ReviewCheck = { spent: number; stop: Stop | undefined; finalRead: boolean; panel?: boolean; counts: boolean; bypassCut?: boolean; decision: DecisionMark | undefined; permit: Permit; confirmations?: number; mayConfirm?: boolean };

async function permitReview(home: string, identity: ProofIdentity, { spent, stop, finalRead, panel, counts, bypassCut, decision, permit, confirmations, mayConfirm }: ReviewCheck): Promise<Permitted> {
  const overBase = counts && spent >= capOf(permit.limits) ? { pastBudget: true as const } : {};
  if (decision?.mark === "👤") return overBase;
  if (!stop) {
    if (!bypassCut) await requireCut(home, identity, undefined, permit);
    return overBase;
  }
  const ceiling = finalCeilingOf(permit.limits);
  const mode = await modeOf(permit);
  if (spent < ceiling) {
    if (mode === "supervised") throw new Error(askUser(identity, stop.lead, stop.next));
    if (!finalRead || panel) throw new Error(finalOnlyPastBudget(stop, permit.limits, ceiling - spent));
    await requireCut(home, identity, stop, permit);
    if (!decision) throw new Error(decideFinalDelta(stop, ceiling - spent));
    return overBase;
  }
  if (mode !== "full") throw new Error(mode === "auto" ? autoCeilingReached(identity, permit.limits, stop.next) : askUser(identity, `${ceilingLead(permit.limits)}.`, stop.next));
  const left = Math.max(0, confirmationReads - (confirmations ?? await confirmationsOf(home, identity)));
  if (left && finalRead && !panel && decision?.mark === "🤖" && mayConfirm && await permit.confirmable?.()) {
    await requireCut(home, identity, stop, permit);
    return { ...overBase, confirmation: true };
  }
  throw new Error(fullCeilingReached(identity, permit.limits, stop.next, left));
}

export const roundQuestion = "Run one more review round?";
export const runOption = "Run one more round";
export const stopOption = "Stop here";

export type CapturedBy = "hedge" | "author";
export type DecisionMark = Pick<Decision, "mark" | "id">;
export type DropRead = (directory: string) => Promise<boolean>;
export type OnHistory = (commit: string) => boolean;
export type ScopeCut = () => Promise<string[]>;
export type ReviewRequest = { pullHead?: PullHead; panel?: boolean; dropUnanswered?: DropRead; onHistory?: OnHistory; mode?: () => Promise<Mode>; confirmable?: () => Promise<boolean>; scopeCut?: ScopeCut; opening?: () => Promise<boolean>; scope: string; base?: string; from?: string; forkBase?: string; decision?: Decision; phase?: string; limits: ReadLimits; pin?: Pin; pinNow?: () => Promise<Pin>; cleanBaseMerge?: CleanBaseMerge; baseMerge?: CleanBaseMerge; quietCommit?: QuietCommit; sameTree?: SameTree; capturedBy?: CapturedBy; lock?: LockRound; lockBudget: LockBudget; now: () => Date; emptyRange?: (start: string) => boolean; firstFinalRead?: () => Promise<void> };
export type Reserved = { round: number | "final"; id: string; directory: string; from?: string; pastBudget?: true; quietRead?: true };
type Permit = { limits: ReadLimits; mode?: () => Promise<Mode>; confirmable?: () => Promise<boolean>; scopeCut?: ScopeCut };

async function reserveDecided(reviews: string, name: string, record: object, decision: Decision | undefined, stamping: Stamping) {
  if (!await reserve(reviews, name, { ...record, ...decision ? { decision } : {} }, stamping)) throw new Error(`Review ${name} started while this one weighed the budget. ${weighAgain}`);
}

type Stamping = { lock: LockRound | undefined; now: () => Date; pullHead?: PullHead; panel?: boolean; pin?: Pin; pinNow?: () => Promise<Pin> };
type Reserving = Stamping & { lockBudget: LockBudget; dropUnanswered?: DropRead; emptyRange?: (start: string) => boolean; onHistory?: OnHistory; baseMerge?: CleanBaseMerge; sameTree?: SameTree; firstFinalRead?: () => Promise<void> };

async function droppableReads(reviews: string, identity: ProofIdentity, dropUnanswered: DropRead | undefined) {
  if (!dropUnanswered) return [];
  const names = await reviewNames(reviews);
  const unanswered = await Promise.all(names.map((name) => unansweredFinalRead(join(reviews, name), identity)));
  return names.filter((_, index) => unanswered[index]);
}

async function startFinalRead(home: string, identity: ProofIdentity, base: string | undefined, decision: Decision | undefined, phase: FinalReadPhase, permit: Permit, cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit, capturedBy: CapturedBy, from: string | undefined, { lockBudget, dropUnanswered, emptyRange, onHistory, baseMerge = () => undefined, sameTree, firstFinalRead, ...stamping }: Reserving): Promise<Reserved> {
  if (base === undefined) throw new Error("A final read needs --base with the latest reviewed commit");
  if (base === identity.commit) throw new Error("HEAD is already reviewed. Skip the final read.");
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  const cap = capOf(permit.limits);
  const ceiling = finalCeilingOf(permit.limits);
  const snapshot = async () => {
    const dropping = await droppableReads(reviews, identity, dropUnanswered);
    const counted = await finishedReviews(home, identity);
    const failing = (await failingReads(home, identity)).map(({ name, commit }) => ({ name, commit }));
    return { ...await readsSpent(home, identity, dropping), reviews: counted, dropping, failing, confirmations: await confirmationsOf(home, identity) };
  };
  const permitRead = async ({ spent, names, finished: saved, reviews: finished, confirmations }: Awaited<ReturnType<typeof snapshot>>): Promise<Permitted> => {
    const { counted, found: carried } = gateCarry(identity, finished, cleanBaseMerge, quietCommit, sameTree);
    const latest = finished.at(-1);
    if (!latest) throw new Error("A final read needs a finished earlier review");
    const latestOnHistory = onHistory && finished.findLast((review) => onHistory(review.commit));
    const starts = [latest, ...latestOnHistory && latestOnHistory !== latest ? [latestOnHistory] : []];
    const fromLatest = coversReview(base, latest.commit, cleanBaseMerge);
    if (!fromLatest && base !== starts[1]?.commit) throw new Error(`Final read base must be the latest reviewed commit ${latest.commit}${starts[1] ? `, the latest reviewed commit on HEAD's history ${starts[1].commit}` : ""}, or a clean base merge the gate carried it to`);
    const offPanel = !fromLatest && finished.find((review) => review.panel && !onHistory?.(review.commit));
    if (offPanel) throw new Error(`The first panel read ${offPanel.commit}, which is not on HEAD's history, so a final read from ${short(base)} would skip what no panel of this PR read. Ask the user how to review this PR again`);
    const unfinished = (await Promise.all(names.map(async (name) => !saved.includes(name) || await panelOutcome(join(reviews, name)) === "unfinished"))).some(Boolean);
    const retry = async () => {
      if (unfinished) return "";
      return await modeOf(permit) !== "supervised" && spent < cap
        ? " To read it anyway, pass --agent '<your reason>', or the user's --override"
        : " To read it anyway, pass the user's --override";
    };
    const quietMatch = quietSince(identity, counted, cleanBaseMerge, quietCommit);
    const quiet = coversQuietBase(base, quietMatch, cleanBaseMerge, onHistory);
    const conflictMatch = !quietMatch ? quietSince(identity, counted, baseMerge, quietCommit) : undefined;
    const conflictRead = coversQuietBase(base, conflictMatch, baseMerge, onHistory);
    const quietRead = !conflictRead && !decision && quiet;
    const carriedNote = carried ? `HEAD needs no final read: ${carried.quiet.length ? `final read carried from ${short(carried.from)}: ${quietReason(carried.kinds)}. hedge proof gate counts the carry.` : `hedge proof gate carries the review of ${short(carried.from)} across ${carried.merges.length} clean merge(s) of the base.`}` : "";
    if (carried && emptyRange?.(from ?? base)) throw new Error(nothingToRead(from ?? base, carried));
    const readFrom = (!conflictRead && spent >= cap && (decision !== undefined || (!quiet && !carried))) || (quietRead && !carried && !emptyRange?.(base)) ? base : (from ?? base);
    if (emptyRange?.(readFrom)) throw new Error(nothingToRead(readFrom, carried));
    if (!decision && carried) throw new Error(`${carriedNote}${await retry()}`);
    if (decision?.mark === "🤖" && carried && spent >= cap) throw new Error(`${carriedNote} Past the base budget of ${cap} reads at review level ${permit.limits.level}, --agent runs only on unread production changes.`);
    if (unfinished) throw new Error("A review is unfinished. Finish it before a final read.");
    if (!finished.some(({ name }) => name.startsWith(finalReadPrefix))) await firstFinalRead?.();
    const quietRefresh = quiet && (readFrom === base || !quietMatch!.quiet.length);
    const stop = conflictRead || spent < cap ? undefined : carried ? budgetSpent(permit.limits) : quietRefresh ? undefined : fixesUnread(permit.limits, (latestOnHistory || latest).commit);
    return { ...await permitReview(home, identity, { spent, stop, finalRead: true, panel: Boolean(stamping.panel), counts: !conflictRead, bypassCut: conflictRead || (quietRead && readFrom === base), decision, permit, confirmations, mayConfirm: capturedBy === "hedge" && base === latest.commit && Boolean(onHistory?.(base)) }), ...conflictRead ? { conflictRead: true as const } : {}, ...quietRead && readFrom === base ? { quietRead: true as const } : {}, from: readFrom };
  };
  return reserveWeighed(reviews, lockBudget, snapshot, permitRead, async ({ dropping }, { conflictRead, quietRead, pastBudget, confirmation, from: readFrom }) => {
    await requireSamePin(identity, stamping.pin, stamping.pinNow);
    for (const name of dropping) if (!await dropUnanswered!(join(reviews, name))) throw new Error(`The reviews changed while this one weighed the budget. ${weighAgain}`);
    const taken = new Set([...await reviewNames(reviews), ...(await entries(droppedDirectory(reviews))).filter((entry) => droppedEntry.test(entry)).map(droppedName)]);
    let read = 1;
    while (taken.has(finalReadPrefix + read)) read++;
    const name = finalReadPrefix + read;
    await reserveDecided(reviews, name, { ...identity, round: "final", read, scope: "final", base, from: readFrom ?? from, phase, ...conflictRead ? { conflictRead } : {}, ...quietRead ? { quietRead } : {}, ...pastBudget ? { pastBudget } : {}, ...confirmation ? { confirmation } : {}, capturedBy }, decision, stamping);
    return { round: "final", id: name, directory: join(reviews, name), from: readFrom ?? from, ...pastBudget ? { pastBudget } : {}, ...quietRead ? { quietRead } : {} };
  });
}

const nothingToRead = (from: string, carried: ReturnType<typeof reviewedThrough>) => `HEAD needs no final read: the commits since ${short(from)} change no file of the PR, so the read would see nothing. ${carried
  ? carried.quiet.length
    ? `hedge proof gate counts the carry: final read carried from ${short(carried.from)}: ${quietReason(carried.kinds)}`
    : `hedge proof gate carries the review of ${short(carried.from)} across ${carried.merges.length} clean merge(s) of the base`
  : "hedge proof gate does not carry the review to HEAD: run a full round, which reads the whole PR"}`;

const coversReview = (base: string, reviewed: string, cleanBaseMerge: CleanBaseMerge) => reviewedThroughMerges(base, new Set([reviewed]), cleanBaseMerge) !== undefined;

export async function startReview(home: string, identity: ProofIdentity, request: ReviewRequest): Promise<Reserved> {
  const { scope, base, phase, decision, cleanBaseMerge = () => undefined, quietCommit = () => undefined, capturedBy = "author", lock, lockBudget, now } = request;
  const from = request.from ?? base;
  const permit = { limits: request.limits, mode: request.mode, confirmable: request.confirmable, scopeCut: request.scopeCut };
  if (!["full", "fixes", "final"].includes(scope)) throw new Error("Review scope must be full, fixes, or final");
  if (phase !== undefined && scope !== "final") throw new Error("--phase applies only to final reads");
  if (base !== undefined && !sha.test(base)) throw new Error("Review base needs a full commit SHA");
  if (base !== undefined && scope === "full") throw new Error("--scope full reads the diff from the merge base. Drop --base");
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  await mkdir(reviews, { recursive: true, mode: 0o700 });
  if (scope === "final") return startFinalRead(home, identity, base, decision, finalReadPhase(phase ?? "review"), permit, cleanBaseMerge, quietCommit, capturedBy, from, { lock, lockBudget, now, pullHead: request.pullHead, panel: request.panel, pin: request.pin, pinNow: request.pinNow, dropUnanswered: request.dropUnanswered, emptyRange: request.emptyRange, onHistory: request.onHistory, baseMerge: request.baseMerge, sameTree: request.sameTree, firstFinalRead: request.firstFinalRead });
  return startRound(home, identity, reviews, { scope, base, from, forkBase: request.forkBase, decision, permit, cleanBaseMerge, capturedBy, opening: request.opening ?? (async () => false), reserving: { lock, lockBudget, now, pullHead: request.pullHead, panel: request.panel, pin: request.pin, pinNow: request.pinNow } });
}

type RoundStart = { scope: string; base?: string; from?: string; forkBase?: string; decision: Decision | undefined; permit: Permit; cleanBaseMerge: CleanBaseMerge; capturedBy: CapturedBy; opening: () => Promise<boolean>; reserving: Reserving };

async function startRound(home: string, identity: ProofIdentity, reviews: string, { scope, base, from, forkBase, decision, permit, cleanBaseMerge, capturedBy, opening, reserving: { lockBudget, ...stamping } }: RoundStart): Promise<Reserved> {
  const snapshot = async () => ({ ...await readsSpent(home, identity), round: await nextRound(reviews), failing: (await failingReads(home, identity)).map(({ name, commit }) => ({ name, commit })) });
  const permitRound = async ({ round, spent }: Awaited<ReturnType<typeof snapshot>>) => {
    if (round === 1 && scope !== "full") throw new Error("Round 1 is --scope full: it reviews the whole PR diff. Drop --base");
    if (round > 1) await requireFinished(reviews, round);
    const first = await opening();
    const opened = round > 1 && scope === "full" && first;
    const lowPanel = first && permit.limits.level === "low";
    const permitted = await permitReview(home, identity, { spent, stop: spent >= capOf(permit.limits) && !lowPanel ? roundSpent(permit.limits) : undefined, finalRead: false, panel: Boolean(stamping.panel), counts: true, bypassCut: false, decision, permit });
    if (round > 1 && decision?.mark !== "👤" && !opened) await requireBoughtRound(home, identity);
    if (round > 1 && !opened) await checkLaterRound(reviews, round, scope, base, decision, cleanBaseMerge);
    return permitted;
  };
  return reserveWeighed(reviews, lockBudget, snapshot, permitRound, async ({ round }, { pastBudget }) => {
    await requireSamePin(identity, stamping.pin, stamping.pinNow);
    await reserveDecided(reviews, String(round), { ...identity, round, scope, base, from, ...forkBase ? { forkBase } : {}, ...pastBudget ? { pastBudget } : {}, capturedBy }, decision, stamping);
    return { round, id: String(round), directory: join(reviews, String(round)), ...pastBudget ? { pastBudget } : {} };
  });
}

async function nextRound(reviews: string) {
  for (let round = 1; round <= 100; round++) {
    try { await access(join(reviews, String(round))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return round;
    }
  }
  throw new Error("Review limit exceeded");
}

type Claim = { repository: string; pr: number };
const claimPath = (home: string, answer: HeardAnswer) => join(ledgerRoot(home), "claims", `${createHash("sha256").update(`${answer.thread}/${answer.message}`).digest("hex")}.json`);

async function requireFinished(reviews: string, round: number) {
  try { await access(join(reviews, String(round - 1), "findings.md")); }
  catch { throw new Error("Previous review round is unfinished. Reuse its reservation before starting another panel."); }
}

async function checkLaterRound(reviews: string, round: number, scope: string, base: string | undefined, decision: DecisionMark | undefined, cleanBaseMerge: CleanBaseMerge) {
  if (scope === "full" && decision) return;
  const previous = await latestReadableRound(reviews, round);
  if (scope !== "fixes" || !base) throw new Error(`Round ${round} needs --scope fixes --base ${previous.commit}, the commit of round ${previous.round}. With --agent '<your reason>', or the user's --override, --scope full reviews the whole PR diff again`);
  if (!coversReview(base, previous.commit, cleanBaseMerge)) throw new Error(`Round ${round} needs --base ${previous.commit}, the commit of round ${previous.round}`);
}

async function latestReadableRound(reviews: string, round: number) {
  for (let previous = round - 1; ; previous--) {
    const reserved = JSON.parse(await readFile(join(reviews, String(previous), "round.json"), "utf8")) as ProofIdentity & { unreadable?: boolean };
    if (!reserved.unreadable || previous === 1) return { round: previous, commit: reserved.commit };
  }
}

async function foundIntroducedBug(directory: string, countKnown = false) {
  const findings = await readFile(join(directory, "findings.md"), "utf8");
  const responses = await readFile(join(directory, "responses.md"), "utf8").catch(() => "");
  return answeredFindings(findings, responses).findings.some(countKnown ? countsTowardCut : buysRound);
}

async function requireBoughtRound(home: string, identity: ProofIdentity) {
  const last = (await finishedReviews(home, identity)).at(-1);
  if (!last) return;
  if (await foundIntroducedBug(join(pullRequestDirectory(home, identity), "reviews", last.name))) return;
  const label = reviewLabel(last.name);
  const stop = `${label[0]!.toUpperCase()}${label.slice(1)} found no bug in production code that the PR introduced, so the review loop stops.`;
  throw new Error(`${stop} Reject a finding the base has too with its base lines, and list it under Known issues. When fixes since ${label} changed production code, give them a final read with --scope final. Do not ask the user for another round. Only the user's --override runs one: when the user asks for it, confirm it with your question tool. Question: "${roundQuestion} ${identity.repository}#${identity.pr}: ${stop}" Options: "${runOption}", "${stopOption}". When they choose "${runOption}", run this command again with --override '<date> "${runOption}"'`);
}

type AnsweredFinding = ReturnType<typeof answeredFindings>["findings"][number];

function unbold(text: string) {
  let [start, end] = [0, text.length];
  while (text[start] === "*") start++;
  while (end > start && text[end - 1] === "*") end--;
  return text.slice(start, end).trim();
}

function locationOf(field: string) {
  const bare = unbold(field.trim());
  const plain = (bare.startsWith("[") && bare.endsWith(")") ? /^\[([^\]]*)\]\(/.exec(bare)?.[1] ?? bare : bare).replace(/[`*]/g, "").trim();
  const colon = plain.lastIndexOf(":");
  return colon > 0 && /^\d+(?:-\d+)?$/.test(plain.slice(colon + 1)) ? plain.slice(0, colon).trim() : undefined;
}
const tailField = /^(?:anchor|sites):/i;

function isIntroducedProductionDefect({ text, note, test, answer }: AnsweredFinding, countKnown: boolean) {
  if (note || test || answer?.verdict === "rejected" || (!countKnown && answer?.verdict === "known")) return false;
  const fields = fieldsOutsideCode(text);
  const severity = fields && statedSeverity(fields);
  if (!fields || (severity !== "blocker" && severity !== "major")) return false;
  const tail = fields.findIndex((field) => tailField.test(field));
  if (fields.slice(0, tail < 0 ? undefined : tail).some((field) => /^[*_]*\[base\]/i.test(field))) return false;
  const site = fields.slice(0, 2).map(locationOf).find(Boolean);
  return site === undefined || isProductionFile(site);
}

const buysRound = (finding: AnsweredFinding) => isIntroducedProductionDefect(finding, false);
const countsTowardCut = (finding: AnsweredFinding) => isIntroducedProductionDefect(finding, true);

function claimedOn(text: string) {
  try {
    const claim = JSON.parse(text) as Claim;
    return `${claim.repository}#${claim.pr}`;
  } catch { return "a PR"; }
}

const usedOn = (where: string) => `This answer is already used on ${where}. One answer counts once. Ask the user again`;

export async function usedAnswer(home: string, answer: HeardAnswer) {
  const claim = await readFile(claimPath(home, answer), "utf8").catch(() => undefined);
  if (claim !== undefined) return usedOn(claimedOn(claim));
  const recorded = (await recordedAnswers(home)).find((entry) => entry.message === messageOf(answer));
  return recorded && usedOn(recorded.where);
}

export const acceptGapOption = "Accept the gap";
export const keepGapOption = "Keep the gap open";
const gapLead = (identity: ProofIdentity, kind: string) => `Accept the ${kind} gap? ${identity.repository}#${identity.pr}:`;
export const gapQuestion = (identity: ProofIdentity, kind: string, reason: string) => `${gapLead(identity, kind)} ${reason}`;

export const recordGapCommand = (identity: ProofIdentity, kind: string) => `hedge decision record --mark 👤 --class proof-gap --kind ${kind} --pr ${identity.repository}#${identity.pr}`;

export function askGap(identity: ProofIdentity, kind: string, reason: string, autonomy: Autonomy) {
  if (autonomy === "end") return `Decide the gap yourself: run hedge decision record --mark 🤖 --class proof-gap --kind ${kind} --pr ${identity.repository}#${identity.pr} --question ${shellQuoted(gapQuestion(identity, kind, reason))} --answer ${shellQuoted(acceptGapOption)} --rejected ${shellQuoted(keepGapOption)} --reason '<your reason>'. Keep the gap open while the proof can still run. It lands in the ledger as a 🤖 proof-gap decision, and ${endTableNote}.`;
  return `Ask the user with your question tool. Question: "${gapQuestion(identity, kind, reason)}" Options: "${acceptGapOption}", "${keepGapOption}". When they choose "${acceptGapOption}", run ${recordGapCommand(identity, kind)}`;
}

export function requireChoice(answer: HeardAnswer, lead: string, [accept, decline]: [string, string], refused: string) {
  if (answer.source !== "question") throw new Error(`"${answer.words}" is a message the user typed. Only their answer to your question tool counts: ask "${lead} …" with the options "${accept}" and "${decline}"`);
  if (!normalized(answer.answered).startsWith(normalized(lead))) throw new Error(`"${answer.words}" answers another question ("${answer.answered}"). Ask the question that hedge proof printed, which starts "${lead}"${answer.answered.includes("](") ? ", with the PR as plain owner/repo#n, not a Markdown link" : ""}`);
  if (![accept, `${accept} (Recommended)`].map(normalized).includes(normalized(answer.words))) throw new Error(`The user chose "${answer.words}", not "${accept}". ${refused}`);
}

type RoundDecision = { decision?: Decision; recorded?: undefined } | { decision: DecisionMark; recorded: true };
export type Reservation = ProofIdentity & { round: number | "final"; scope: string; base?: string; from?: string; forkBase?: string; pastBudget?: boolean; quietRead?: boolean; confirmation?: boolean; capturedBy?: CapturedBy; reviewer?: string; lastFailure?: string; malformed?: true; unreadable?: true } & RoundDecision;

export const readReservation = (directory: string) => readJson<Reservation | undefined>(join(directory, "round.json"), undefined);

export async function requireReservation(directory: string) {
  const reservation = await readReservation(directory);
  if (!reservation) throw new Error(`Review round ${basename(directory)} is not reserved. Reserve it with review-start first`);
  return reservation;
}

export async function markRecorded(directory: string) {
  const reservation = await readReservation(directory);
  if (!reservation?.decision || reservation.recorded) return;
  const { mark, id } = reservation.decision;
  await writeJson(join(directory, "round.json"), { ...reservation, decision: { mark, id }, recorded: true } satisfies Reservation);
}

const hasFindings = (directory: string) => access(join(directory, "findings.md")).then(() => true, () => false);

export async function unrecordedElsewhere(directory: string, commit: string) {
  const reservation = await readReservation(directory);
  if (!reservation?.decision || reservation.recorded || reservation.commit === commit || await hasFindings(directory)) return undefined;
  return reservation.decision;
}

export async function clearFailure(directory: string) {
  const { lastFailure, ...reservation } = await requireReservation(directory);
  if (lastFailure !== undefined) await writeJson(join(directory, "round.json"), reservation satisfies Reservation);
}

export async function recordMalformed(directory: string, cause: string) {
  const reservation = await requireReservation(directory);
  const unreadable = reservation.malformed === true;
  await writeJson(join(directory, "round.json"), { ...reservation, ...unreadable ? { unreadable: true as const } : { malformed: true as const }, lastFailure: redactSecrets(cause) } satisfies Reservation);
  return unreadable;
}

export async function recordFailure(directory: string, cause: string) {
  await writeJson(join(directory, "round.json"), { ...await requireReservation(directory), lastFailure: redactSecrets(cause) } satisfies Reservation);
}

const droppedDirectory = (reviews: string) => join(reviews, "dropped");
const droppedName = (entry: string) => /^final-\d+/.exec(entry)?.[0] ?? entry;
const droppedEntry = /^final-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type DroppedRead = { head: string; droppedAt: string; cause?: string };

export async function unansweredFinalRead(directory: string, head: ProofIdentity) {
  const reservation = await readReservation(directory);
  if (reservation?.round !== "final" || reservation.capturedBy !== "hedge" || reservation.commit === head.commit || await hasFindings(directory)) return undefined;
  if (await panelOutcome(directory) === "none") return { cause: reservation.lastFailure };
  const cause = await unansweredPanelCause(directory);
  return cause === undefined ? undefined : { cause };
}

export async function dropFinalRead(directory: string, head: ProofIdentity, now: Date) {
  const unanswered = await unansweredFinalRead(directory, head);
  if (!unanswered) return false;
  const { reservationId } = await readJson<{ reservationId?: string }>(join(directory, "round.json"), {});
  const dropped = join(droppedDirectory(dirname(directory)), `${basename(directory)}-${reservationId ?? crypto.randomUUID()}`);
  await mkdir(dirname(dropped), { recursive: true, mode: 0o700 });
  await writeJson(join(directory, "dropped.json"), { head: head.commit, droppedAt: now.toISOString(), ...unanswered.cause ? { cause: redactSecrets(unanswered.cause) } : {} } satisfies DroppedRead);
  await rename(directory, dropped);
  await rm(join(dropped, "round.lock"), { force: true });
  return true;
}

const causeCap = 300;

export async function droppedFinalReads(home: string, identity: ProofIdentity) {
  const dropped = droppedDirectory(join(pullRequestDirectory(home, identity), "reviews"));
  const reads = await Promise.all((await entries(dropped)).filter((entry) => droppedEntry.test(entry)).map(async (entry) => {
    const reservation = await readReservation(join(dropped, entry));
    const drop = await readJson<DroppedRead | undefined>(join(dropped, entry, "dropped.json"), undefined);
    const line = `${reviewLabel(droppedName(entry))} on ${short(reservation?.commit ?? "unknown")} dropped at ${short(drop?.head ?? "unknown")}: no reviewer answer was captured`;
    return { line, droppedAt: drop?.droppedAt ?? "", ...drop?.cause ? { cause: redactSecrets(drop.cause.replace(/\s+/g, " ").trim()).slice(0, causeCap) } : {} };
  }));
  return reads.sort((a, b) => a.droppedAt.localeCompare(b.droppedAt) || a.line.localeCompare(b.line));
}

export async function roundDirectories(home: string, identity: ProofIdentity) {
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  return (await reviewNames(reviews)).map((name) => join(reviews, name));
}

export type RoundId = number | `final-${number}`;

export function roundId(value: string): RoundId {
  if (/^[1-9]\d*$/.test(value)) return Number(value);
  if (/^final-[1-9]\d*$/.test(value)) return value as RoundId;
  throw new Error(`--round takes a round number, or the id of a final read that review-start printed, such as final-2${value === "final" ? ". Pass final-<n>" : ""}`);
}

export async function unfinishedReview(home: string, identity: ProofIdentity, capturedBy: CapturedBy) {
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  for (const name of await reviewNames(reviews)) {
    const directory = join(reviews, name);
    const reservation = await readReservation(directory);
    const finished = await hasFindings(directory);
    if (reservation?.capturedBy !== capturedBy || reservation.commit !== identity.commit || finished) continue;
    if (capturedBy === "hedge" && reservation.scope !== "full" && !reservation.base) { await rm(directory, { recursive: true, force: true }); continue; }
    return { reservation, directory };
  }
  return undefined;
}

async function latestFinalRead(reviews: string) {
  const reads = (await reviewNames(reviews)).filter((name) => name.startsWith(finalReadPrefix)).map((name) => Number(name.slice(finalReadPrefix.length)));
  if (!reads.length) throw new Error("No final read is reserved");
  return finalReadPrefix + Math.max(...reads);
}

const sameContent = async (path: string, bytes: Buffer) => (await readFile(path).catch(() => undefined))?.equals(bytes) ?? false;

async function roundDirectory(home: string, identity: ProofIdentity, round: RoundId | "final") {
  if (typeof round === "number" && (!Number.isSafeInteger(round) || round < 1)) throw new Error("Invalid review round");
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  return join(reviews, round === "final" ? await latestFinalRead(reviews) : String(round));
}

export async function reviewDirectory(home: string, identity: ProofIdentity, round?: RoundId | "final") {
  if (round !== undefined) return roundDirectory(home, identity, round);
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  const names = await reviewNames(reviews);
  if (!names.length) throw new Error("No review round is reserved");
  if (names.some((name) => name.startsWith(finalReadPrefix))) return join(reviews, await latestFinalRead(reviews));
  return join(reviews, String(Math.max(...names.map(Number))));
}

export async function finishReview(home: string, identity: ProofIdentity, round: RoundId, findings: string, reviewer: string) {
  // The judge reads the name outside its <untrusted> wrapper, so it stays to name characters.
  if (!/^[\w.:@/+[\] -]+$/.test(reviewer) || !reviewer.trim()) throw new Error("--reviewer needs the model that wrote the findings, such as gpt-6.2-sol, in letters, digits and . : @ / + [ ] -");
  const bytes = await readFile(findings);
  if (!bytes.toString().trim()) throw new Error(`${findings} is empty. Save the reviewer's findings, or "No findings." when it found none`);
  const directory = await roundDirectory(home, identity, round);
  if (await panelOutcome(directory) !== "none") throw new Error(`Round ${round} is a panel round, and Hedge saves its findings once every lens is done. Rerun its failed lenses with hedge proof review, or wait for the running ones with hedge proof review --wait. For a PR that the user's rules exempt from the swarm, record hedge proof gap --kind panel --reason <the exception> instead`);
  await storeFindings(directory, identity, round, bytes, reviewer.trim(), "author");
  return directory;
}

export async function storeCapturedFindings(directory: string, identity: ProofIdentity, round: RoundId, answer: string, reviewer: string, usage?: Usage) {
  await storeFindings(directory, identity, round, Buffer.from(answer.trim() + "\n"), reviewer, "hedge", usage);
}

async function storeFindings(directory: string, identity: ProofIdentity, round: RoundId, bytes: Buffer, reviewer: string, capturedBy: CapturedBy, usage?: Usage) {
  const reservation = await readJson<Reservation | undefined>(join(directory, "round.json"), undefined);
  if (!reservation) throw new Error(`Review round ${round} is not reserved. Reserve it with review-start first`);
  if (reservation.commit !== identity.commit) throw new Error(`Round ${round} reviews ${reservation.commit}. Pass --commit ${short(reservation.commit)}, or reserve a round for this commit`);
  if (capturedBy === "author" && reservation.confirmation) throw new Error(confirmationCaptured(String(round)));
  const destination = join(directory, "findings.md");
  if (!(await sameContent(destination, bytes))) {
    const temporary = join(directory, ".findings-" + crypto.randomUUID());
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await link(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await sameContent(destination, bytes))) throw new Error(`Round ${round} already has other findings in ${destination}`);
    } finally { await rm(temporary, { force: true }); }
  }
  await writeJson(join(directory, "round.json"), { ...await readReservation(directory) ?? reservation, reviewer, capturedBy, ...usage ? { usage } : {} });
}

export async function respondToReview(home: string, identity: ProofIdentity, round: RoundId, responses: string, limitsNow: () => Promise<ReadLimits>, lockBudget: LockBudget) {
  const bytes = await readFile(responses);
  if (!bytes.toString().trim()) throw new Error(`${responses} is empty. Answer each finding: fixed in which commit, or rejected and why`);
  const directory = await roundDirectory(home, identity, round);
  const findings = await savedFindings(directory);
  if (findings === undefined) throw new Error(`Review round ${round} has no findings yet`);
  if (bytes.toString().split(/\r\n?|\n/).some((line) => fenceLine.test(line))) throw new Error(`${responses} holds a code fence, a line that starts with \`\`\` or ~~~. A numbered line that says fixed, rejected or known counts as an answer, also inside a fence. Quote an earlier answer with >, which answers nothing, and write code in single backticks.`);
  const { count, past } = numbersPast(findings, bytes.toString());
  if (past.length && !count) throw new Error(`Round ${round} has no findings, so it needs no answers.`);
  if (past.length) throw new Error(`Round ${round} has ${count} findings; answers numbered past them: ${spans(past)}. Number your answers by this list, which hedge proof show --round ${round} prints too:\n${answerNumbers(findings)}`);
  const missing = unanswered(findings, bytes.toString(), String(round));
  if (missing.length) throw new Error(`Answer findings ${missing.join(", ")} too: one line each, numbered by the list below, such as "${missing[0]}. fixed in 1a2b3c4: <how>", "${missing[0]}. rejected: <why>", or, at the review budget, "${missing[0]}. known: <why>" for a finding listed under Known issues. Minor and nit findings need no answer; a TESTS item gets a test-only rewrite or delete\n${answerNumbers(findings)}`);
  const limits = answeredFindings(findings, bytes.toString()).findings.some(({ answer }) => answer?.verdict === "known") ? await limitsNow() : undefined;
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  await mkdir(reviews, { recursive: true, mode: 0o700 });
  return lockBudget(reviews, async () => {
    if (limits) {
      const cap = capOf(limits);
      const { spent } = await readsSpent(home, identity);
      if (spent < cap) throw new Error(`Answer a finding "known" only once the review budget of ${cap} reads at review level ${limits.level} is spent; ${spent} ran. Fix or reject it now`);
    }
    const destination = join(directory, "responses.md");
    const temporary = `${destination}.${crypto.randomUUID()}`;
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await rename(temporary, destination);
    return destination;
  });
}

export const proofKinds = ["live-run", "ui-walk", "prod-shape", "cross-version", "shadow-diff", "post-deploy-watch"] as const;
export type ProofKind = (typeof proofKinds)[number];
const evidenceKinds = [...proofKinds, "mutation-sweep"] as const;
export type EvidenceKind = (typeof evidenceKinds)[number];
const gapKinds = [...proofKinds, "ci", "judge", "panel"] as const;
export type GapKind = (typeof gapKinds)[number];

export function proofKind(value: string): ProofKind {
  if (!(proofKinds as readonly string[]).includes(value)) throw new Error(`Unknown proof kind ${value}. Use one of ${proofKinds.join(", ")}`);
  return value as ProofKind;
}

export function evidenceKind(value: string): EvidenceKind {
  if (!(evidenceKinds as readonly string[]).includes(value)) throw new Error(`Unknown proof kind ${value}. Use one of ${evidenceKinds.join(", ")}`);
  return value as EvidenceKind;
}

export function gapKind(value: string): GapKind {
  if (!(gapKinds as readonly string[]).includes(value)) throw new Error(`Unknown gap kind ${value}. Use one of ${gapKinds.join(", ")}`);
  return value as GapKind;
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw error; }
}

export async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}`;
  await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

export type Owed = { kinds: ProofKind[]; none?: { reason: string; recordedAt: string }; author?: Family };

const requiredPath = (home: string, identity: ProofIdentity) => join(pullRequestDirectory(home, identity), "required.json");

export async function readOwed(home: string, identity: ProofIdentity): Promise<Owed | undefined> {
  const owed = await readJson<ProofKind[] | Owed | undefined>(requiredPath(home, identity), undefined);
  return Array.isArray(owed) ? { kinds: owed } : owed;
}

function settleAuthor(recorded: Owed | undefined, author: Family | undefined): Family {
  if (recorded?.author && author && recorded.author !== author) throw new Error(`The PR is recorded as written by ${recorded.author}. The author family does not change`);
  const settled = recorded?.author ?? author;
  if (!settled) throw new Error("Pass --author claude|gpt: no Claude Code or Codex session variable says which family wrote the PR");
  return settled;
}

export async function requireProofs(home: string, identity: ProofIdentity, kinds: string[], author?: Family) {
  const recorded = await readOwed(home, identity);
  const owed = new Set(recorded?.kinds ?? []);
  for (const kind of kinds) owed.add(proofKind(kind));
  const sorted = proofKinds.filter((kind) => owed.has(kind));
  await writeJson(requiredPath(home, identity), { kinds: sorted, author: settleAuthor(recorded, author) } satisfies Owed);
  return sorted;
}

export async function requireNone(home: string, identity: ProofIdentity, reason: string, author?: Family) {
  if (!reason.trim()) throw new Error("--none needs --reason with why the PR owes no proof");
  const recorded = await readOwed(home, identity);
  if (recorded?.kinds.length) throw new Error(`The PR already owes ${recorded.kinds.join(", ")}. A recorded kind stays owed`);
  const owed: Owed = { kinds: [], none: { reason, recordedAt: new Date().toISOString() }, author: settleAuthor(recorded, author) };
  await writeJson(requiredPath(home, identity), owed);
  return owed;
}

export async function authorOf(home: string, identity: ProofIdentity) {
  const author = (await readOwed(home, identity))?.author;
  if (!author) throw new Error("The PR has no recorded author family. Run hedge proof require with --author claude|gpt, or from the author's session");
  return author;
}

type Gap = { commit: string; reason: string; recordedAt: string; acceptance?: { instruction: string; acceptedAt: string; answer?: HeardAnswer } };

const gapPath = (home: string, identity: ProofIdentity, kind: GapKind) => join(pullRequestDirectory(home, identity), "gaps", `${kind}.json`);

export async function recordGap(home: string, identity: ProofIdentity, kind: string, reason: string, now = new Date()) {
  const path = gapPath(home, identity, gapKind(kind));
  if (!reason.trim()) throw new Error("A gap needs the reason the proof could not run");
  const earlier = await readJson<Gap | undefined>(path, undefined);
  const sameCommit = earlier?.commit === identity.commit;
  const kept = earlier?.acceptance && (kind !== "judge" || sameCommit) ? { acceptance: earlier.acceptance } : {};
  const gap: Gap = { commit: identity.commit, reason, recordedAt: kind === "judge" && sameCommit ? earlier.recordedAt : now.toISOString(), ...kept };
  await writeJson(path, gap);
  return gap;
}

async function agentInstructions(home: string) {
  const guides = join(home, ".agents/guides");
  const files = [join(home, ".agents/AGENTS.md"), ...(await entries(guides)).filter((name) => name.endsWith(".md")).sort().map((name) => join(guides, name))];
  return (await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")))).join("\n");
}
const minimumRule = 30;

function instructionSentences(instructions: string) {
  return instructions.split(/[.!?\n]+/).map((sentence) => normalized(sentence).replace(/^[^a-z0-9]+/, "")).filter((sentence) => sentence.length >= minimumRule);
}

type RecordedAnswer = { where: string; message?: string };
const messageOf = (answer: HeardAnswer | undefined) => answer && `${answer.thread}/${answer.message}`;

async function recordedAnswers(home: string) {
  const answers: RecordedAnswer[] = [];
  const root = ledgerRoot(home);
  for (const owner of await entries(root)) for (const name of await entries(join(root, owner))) for (const pr of await entries(join(root, owner, name))) {
    const [directory, repository] = [join(root, owner, name, pr), `${owner}/${name}`];
    for (const review of await reviewNames(join(directory, "reviews"))) {
      const round = await readJson<{ override?: string; answer?: HeardAnswer } | undefined>(join(directory, "reviews", review, "round.json"), undefined);
      if (round?.override) answers.push({ where: `${repository}#${pr} ${reviewLabel(review)}`, message: messageOf(round.answer) });
    }
    for (const file of (await entries(join(directory, "gaps"))).filter((entry) => entry.endsWith(".json"))) {
      const acceptance = (await readJson<Gap | undefined>(join(directory, "gaps", file), undefined))?.acceptance;
      if (acceptance) answers.push({ where: `${repository}#${pr} ${file.slice(0, -5)} gap`, message: messageOf(acceptance.answer) });
    }
  }
  return answers;
}

export async function refuseInstructionQuote(home: string, text: string) {
  const answer = normalized(text);
  if (instructionSentences(await agentInstructions(home)).some((sentence) => answer.includes(sentence))) {
    throw new Error("This quotes the user's instructions in ~/.agents, not their answer to this question. A standing rule there is recorded once with hedge proof standing; otherwise ask the user and record their reply");
  }
}

export const retiredStandingKinds = ["review", "judge", "post-deploy-watch"];
const standingKinds = gapKinds.filter((kind) => !retiredStandingKinds.includes(kind));
export type StandingKind = GapKind;
/** repositories, when set, are the only repositories whose PRs the rule covers, as owner/name. */
type Standing = { kind: StandingKind; until: string; rule: string; recordedAt: string; repositories?: string[] };
const standingPath = (home: string) => join(ledgerRoot(home), "standing.json");

function standingKind(value: string): StandingKind {
  if (retiredStandingKinds.includes(value)) throw new Error(`A standing rule no longer takes ${value}. Decide a review round with --agent '<your reason>', and a ${retiredStandingKinds.slice(1).join(" or ")} gap with hedge decision record --mark 🤖: both land in the decision ledger`);
  if (!(standingKinds as readonly string[]).includes(value)) throw new Error(`Unknown standing kind ${value}. Use one of ${standingKinds.join(", ")}`);
  return value as StandingKind;
}

/** GitHub names a repository without regard to case: a scope compares owner/name in lower case. */
const scopeKey = (repositories: string[] | undefined) => repositories?.map((repository) => repository.toLowerCase()).sort().join(",") ?? "";

/**
 * A standing rule is recorded with the command the user's instructions give for it. repositories, from --repositories,
 * limits it to the PRs of those repositories; the scope is part of the command their instructions must hold.
 */
export async function recordStanding(home: string, kinds: string, until: string, rule: string, repositories?: string) {
  const covered = kinds.split(",").map((kind) => standingKind(kind.trim()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until))) throw new Error("--until needs a date such as 2026-11-02");
  const scope = repositories === undefined ? undefined : repositories.split(",");
  if (scope && !scope.every((repository) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))) throw new Error("--repositories needs owner/name repositories separated by commas, such as owner/name");
  const command = `hedge proof standing --kind ${kinds} --until ${until} ${repositories ? `--repositories ${repositories} ` : ""}--rule "${rule}"`;
  if (normalized(rule).length < minimumRule || !normalized(await agentInstructions(home)).includes(normalized(command))) {
    throw new Error(`The user's instructions in ~/.agents/AGENTS.md or ~/.agents/guides must hold this command word for word: ${command}. Only their own instructions set a standing rule, its kinds, its repositories, and its date`);
  }
  const recordedAt = new Date().toISOString();
  const recorded = covered.map((kind): Standing => ({ kind, until, rule, recordedAt, ...scope ? { repositories: scope } : {} }));
  const others = (await listStanding(home)).filter((record) => !covered.includes(record.kind) || scopeKey(record.repositories) !== scopeKey(scope));
  await writeJson(standingPath(home), [...others, ...recorded]);
  return recorded;
}

export const listStanding = (home: string) => readJson<Standing[]>(standingPath(home), []);

/**
 * The live standing rule of a kind for a PR of repository: a record whose kind, rule, and scope a current command in
 * the user's instructions still names, before both dates. A scoped rule covers only its repositories; a rule without
 * a scope covers every repository.
 */
export async function standingFor(home: string, kind: StandingKind, now: Date, repository: string) {
  if (!standingKinds.includes(kind)) return undefined;
  const today = now.toISOString().slice(0, 10);
  const commands = standingCommands(await agentInstructions(home));
  const live = (standing: Standing) => standing.kind === kind && today < standing.until
    && (!standing.repositories || standing.repositories.some((covered) => covered.toLowerCase() === repository.toLowerCase()))
    && commands.some((command) => command.kinds.includes(kind) && normalized(command.rule) === normalized(standing.rule) && scopeKey(command.repositories) === scopeKey(standing.repositories) && today < command.until);
  return (await listStanding(home)).find(live);
}

function standingCommands(instructions: string) {
  const commands = instructions.replace(/\s+/g, " ").matchAll(/hedge proof standing --kind ([a-z,-]+) --until (\d{4}-\d{2}-\d{2}) (?:--repositories (\S+) )?--rule ["“]([^"”]*)["”]/g);
  return [...commands].map(([, kinds, until, repositories, rule]) => ({ kinds: kinds!.split(","), until: until!, repositories: repositories?.split(","), rule: rule! }));
}

export async function judgeGap(home: string, identity: ProofIdentity, now: Date, decisions: Decisions, tier: Tier) {
  const gap = await readJson<Gap | undefined>(gapPath(home, identity, "judge"), undefined);
  if (gap?.commit !== identity.commit) return undefined;
  const weighed = await gapAcceptance({ home, identity, now, decisions, tier }, gap, "judge");
  return { reason: gap.reason, acceptance: weighed.acceptance, lapsed: weighed.lapsed, kept: weighed.kept, line: weighed.acceptance?.line ?? notAccepted(decisions, weighed), condition: weighed.condition };
}

export type JudgeGap = NonNullable<Awaited<ReturnType<typeof judgeGap>>>;

export function withBrokenConditions(gap: JudgeGap, broken: string[]): JudgeGap & { broken?: string[] } {
  if (!gap.acceptance || !broken.length) return gap;
  return { ...gap, acceptance: undefined, line: `not accepted (the judge finds the condition of ${broken.map(conditionName).join(", ")} broken)`, broken };
}

const standingConditionPrefix = "standing rule ";
export const isStandingCondition = (id: string) => id.startsWith(standingConditionPrefix);
export const conditionName = (id: string) => isStandingCondition(id) ? id : `decision ${id}`;

export const judgeGapProof = (commit: string, gap: JudgeGap): GapProof => ({
  commit, reason: gap.reason, ...acceptedPart(gap.acceptance), ...!gap.acceptance && gap.lapsed ? { lapsed: gap.lapsed } : {}, text: gap.line,
});

export type Decisions = DecisionState[] | { unreachable: string };

export async function readDecisions(ledger: Ledger): Promise<Decisions> {
  try { return fold(await ledger.read()); }
  catch (error) { return { unreachable: (error as Error).message }; }
}

type Acceptance = { by: "the user" | "agent" | "standing rule"; line: string; id?: string; mark?: Mark };
export type Condition = { id: string; kind: string; condition: string };
type Weigh = { home: string; identity: ProofIdentity; now: Date; decisions: Decisions; tier: Tier; unread?: string; ci?: CiResult; readOnly?: boolean };
type Weighed = { acceptance?: Acceptance; lapsed?: { id: string; reason: string }; condition?: Condition; kept?: string };

async function gapAcceptance(weigh: Weigh, gap: Gap | undefined, kind: GapKind): Promise<Weighed> {
  const { home, identity, now, decisions, tier, unread, ci } = weigh;
  if (gap?.acceptance) return { acceptance: { by: "the user", line: `accepted ("${gap.acceptance.instruction}")` } };
  const afterGap = (decision: DecisionState) => kind !== "judge" || !gap || decision.at >= gap.recordedAt;
  const ledger = (Array.isArray(decisions) ? decisions : []).filter(afterGap);
  const accepted = (decision: DecisionState, by: Acceptance["by"]): Weighed => ({
    acceptance: { by, line: `accepted by ${decision.mark} decision ${decision.id} (${decision.answer})`, id: decision.id, mark: decision.mark },
    ...decision.scope.condition ? { condition: { id: decision.id, kind, condition: decision.scope.condition } } : {},
  });
  const users = usersAcceptance(ledger, identity, kind);
  if (users) return accepted(users, "the user");
  const kept = keptOwed(ledger, identity, kind);
  const agent = agentsAcceptance(ledger, identity, kind);
  const lapse = agent && (kept ? `the user keeps it owed, decision ${kept.id}`
    : unread ? `the PR body is unread: ${unread}` : tier === "ungraded" ? "ungraded" : kind === "ci" && ci?.state !== "none" ? `CI on HEAD is ${ci?.state ?? "unknown"}` : undefined);
  if (agent && !lapse) return accepted(agent, "agent");
  const lapsed = agent && lapse ? { id: agent.id, reason: lapse } : undefined;
  const standing = kept || !Array.isArray(decisions) ? undefined : await standingFor(home, kind, now, identity.repository);
  if (!standing) return { lapsed, ...kept ? { kept: kept.id } : {} };
  const scoped = standing.repositories ? { condition: { id: `${standingConditionPrefix}${kind} until ${standing.until}`, kind, condition: standing.rule } } : {};
  return { acceptance: { by: "standing rule", line: `accepted by standing rule until ${standing.until}${standing.repositories ? ` for ${standing.repositories.join(", ")}` : ""}` }, ...scoped };
}

const lapseOf = ({ lapsed }: Weighed) => lapsed && { lapsed: lapsed.id };
const countedGap = (weighed: Weighed) => ({ condition: weighed.condition, ...lapseOf(weighed) });

const notAccepted = (decisions: Decisions, { lapsed }: Weighed) => lapsed ? `not accepted (🤖 decision ${lapsed.id} lapsed: ${lapsed.reason})` : Array.isArray(decisions) ? "not accepted" : `not accepted: hub unreachable (${decisions.unreachable})`;

export type GapProof = { commit?: string; reason?: string; accepted?: { by: Acceptance["by"]; mark?: Mark; id?: string }; lapsed?: { id: string; reason: string }; text: string };

const acceptedPart = (acceptance: Acceptance | undefined) =>
  acceptance ? { accepted: { by: acceptance.by, ...acceptance.mark ? { mark: acceptance.mark } : {}, ...acceptance.id ? { id: acceptance.id } : {} } } : {};

function gapProof(gap: Gap | undefined, weighed: Weighed, decisions: Decisions): GapProof {
  const { acceptance, lapsed } = weighed;
  return {
    ...gap ? { commit: gap.commit, reason: gap.reason } : {},
    ...acceptedPart(acceptance),
    ...!acceptance && lapsed ? { lapsed } : {},
    text: acceptance?.line ?? notAccepted(decisions, weighed),
  };
}

const gapText = (gap: GapProof) => gap.commit ? `gap from ${short(gap.commit)}, ${gap.text}: ${gap.reason}` : `gap ${gap.text}; no gap reason recorded`;

const short = (commit: string) => commit.slice(0, 7);

export async function entries(directory: string) {
  try { return await readdir(directory); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return []; throw error; }
}

async function newestFile(directory: string) {
  const times = await Promise.all((await entries(directory)).map(async (name) => (await stat(join(directory, name), { bigint: true })).mtimeNs));
  return times.reduce<bigint | undefined>((newest, time) => newest === undefined || time > newest ? time : newest, undefined);
}

type Proved = { directory?: string; reuse?: Reuse; time: bigint };

async function provedCommits(home: string, identity: ProofIdentity, kind: ProofKind) {
  const pullRequest = pullRequestDirectory(home, identity);
  const proved = new Map<string, Proved>();
  for (const commit of (await entries(pullRequest)).filter((name) => sha.test(name))) {
    const directory = join(pullRequest, commit, kind);
    const time = await newestFile(directory);
    if (time !== undefined) proved.set(commit, { directory, time });
  }
  const reused = join(pullRequest, "reused", kind);
  for (const file of await entries(reused)) {
    const commit = file.replace(/\.json$/, "");
    if (!sha.test(commit) || proved.has(commit)) continue;
    proved.set(commit, { reuse: await readJson<Reuse>(join(reused, file), { from: "", reason: "", recordedAt: "" }), time: (await stat(join(reused, file), { bigint: true })).mtimeNs });
  }
  return proved;
}

type Status = { problem: "missing" | "gap" | undefined; line: string; covered?: string; evidence?: string; condition?: Condition; lapsed?: string; unread?: true };

export type KindProof = { kind: ProofKind; line: string } & (
  | { state: "pending" }
  | { state: "ran"; commit: string; directory: string; capture?: Capture }
  | { state: "reused"; from: string; reason: string; directory: string }
  | { state: "carried"; from: string; origin?: string; merges: number; quiet?: number; reason?: string; directory: string; capture?: Capture }
  | { state: "gap"; accepted: boolean; gap: GapProof }
  | { state: "missing"; newest?: string });
type KindState = KindProof extends infer P ? P extends KindProof ? Omit<P, "kind" | "line"> : never : never;

function kindLine(kind: ProofKind, proof: KindState) {
  switch (proof.state) {
    case "pending": return `${kind}: pending until the PR lands`;
    case "ran": return `${kind}: evidence at HEAD in ${proof.directory}${captured(proof.capture)}`;
    case "reused": return `${kind}: evidence reused from ${short(proof.from)}: ${proof.reason}`;
    case "carried": return `${kind}: evidence of ${short(proof.from)} carried across ${carriedAcross(proof)}${captured(proof.capture)}`;
    case "gap": return `${kind}: ${gapText(proof.gap)}`;
    case "missing": return proof.newest
      ? `${kind}: missing at HEAD; the newest evidence is at ${short(proof.newest)}. Save new evidence, or run hedge proof save --kind ${kind} --reuse-from ${short(proof.newest)} --reason <why it still proves HEAD>`
      : `${kind}: missing`;
  }
}

const captured = (capture: Capture | undefined) => capture ? `; ${captureText(capture)}` : "";
export const carriedAcross = ({ merges, quiet, reason }: { merges: number; quiet?: number; reason?: string }) =>
  quiet ? `${quiet} quiet commit(s) (${reason})${merges ? ` and ${merges} clean merge(s) of the base` : ""}` : `${merges} clean merge(s) of the base`;

const evidenceDirectory = (home: string, identity: ProofIdentity, kind: ProofKind, proof: Proved) => proof.directory ?? join(pullRequestDirectory(home, identity), proof.reuse!.from, kind);
const evidenceState = async (identity: ProofIdentity, proof: Proved, directory: string): Promise<KindState> => {
  if (proof.reuse) return { state: "reused", from: proof.reuse.from, reason: proof.reuse.reason, directory };
  const capture = await runnerCapture(directory);
  return { state: "ran", commit: identity.commit, directory, ...capture ? { capture } : {} };
};

async function carriedState(found: NonNullable<ReturnType<typeof reviewedThrough>>, proof: Proved, directory: string): Promise<KindState> {
  const capture = proof.reuse ? undefined : await runnerCapture(directory);
  const quiet = found.quiet.length ? { quiet: found.quiet.length, reason: quietReason(found.kinds) } : {};
  return { state: "carried", from: found.from, origin: proof.reuse?.from ?? found.from, merges: found.merges.length, ...quiet, directory, ...capture ? { capture } : {} };
}

type KindStatus = Pick<Status, "problem" | "condition" | "lapsed"> & { proof: KindProof; evidence?: string };

const kindStatusOf = (kind: ProofKind, problem: Status["problem"], state: KindState, evidence?: string): KindStatus =>
  ({ problem, proof: { kind, line: kindLine(kind, state), ...state } as KindProof, evidence });

async function kindStatus(weigh: Weigh, kind: ProofKind, landed: boolean, cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit, sameTree?: SameTree): Promise<KindStatus> {
  const { home, identity, decisions } = weigh;
  const status = (problem: Status["problem"], state: KindState, evidence?: string) => kindStatusOf(kind, problem, state, evidence);
  if (kind === "post-deploy-watch" && !landed) return status(undefined, { state: "pending" });
  const gap = await readJson<Gap | undefined>(gapPath(home, identity, kind), undefined);
  const weighed = await gapAcceptance(weigh, gap, kind);
  const acceptance = weighed.acceptance;
  const gapState = (): KindState => ({ state: "gap", accepted: acceptance !== undefined, gap: gapProof(gap, weighed, decisions) });
  if (acceptance?.by === "the user") return { ...status(undefined, gapState()), ...countedGap(weighed) };
  const proved = await provedCommits(home, identity, kind);
  const head = proved.get(identity.commit);
  if (head) { const directory = evidenceDirectory(home, identity, kind, head); return status(undefined, await evidenceState(identity, head, directory), directory); }
  const carried = reviewedThrough(identity.commit, new Set(proved.keys()), cleanBaseMerge, quietCommit, carryLimits, sameTree);
  if (carried) {
    const proof = proved.get(carried.from)!;
    const directory = evidenceDirectory(home, identity, kind, proof);
    return status(undefined, await carriedState(carried, proof, directory), directory);
  }
  if (gap) return { ...status(acceptance ? undefined : "gap", gapState()), ...countedGap(weighed) };
  const newest = [...proved].sort(([, a], [, b]) => (a.time < b.time ? 1 : -1))[0]?.[0];
  return { ...status("missing", newest ? { state: "missing", newest } : { state: "missing" }), ...lapseOf(weighed) };
}

type FinishedReview = { name: string; commit: string; reviewer?: string; finishedAt: bigint; panel: boolean; scope?: string; from?: string; forkBase?: string };
type StoredReview = FinishedReview & { directory: string; conflictRead?: boolean; quietRead?: boolean };

export const confirmationCaptured = (round: string) => `A confirmation read takes only the findings Hedge captures. Run hedge proof review again to retry ${reviewLabel(round)}`;

async function finishedReviewsIn(reviews: string) {
  const finished: StoredReview[] = [];
  for (const name of await reviewNames(reviews)) {
    const directory = join(reviews, name);
    const reservation = await readJson<(ProofIdentity & { reviewer?: string; capturedBy?: CapturedBy; scope?: string; from?: string; forkBase?: string; conflictRead?: boolean; quietRead?: boolean; confirmation?: boolean; unreadable?: boolean }) | undefined>(join(directory, "round.json"), undefined);
    const findings = await stat(join(directory, "findings.md"), { bigint: true }).catch(() => undefined);
    const panel = await panelOutcome(directory);
    const counted = (panel === "none" && (!reservation?.confirmation || reservation.capturedBy === "hedge")) || (panel === "finished" && reservation?.capturedBy === "hedge");
    if (reservation && findings && counted && !reservation.unreadable) finished.push({ name, directory, commit: reservation.commit, reviewer: reservation.reviewer, finishedAt: findings.mtimeNs, panel: panel === "finished", scope: reservation.scope, from: reservation.from, forkBase: reservation.forkBase, conflictRead: reservation.conflictRead, quietRead: reservation.quietRead });
  }
  return finished.sort((a, b) => (a.finishedAt < b.finishedAt ? -1 : a.finishedAt > b.finishedAt ? 1 : 0));
}

async function allFinishedReviews(home: string, identity: ProofIdentity) {
  const stores = [join(pullRequestDirectory(home, identity), "reviews"), ...await otherStores(home, identity)];
  const finished = (await Promise.all(stores.map(finishedReviewsIn))).flat();
  return finished.sort((a, b) => (a.finishedAt < b.finishedAt ? -1 : a.finishedAt > b.finishedAt ? 1 : 0));
}

export async function finishedReviews(home: string, identity: ProofIdentity): Promise<FinishedReview[]> {
  return finishedReviewsIn(join(pullRequestDirectory(home, identity), "reviews"));
}

const reviewLabel = (name: string) => name.startsWith(finalReadPrefix) ? `final read ${name.slice(finalReadPrefix.length)}` : `round ${name}`;

export type CleanBaseMerge = (commit: string) => string | undefined;
export type QuietCommit = (commit: string) => QuietStep | undefined;
type Carried = { commit: string; from: string; merges: string[]; quiet?: string[]; reason?: string; recordedAt: string };
const carriedPath = (home: string, identity: ProofIdentity, commit: string) => join(pullRequestDirectory(home, identity), "carried", `${commit}.json`);
export const carryLimits = { merges: 20, quiet: 30 };
const unlimited = { merges: Infinity, quiet: Infinity };

function reviewedThroughMerges(start: string, reviewed: Set<string>, cleanBaseMerge: CleanBaseMerge) {
  const found = reviewedThrough(start, reviewed, cleanBaseMerge, () => undefined);
  return found && { from: found.from, merges: found.merges };
}

function reviewedThrough(start: string, reviewed: Set<string>, cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit, limits = carryLimits, sameTree?: SameTree) {
  const merges: string[] = [];
  const quiet: string[] = [];
  const kinds = new Set<DeltaKind>();
  const cancelled = new Map<string, string>();
  let commit: string | undefined = start;
  while (commit && merges.length <= limits.merges && quiet.length <= limits.quiet) {
    const undone = cancelled.get(commit);
    if (undone) { cancelled.delete(commit); commit = undone; continue; }
    if (reviewed.has(commit) && !cancelled.size) return { from: commit, merges, quiet, kinds: [...kinds] };
    const merged = cleanBaseMerge(commit);
    if (merged) { merges.push(commit); commit = merged; continue; }
    const step = quietCommit(commit);
    if (step) {
      quiet.push(commit);
      if (step.cancels) cancelled.set(step.cancels.commit, step.cancels.parent);
      step.kinds.forEach((kind) => kinds.add(kind));
      commit = step.parent;
      continue;
    }
    if (!cancelled.size && sameTree) {
      const restored = sameTree(commit, reviewed, limits.quiet - quiet.length);
      if (restored) {
        quiet.push(...restored.commits);
        kinds.add("unchanged");
        return { from: restored.from, merges, quiet, kinds: [...kinds] };
      }
    }
    break;
  }
  if (!sameTree) return undefined;
  const restored = sameTree(start, reviewed, limits.quiet);
  return restored ? { from: restored.from, merges: [], quiet: restored.commits, kinds: ["unchanged" as const] } : undefined;
}

const quietSince = (identity: ProofIdentity, counted: FinishedReview[], cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit) =>
  reviewedThrough(identity.commit, new Set(counted.map((review) => review.commit)), cleanBaseMerge, quietCommit, unlimited);

const coversQuietBase = (base: string, match: ReturnType<typeof reviewedThrough>, merge: CleanBaseMerge, onHistory: OnHistory | undefined) =>
  match !== undefined && (base === match.from || (coversReview(base, match.from, merge) && (!onHistory || onHistory(base))));

function gateCarry(identity: ProofIdentity, finished: FinishedReview[], cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit, sameTree?: SameTree) {
  const firstPanel = finished.find((review) => review.panel);
  const counted = firstPanel ? finished.filter((review) => review.finishedAt >= firstPanel.finishedAt) : finished;
  const latest = counted.at(-1)?.commit;
  const latestTree: SameTree | undefined = sameTree && latest ? (start, _, limit) => sameTree(start, new Set([latest]), limit) : undefined;
  return { counted, found: reviewedThrough(identity.commit, new Set(counted.map((review) => review.commit)), cleanBaseMerge, quietCommit, carryLimits, latestTree) };
}

export type ReviewBudget = { level: Level; cap: number; spent: number };

export async function reviewBudget(home: string, identity: ProofIdentity): Promise<ReviewBudget | undefined> {
  const pin = await pinnedLevel(home, identity);
  if (!pin) return undefined;
  return { level: pin.level, cap: capOf({ level: pin.level }), spent: (await readsSpent(home, identity)).spent };
}

export async function pushCarry(home: string, identity: ProofIdentity, quietCommit: QuietCommit, sameTree: SameTree) {
  const { counted, found } = gateCarry(identity, await finishedReviews(home, identity), () => undefined, quietCommit, sameTree);
  return { reviewed: counted.map((review) => review.commit), carried: found !== undefined };
}

async function carryForward(home: string, identity: ProofIdentity, found: ReturnType<typeof reviewedThrough>, readOnly = false) {
  if (!found || (!found.merges.length && !found.quiet.length)) return undefined;
  const quiet = found.quiet.length ? { quiet: found.quiet, reason: quietReason(found.kinds) } : {};
  const carried: Carried = { commit: identity.commit, from: found.from, merges: found.merges, ...quiet, recordedAt: new Date().toISOString() };
  if (!readOnly) await writeJson(carriedPath(home, identity, identity.commit), carried);
  return carried;
}

const panelHint = "Run hedge proof review, which runs the lenses of the PR's review level, or, for a PR that the user's rules exempt from the swarm, record hedge proof gap --kind panel --reason <the exception>";

const isFullPanel = (review: Pick<FinishedReview, "panel" | "scope">) => review.panel && review.scope !== "final";

async function reviewStatus(weigh: Weigh, cleanBaseMerge: CleanBaseMerge, quietCommit: QuietCommit, sameTree?: SameTree): Promise<Status & { panelGap?: GapProof }> {
  const { home, identity, decisions, readOnly } = weigh;
  const all = await finishedReviews(home, identity);
  const carry = gateCarry(identity, all, cleanBaseMerge, quietCommit, sameTree);
  if (all.some(isFullPanel)) return headReview(home, identity, carry, readOnly);
  const gap = await readJson<Gap | undefined>(gapPath(home, identity, "panel"), undefined);
  const weighed = await gapAcceptance(weigh, gap, "panel");
  const acceptance = weighed.acceptance;
  if (!gap && acceptance?.by !== "the user") return { problem: "missing", line: `review: no finished panel round on the PR${all.length ? `; ${all.length} single-reviewer review(s) do not count` : ""}. ${panelHint}`, ...lapseOf(weighed) };
  const panelGap = gapProof(gap, weighed, decisions);
  const line = `panel ${gapText(panelGap)}`;
  const head = await headReview(home, identity, carry, readOnly);
  if (!acceptance) return { problem: head.problem ?? "gap", line: `${head.line}; ${line}`, panelGap, ...countedGap(weighed) };
  return { ...head, line: `${head.line}; ${line}`, covered: head.covered && `${head.covered}, ${line}`, panelGap, ...countedGap(weighed) };
}

async function headReview(home: string, identity: ProofIdentity, { counted: finished, found }: ReturnType<typeof gateCarry>, readOnly = false): Promise<Status> {
  const head = finished.filter((review) => review.commit === identity.commit).at(-1);
  if (head) {
    const covered = `${reviewLabel(head.name)}${head.reviewer ? ` by ${head.reviewer}` : ""}`;
    return { problem: undefined, line: `review: HEAD reviewed in ${covered}`, covered };
  }
  const carried = await carryForward(home, identity, found, readOnly);
  if (carried?.reason) {
    const review = finished.filter((done) => done.commit === carried.from).at(-1)!;
    const merges = carried.merges.length ? ` and ${carried.merges.length} clean merge(s) of the base` : "";
    const covered = `final read carried from ${short(carried.from)}: ${carried.reason}`;
    return { problem: undefined, line: `review: ${covered} (${reviewLabel(review.name)}${review.reviewer ? ` by ${review.reviewer}` : ""}; ${carried.quiet!.length} quiet commit(s)${merges})`, covered };
  }
  if (carried) return { problem: undefined, line: `review: HEAD carried forward from the review of ${short(carried.from)} across ${carried.merges.length} clean merge(s) of the base`, covered: `carried from ${short(carried.from)}` };
  const latest = finished.at(-1);
  return { problem: "missing", line: latest ? `review: HEAD not reviewed, last review covered ${short(latest.commit)}` : "review: HEAD not reviewed", unread: true };
}

async function responseStatuses(home: string, identity: ProofIdentity, body: string | undefined): Promise<Status[]> {
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  const statuses = await Promise.all((await finishedReviews(home, identity)).map(async ({ name }): Promise<Status | undefined> => {
    const findings = await readFile(join(reviews, name, "findings.md"), "utf8");
    const responses = await readFile(join(reviews, name, "responses.md"), "utf8").catch(() => "");
    const missing = unanswered(findings, responses, name);
    if (missing.length) return { problem: "missing", line: `review: ${reviewLabel(name)} has unanswered findings ${missing.join(", ")}; answer each with hedge proof respond --round ${name} <responses.md>` };
    const unlisted = body === undefined ? [] : unlistedKnown(findings, responses, knownIssues(body));
    if (unlisted.length) return { problem: "missing", line: `known issues: ${reviewLabel(name)} answers findings ${unlisted.join(", ")} known, but the "## Known issues" section of the PR body does not list their file:line` };
    const blockers = knownBlockers(findings, responses);
    return blockers.length ? { problem: "missing", line: `known issues: ${reviewLabel(name)} answers findings ${blockers.join(", ")} known, and an open blocker holds the merge` } : undefined;
  }));
  return statuses.filter((status) => status !== undefined);
}

export type CiResult = { state: "green" | "red" | "pending" | "none" | "unknown"; detail: string; checks?: string[]; forJudge?: { detail: string; checks: string[] } };

type CiStatus = Omit<Status, "problem"> & { problem: Status["problem"] | "pending"; gap?: GapProof };

async function ciStatus(weigh: Weigh, ci: CiResult): Promise<CiStatus> {
  const { home, identity, decisions } = weigh;
  const line = `ci: ${ci.state}, ${ci.detail}`;
  if (ci.state === "green") return { problem: undefined, line, covered: "green" };
  const gap = await readJson<Gap | undefined>(gapPath(home, identity, "ci"), undefined);
  const weighed = await gapAcceptance({ ...weigh, ci }, gap, "ci");
  if (!gap && weighed.acceptance?.by !== "the user") return ci.state === "pending" ? { problem: "pending", line, ...lapseOf(weighed) } : { problem: "missing", line: `${line}. Fix it, or record hedge proof gap --kind ci --reason <why CI cannot run> when it cannot run here`, ...lapseOf(weighed) };
  const recorded = gapProof(gap, weighed, decisions);
  return { problem: weighed.acceptance ? undefined : "gap", line: `${line}; ${gapText(recorded)}`, covered: "gap accepted", gap: recorded, ...countedGap(weighed) };
}

export const ciRunningCode = 75;
const gateCodes = { missing: 1, gap: 3, pending: ciRunningCode } as const;

export type PushedHead = { commit: string; body?: string; policy?: CiPolicy } | { error: string };

function headStatus(identity: ProofIdentity, before: PushedHead, after: PushedHead): Status {
  if ("error" in before) return { problem: "missing", line: `head: cannot read the PR head on GitHub (${before.error})` };
  if (before.commit !== identity.commit) return { problem: "missing", line: `head: ${short(identity.commit)} is not the PR's head on GitHub (${short(before.commit) || "none"}); push it` };
  if ("error" in after) return { problem: "missing", line: `head: cannot read the PR head on GitHub again (${after.error})` };
  if (after.commit !== before.commit) return { problem: "missing", line: `head: the PR head moved to ${short(after.commit)} while the gate read CI; run the gate again` };
  return { problem: undefined, line: `head: ${short(identity.commit)} is the PR's head on GitHub` };
}

const policyNames: Record<keyof CiPolicy, string> = { base: "base branch", draft: "draft state", state: "state", mergedAt: "merge time", defaultBranch: "default branch", noCi: "no-ci label" };
const spoken = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];

function policyStatus(before: PushedHead, after: PushedHead, during: string): Status | undefined {
  const [was, now] = [before, after].map((head) => "policy" in head ? head.policy : undefined);
  if (!was || !now) return undefined;
  const changed = (Object.keys(policyNames) as (keyof CiPolicy)[]).filter((field) => was[field] !== now[field]);
  return changed.length ? { problem: "missing", line: `pr: the PR's ${spoken(changed.map((field) => policyNames[field]))} changed on GitHub ${during}; run the gate again` } : undefined;
}

export function movedStatus(identity: ProofIdentity, before: PushedHead, after: PushedHead, during: string): Status | undefined {
  if ("error" in after) return undefined;
  if (after.commit !== identity.commit) return { problem: "missing", line: `head: the PR head moved to ${short(after.commit)} ${during}; run the gate again` };
  return policyStatus(before, after, during);
}

export type GateOptions = { ci: () => CiResult; pushedHead: () => PushedHead; pushedAgain?: () => PushedHead; openBotFindings: () => Promise<Thread[]>; ledger: Ledger; landed?: boolean; readOnly?: boolean; cleanBaseMerge?: CleanBaseMerge; quietCommit?: QuietCommit; sameTree?: SameTree; now?: Date };

// A fenced block is an example, never the section: drop it before looking for the heading.
const unfenced = (body: string) => body.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "");
export const knownIssues = (body: string) => (/^#+\s*Known issues\b.*$([\s\S]*?)(?=^#|(?![\s\S]))/im.exec(unfenced(body))?.[1] ?? "").split("\n").filter((line) => /^\s*[-*]\s+\S/.test(line)).map((line) => line.trim());
const knownBlocker = (body: string) => knownIssues(body).find((line) => /^[-*]\s+\**blocker\b/i.test(line));

async function botFindingStatus(identity: ProofIdentity, openBotFindings: () => Promise<Thread[]>): Promise<Status | undefined> {
  let open: Thread[];
  try { open = await openBotFindings(); }
  catch (error) { return { problem: "missing", line: `bot threads: cannot read the PR's review threads on GitHub (${(error as Error).message.trim().split("\n")[0]}); run the gate again` }; }
  if (!open.length) return undefined;
  const waiting = open.length === 1 ? "1 bot finding waits" : `${open.length} bot findings wait`;
  const threads = open.map((thread) => `${thread.url} (${thread.location})`).join(", ");
  return { problem: "missing", line: `bot threads: ${waiting} for an answer: ${threads}. Fix each one and run hedge pr bot-threads --repo ${identity.repository} --pr ${identity.pr} --fixed <URL>, or reply in the thread with why it does not hold, then run the gate again` };
}

const decisionsColumns = ["question", "answer", "who", "where"];
const noDecisionsLine = "No load-bearing decisions.";
type Shown = { row?: string[]; paragraph?: string; code: number; quote: number };

export function showsDecisions(body: string) {
  if (typeof Bun.markdown?.html !== "function") return undefined;
  let shows = false;
  const shown: Shown = { code: 0, quote: 0 };
  const endParagraph = () => { shows ||= shown.paragraph?.split("\n").some((line) => line.trim() === noDecisionsLine) ?? false; shown.paragraph = undefined; };
  new HTMLRewriter()
    .on("blockquote", { element(quote) { shown.quote += 1; quote.onEndTag(() => { shown.quote -= 1; }); } })
    .on("table tr", { element(row) { if (shown.quote) return; shown.row = []; row.onEndTag(() => { shows ||= Bun.deepEquals(shown.row?.map((cell) => cell.trim().toLowerCase()), decisionsColumns); shown.row = undefined; }); } })
    .on("th", { element() { shown.row?.push(""); } })
    .on("p", { element(paragraph) { if (shown.quote) return; endParagraph(); shown.paragraph = ""; paragraph.onEndTag(endParagraph); } })
    .on("br", { element() { if (shown.paragraph !== undefined) shown.paragraph += "\n"; } })
    .on("pre, code, del, s", { element(code) { shown.code += 1; code.onEndTag(() => { shown.code -= 1; }); } })
    .onDocument({ text({ text }) {
      if (shown.row?.length) shown.row[shown.row.length - 1] += text;
      if (shown.paragraph !== undefined) shown.paragraph += shown.code ? "\0" : text;
    } })
    .transform(Bun.markdown.html(body));
  endParagraph();
  return shows;
}

export function decisionsStatus(identity: ProofIdentity, head: PushedHead): Status | undefined {
  if (!("body" in head) || head.body === undefined) return undefined;
  const shows = showsDecisions(head.body);
  if (shows) return undefined;
  if (shows === undefined) return { problem: "missing", line: `decisions: Bun ${Bun.version} cannot render the PR body as Markdown to find its Decisions table; run bun upgrade to Bun 1.3.8 or newer, then run the gate again` };
  return { problem: "missing", line: `decisions: the PR body has no Decisions table and no "No load-bearing decisions." line; run hedge decision list --pr ${identity.repository}#${identity.pr} and write the table with the pr-description skill, or that line when no decision is on record` };
}

function heldStatus(head: PushedHead): Status | undefined {
  const blocker = "body" in head && head.body !== undefined ? knownBlocker(head.body) : undefined;
  return blocker ? { problem: "missing", line: `known issues: an open blocker holds the merge: ${blocker}` } : undefined;
}

export type ProofSummary = {
  repository: string; pr: number; commit: string; tier: Tier; code: number; reviewLevel?: string; reads?: number; gatedAt?: string;
  owed: { state: "unrecorded" | "none" | "owed"; kinds: ProofKind[]; reason?: string; line?: string };
  kinds: KindProof[];
  review: { state: "covered" | "missing" | "gap"; covered?: string; panelGap?: GapProof; unanswered: string[]; line: string; dropped?: string[] };
  head: { state: "pushed" | "missing"; line: string };
  ci: { state: CiResult["state"]; detail: string; checks?: string[]; gap?: GapProof; line: string };
  judge: JudgeSummary;
  lapsed: string[]; lapsedLine?: string; voided: string[]; receipt?: string; held?: string; decisions?: string; botFindings?: string; growth?: Growth;
};

export type JudgeSummary = { state: "pass" | "fail" | "unavailable" | "skipped"; model?: string; gap?: GapProof; lines: string[] };
export type CheckedSummary = Omit<ProofSummary, "judge">;

export const summaryGaps = (summary: ProofSummary): { kind: string; gap: GapProof }[] => [
  ...summary.kinds.flatMap((kind) => kind.state === "gap" ? [{ kind: kind.kind as string, gap: kind.gap }] : []),
  ...summary.review.panelGap ? [{ kind: "panel", gap: summary.review.panelGap }] : [],
  ...summary.ci.gap ? [{ kind: "ci", gap: summary.ci.gap }] : [],
  ...summary.judge.gap ? [{ kind: "judge", gap: summary.judge.gap }] : [],
];

export const summaryLines = (summary: CheckedSummary) => [
  ...summary.owed.line ? [summary.owed.line] : [], ...summary.kinds.map((kind) => kind.line), summary.review.line, ...summary.review.dropped ?? [], ...summary.review.unanswered,
  summary.head.line, summary.ci.line, ...summary.lapsedLine ? [summary.lapsedLine] : [], ...summary.held ? [summary.held] : [], ...summary.decisions ? [summary.decisions] : [], ...summary.botFindings ? [summary.botFindings] : [],
];

const owedPart = (owed: Owed | undefined): CheckedSummary["owed"] =>
  !owed ? { state: "unrecorded", kinds: [], line: "owed proofs: not recorded; run hedge proof require --kinds <kind,kind> or hedge proof require --none --reason <why>" }
  : !owed.kinds.length ? { state: "none", kinds: [], ...owed.none ? { reason: owed.none.reason } : {}, line: `owed proofs: none (${owed.none?.reason ?? "no reason recorded"})` }
  : { state: "owed", kinds: owed.kinds };

const lapsedLine = (ids: string[]) => ids.length ? `lapsed: ${ids.map((id) => `🤖 decision ${id}`).join(", ")} no longer count${ids.length === 1 ? "s" : ""}; ask the user, or decide again once the reason is gone` : undefined;

export async function proofGate(home: string, identity: ProofIdentity, { ci, pushedHead, pushedAgain = pushedHead, openBotFindings, ledger, landed = false, readOnly = false, cleanBaseMerge = () => undefined, quietCommit = () => undefined, sameTree, now = new Date() }: GateOptions) {
  const before = pushedHead();
  const grade = gradeOf("error" in before ? undefined : before.body);
  const tier = grade.tier;
  const decisions = await readDecisions(ledger);
  const weigh: Weigh = { home, identity, now, decisions, tier, readOnly, ...("error" in before ? { unread: before.error } : {}) };
  const owed = await readOwed(home, identity);
  const merges: CleanBaseMerge = "error" in before ? () => undefined : cleanBaseMerge;
  const kinds = await Promise.all((owed?.kinds ?? []).map((kind) => kindStatus(weigh, kind, landed, merges, quietCommit, sameTree)));
  const review = await reviewStatus(weigh, merges, quietCommit, sameTree);
  const responses = await responseStatuses(home, identity, landed || !("body" in before) ? undefined : before.body ?? "");
  const dropped = (await droppedFinalReads(home, identity)).map(({ line, cause }) => `review: ${line}${cause ? "; hedge proof show prints its cause" : ""}`);
  const ciResult = ci();
  const after = "error" in before ? before : pushedAgain();
  const head = headStatus(identity, before, after);
  const policy = head.problem ? undefined : policyStatus(before, after, "while the gate read CI");
  const checks = await ciStatus(weigh, ciResult);
  const knownHold = landed ? undefined : heldStatus(before);
  const decisionsHold = decisionsStatus(identity, before) ?? decisionsStatus(identity, after);
  const botFindings = await botFindingStatus(identity, openBotFindings);
  const unread = "error" in before ? [head] : [];
  const held = [...unread, { problem: owed ? undefined : "missing", line: owedPart(owed).line }, ...kinds.map((kind) => ({ problem: kind.problem, line: kind.proof.line })), review, ...responses, ...unread.length ? [] : [head], ...policy ? [policy] : [], checks, ...knownHold ? [knownHold] : [], ...decisionsHold ? [decisionsHold] : [], ...botFindings ? [botFindings] : []];
  const weighed = [...kinds, review, checks];
  const lapsed = [...new Set(weighed.flatMap((status) => status.problem && status.lapsed ? [status.lapsed] : []))];
  const conditions = weighed.flatMap((status) => status.condition ? [status.condition] : []);
  const holding = (["missing", "gap", "pending"] as const).find((problem) => held.some((status) => status.problem === problem));
  const onlyUnread = Boolean(review.unread) && held.every((status) => !status.problem || status === review || (status === checks && status.problem === "pending"));
  const code = holding ? gateCodes[holding] : 0;
  const failure = holding === "pending" ? `CI is still running: ${ciResult.detail}` : held.find((status) => status.problem === holding)?.line?.split("\n")[0];
  const voided = (Array.isArray(decisions) ? decisions : []).filter((decision) => decision.voided && covers(decision, identity)).map((decision) => decision.id);
  const receipt = await receiptOf(home, identity);
  const proofSummary: CheckedSummary = {
    repository: identity.repository, pr: identity.pr, commit: identity.commit, tier, code, owed: owedPart(owed), kinds: kinds.map((kind) => kind.proof),
    review: { state: review.problem ?? "covered", ...review.covered ? { covered: review.covered } : {}, ...review.panelGap ? { panelGap: review.panelGap } : {}, unanswered: responses.map((response) => response.line), line: review.line, ...dropped.length ? { dropped } : {} },
    head: { state: head.problem ? "missing" : "pushed", line: head.line },
    ci: { state: ciResult.state, detail: ciResult.detail, ...ciResult.checks ? { checks: ciResult.checks } : {}, ...checks.gap ? { gap: checks.gap } : {}, line: checks.line },
    lapsed, ...lapsed.length ? { lapsedLine: lapsedLine(lapsed) } : {}, voided, ...receipt ? { receipt } : {}, ...knownHold ? { held: knownHold.line } : {}, ...decisionsHold ? { decisions: decisionsHold.line } : {}, ...botFindings ? { botFindings: botFindings.line } : {},
  };
  const summary = `kinds: ${owed?.kinds.length ? owed.kinds.join(", ") : "none"}; review: ${review.covered}; CI: ${checks.covered}`;
  const evidence = kinds.map(({ proof, evidence }) => ({ kind: proof.kind, line: proof.line, directory: evidence, ...proof.state === "carried" ? { carriedFrom: proof.from } : {} }));
  return { code, failure, lines: summaryLines(proofSummary), summary, owed, evidence, ci: ciResult, decisions, tier, grade, conditions, voided, proofSummary, onlyUnread };
}

const receiptPath = (home: string, ref: PrRef) => join(prDirectory(home, ref), "receipt.json");
export const receiptOf = async (home: string, ref: PrRef) => (await readJson<{ url?: string } | undefined>(receiptPath(home, ref), undefined))?.url;
export const recordReceipt = (home: string, ref: PrRef, url: string) => writeJson(receiptPath(home, ref), { url });

export async function reviewRecords(home: string, identity: ProofIdentity) {
  const reviews = join(pullRequestDirectory(home, identity), "reviews");
  return Promise.all((await finishedReviews(home, identity)).map(async ({ name, commit, reviewer }) => {
    const reservation = await readJson<Reservation | undefined>(join(reviews, name, "round.json"), undefined);
    return {
      label: reviewLabel(name), directory: join(reviews, name), commit, reviewer, capturedBy: reservation?.capturedBy ?? "author",
      findings: await readFile(join(reviews, name, "findings.md"), "utf8"),
      responses: await readFile(join(reviews, name, "responses.md"), "utf8").catch(() => undefined),
    };
  }));
}

export const panelCommit = async (home: string, identity: ProofIdentity) => (await finishedReviews(home, identity)).find(isFullPanel)?.commit;

export const judgeDirectory = (home: string, identity: ProofIdentity) => join(pullRequestDirectory(home, identity), "judge");

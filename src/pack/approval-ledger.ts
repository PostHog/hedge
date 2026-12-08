import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { spawnRunner, type CommandRunner } from "../adapters/run.ts";
import { checkParents } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { onHub } from "../hub/ssh.ts";
import { waitLock } from "../lock.ts";
import { isFullCommitSha } from "./source-policy.ts";

export const approvalLedgerPath = ".local/state/hedge/approved-sources.jsonl";
export const approvalLockPath = ".local/state/hedge/approved-sources.lock";
export const hubLedgerArgs = { read: ["source", "--ledger-read"], append: ["source", "--ledger-append"] } as const;

export const capabilities = ["content-only", "executable"] as const;
export const verdicts = ["safe", "caution", "block"] as const;
export const approvers = ["t3-card", "tty-allow-blocked"] as const;

export type Capability = (typeof capabilities)[number];
export type Verdict = (typeof verdicts)[number];
export type Approver = (typeof approvers)[number];

export type ApprovalRow = {
  type: "approve";
  repoKey: string;
  commitSha: string;
  auditDigest: string;
  capability: Capability;
  verdict: Verdict;
  epoch: number;
  approvedAt: string;
  approvedBy: Approver;
  threadId?: string;
  messageId?: string;
  treeDigest?: string;
};
export type RevokeRow = { type: "revoke"; repoKey: string; epoch: number; revokedAt: string; reason?: string };
export type LedgerRow = ApprovalRow | RevokeRow;
export type ApprovalInput = Omit<ApprovalRow, "type" | "epoch" | "approvedAt" | "approvedBy" | "verdict" | "threadId" | "messageId"> & { verdict: Exclude<Verdict, "block">; approvedBy: "t3-card"; threadId: string; messageId: string };

export type SourceApprovals = { epoch: number; approvals: Map<string, ApprovalRow> };
export type FoldedApprovals = Map<string, SourceApprovals>;

export type LedgerRunner = CommandRunner;
export type HubLedgerOptions = { host: string; run?: LedgerRunner; timeoutMs?: number };
export type LedgerOptions = { hub?: HubLedgerOptions; now?: () => Date; sleep?: (ms: number) => Promise<void>; lockWaitMs?: number };
export type RevokeOptions = LedgerOptions & { reason?: string };
export type LedgerReply = { code: number; stdout: string; stderr: string };

export class StaleEpochError extends Error {
  constructor(readonly repoKey: string, readonly expected: number, readonly current: number) {
    super(`The source ${repoKey} was removed after it was inspected: its revoke epoch is ${current}, and the inspection saw ${expected}. Inspect it again.`);
  }
}

export class HubUnreachableError extends Error {}

export class HubLedgerError extends Error {}

export class CorruptLedgerError extends Error {
  constructor(readonly where: string) {
    super(`${where} of ~/${approvalLedgerPath} is not a valid approvals ledger row. Hedge reads and writes no approval until the person repairs it.`);
  }
}

export class LedgerBusyError extends Error {
  constructor() {
    super(`Another Hedge run holds ~/${approvalLockPath}. Run this again once it ends.`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
const isOptionalFilled = (value: unknown) => value === undefined || isFilled(value);
const isEpoch = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isTime = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value));
const isCommit = (value: unknown): value is string => typeof value === "string" && isFullCommitSha(value) && value === value.toLowerCase();
const isOneOf = <T extends string>(choices: readonly T[], value: unknown): value is T => choices.includes(value as T);

function approverFits(value: Record<string, unknown>) {
  if (value.approvedBy === "tty-allow-blocked") return value.verdict === "block";
  return value.verdict !== "block" && isFilled(value.threadId) && isFilled(value.messageId);
}

export function isApprovalRow(value: unknown): value is ApprovalRow {
  return isRecord(value) && value.type === "approve" && isFilled(value.repoKey) && isCommit(value.commitSha) && isFilled(value.auditDigest)
    && isOneOf(capabilities, value.capability) && isOneOf(verdicts, value.verdict) && isEpoch(value.epoch) && isTime(value.approvedAt)
    && isOneOf(approvers, value.approvedBy) && isOptionalFilled(value.threadId) && isOptionalFilled(value.messageId) && isOptionalFilled(value.treeDigest) && approverFits(value);
}

export function isRevokeRow(value: unknown): value is RevokeRow {
  return isRecord(value) && value.type === "revoke" && isFilled(value.repoKey) && isEpoch(value.epoch) && isTime(value.revokedAt) && isOptionalFilled(value.reason);
}

function parseRow(line: string, number: number): LedgerRow {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new CorruptLedgerError(`line ${number}`);
  }
  if (isApprovalRow(value) || isRevokeRow(value)) return value;
  throw new CorruptLedgerError(`line ${number}`);
}

const parsedLines = (text: string) => text.split("\n").flatMap((line, index) => (line.trim() === "" ? [] : [{ row: parseRow(line, index + 1), line: index + 1 }]));

export function parseApprovalLedger(text: string): LedgerRow[] {
  return parsedLines(text).map(({ row }) => row);
}

export function foldApprovalLedger(rows: LedgerRow[], where = (index: number) => `row ${index + 1}`): FoldedApprovals {
  const folded: FoldedApprovals = new Map();
  rows.forEach((row, index) => {
    const source = folded.get(row.repoKey) ?? { epoch: 0, approvals: new Map<string, ApprovalRow>() };
    folded.set(row.repoKey, source);
    const expected = row.type === "revoke" ? source.epoch + 1 : source.epoch;
    if (row.epoch !== expected) throw new CorruptLedgerError(where(index));
    if (row.type === "revoke") {
      source.epoch = row.epoch;
      source.approvals.clear();
    } else if (row.verdict === "block") source.approvals.delete(row.commitSha);
    else source.approvals.set(row.commitSha, row);
  });
  return folded;
}

const epochOf = (folded: FoldedApprovals, repoKey: string) => folded.get(repoKey)?.epoch ?? 0;
function foldText(text: string): FoldedApprovals {
  const lines = parsedLines(text);
  return foldApprovalLedger(lines.map(({ row }) => row), (index) => `line ${lines[index]!.line}`);
}

async function readLedgerFile(home: string, path = approvalLedgerPath): Promise<string | undefined> {
  await checkParents(home, path);
  let file;
  try {
    file = await open(join(home, path), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function makeStateFolder(home: string) {
  await checkParents(home, approvalLedgerPath);
  await mkdir(join(home, ".local/state/hedge"), { recursive: true, mode: 0o700 });
  await checkParents(home, approvalLedgerPath);
}

async function appendLedgerFile(home: string, existing: string, row: LedgerRow): Promise<string> {
  const torn = existing !== "" && !existing.endsWith("\n");
  const added = `${torn ? "\n" : ""}${JSON.stringify(row)}\n`;
  const file = await open(join(home, approvalLedgerPath), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.appendFile(added);
    await file.sync();
    return existing + added;
  } catch (error) {
    await file.truncate(Buffer.byteLength(existing));
    throw error;
  } finally {
    await file.close();
  }
}

async function underLedgerLock<T>(home: string, options: LedgerOptions, work: (text: string) => Promise<T>): Promise<T> {
  await makeStateFolder(home);
  const held = await waitLock(join(home, approvalLockPath), options.sleep ?? Bun.sleep, options.lockWaitMs ?? 10_000, constants.O_NOFOLLOW);
  if (!held) throw new LedgerBusyError();
  try {
    return await work((await readLedgerFile(home)) ?? "");
  } finally {
    held.release();
  }
}

const lockedRead = (home: string, options: LedgerOptions) => underLedgerLock(home, options, async (text) => text);

type ApproveRequest = { type: "approve"; input: ApprovalInput; expectedEpoch: number };
type RevokeRequest = { type: "revoke"; repoKey: string; reason?: string };
type AppendRequest = ApproveRequest | RevokeRequest;

const filesApproval = "approve-files";
const isDigest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isApproveRequest = (request: Record<string, unknown>) =>
  isRecord(request.input) && isEpoch(request.expectedEpoch) && (request.type === "approve" ? request.input.treeDigest === undefined : request.type === filesApproval && isDigest(request.input.treeDigest));
const onTheWire = (request: AppendRequest) => (request.type === "approve" && request.input.treeDigest !== undefined ? { ...request, type: filesApproval } : request);

function approvalRow(input: ApprovalInput, epoch: number, approvedAt: string): ApprovalRow {
  const { repoKey, commitSha, auditDigest, capability, verdict, approvedBy, threadId, messageId, treeDigest } = input;
  const row: ApprovalRow = {
    type: "approve", repoKey, commitSha: String(commitSha).toLowerCase(), auditDigest, capability, verdict, epoch, approvedAt, approvedBy,
    threadId, messageId, ...(treeDigest === undefined ? {} : { treeDigest }),
  };
  if (!isApprovalRow(row) || row.verdict === "block") throw new Error(`This is not a valid approval for ${String(repoKey)}: check its commit, verdict, capability, digest, approver, and card.`);
  return row;
}

function revokeRow(repoKey: string, reason: string | undefined, epoch: number, revokedAt: string): RevokeRow {
  const row = { type: "revoke" as const, repoKey, epoch, revokedAt, ...(reason === undefined ? {} : { reason }) };
  if (!isRevokeRow(row)) throw new Error("A revoke names its source on one line, and its reason too.");
  return row;
}

const checkedBeforeTime = new Date(0).toISOString();

function checkRequest(request: AppendRequest) {
  if (request.type === "approve") approvalRow(request.input, request.expectedEpoch, checkedBeforeTime);
  else revokeRow(request.repoKey, request.reason, 1, checkedBeforeTime);
}

type AppendAnswer = { outcome: "appended"; row: LedgerRow; ledger: string } | { outcome: "stale"; current: number; ledger: string };

async function commit(home: string, request: AppendRequest, options: LedgerOptions): Promise<AppendAnswer> {
  const now = options.now ?? (() => new Date());
  return underLedgerLock(home, options, async (text) => {
    const current = epochOf(foldText(text), request.type === "approve" ? request.input.repoKey : request.repoKey);
    if (request.type === "approve" && current !== request.expectedEpoch) return { outcome: "stale", current, ledger: text };
    const at = now().toISOString();
    const row = request.type === "approve" ? approvalRow(request.input, current, at) : revokeRow(request.repoKey, request.reason, current + 1, at);
    return { outcome: "appended", row, ledger: await appendLedgerFile(home, text, row) };
  });
}

function staleError(request: AppendRequest, current: number) {
  const { input, expectedEpoch } = request as ApproveRequest;
  return new StaleEpochError(input.repoKey, expectedEpoch, current);
}

async function appendHere(home: string, request: AppendRequest, options: LedgerOptions): Promise<LedgerRow> {
  const answer = await commit(home, request, options);
  if (answer.outcome === "stale") throw staleError(request, answer.current);
  return answer.row;
}

const sshCouldNotConnect = 255;

const defaultHubTimeoutMs = 30_000;
const mirrorLockBufferMs = 5_000;

async function callHub({ host, run = spawnRunner, timeoutMs = defaultHubTimeoutMs }: HubLedgerOptions, call: keyof typeof hubLedgerArgs, input = ""): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const reply = await run(onHub(host, [...hubLedgerArgs[call]]), { input, signal });
  const said = (reply.stderr ?? "").trim().split("\n").at(-1);
  const detail = `exit ${reply.code}${said ? `: ${said}` : ""}`;
  const notStarted = reply.code === 127 && /^\S*ssh could not start:/.test(reply.stderr ?? "");
  if (signal.aborted || notStarted || reply.code === sshCouldNotConnect) throw new HubUnreachableError(`The hub ${host} could not be reached for the approvals ledger ${call} (${detail}).`);
  if (reply.code !== 0) throw new HubLedgerError(`The hub ${host} refused the approvals ledger ${call} (${detail}).`);
  return reply.stdout;
}

const endsWithRow = (ledger: string, row: LedgerRow) => Bun.deepEquals(parseApprovalLedger(ledger).at(-1), row);

function answersRequest(request: AppendRequest, row: unknown, ledger: string): boolean {
  if (request.type === "revoke") {
    return isRevokeRow(row) && row.repoKey === request.repoKey && row.reason === request.reason
      && endsWithRow(ledger, row) && epochOf(foldText(ledger), row.repoKey) === row.epoch;
  }
  if (!isApprovalRow(row)) return false;
  const asked = approvalRow(request.input, request.expectedEpoch, row.approvedAt);
  return Bun.deepEquals(row, asked) && endsWithRow(ledger, row)
    && Bun.deepEquals(foldText(ledger).get(row.repoKey)?.approvals.get(row.commitSha), row);
}

function answersStale(request: AppendRequest, current: unknown, ledger: string): boolean {
  return request.type === "approve" && isEpoch(current) && current !== request.expectedEpoch && epochOf(foldText(ledger), request.input.repoKey) === current;
}

function hubFold(host: string, ledger: string): FoldedApprovals {
  try {
    return foldText(ledger);
  } catch (error) {
    if (!(error instanceof CorruptLedgerError)) throw error;
    throw new HubLedgerError(`The hub ${host} holds an approvals ledger Hedge cannot read: ${error.message}`, { cause: error });
  }
}

function readAnswer(host: string, request: AppendRequest, stdout: string): AppendAnswer {
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    answer = undefined;
  }
  if (isRecord(answer) && typeof answer.ledger === "string") {
    hubFold(host, answer.ledger);
    if (answer.outcome === "appended" && answersRequest(request, answer.row, answer.ledger)) return answer as AppendAnswer;
    if (answer.outcome === "stale" && answersStale(request, answer.current, answer.ledger)) return answer as AppendAnswer;
  }
  throw new HubLedgerError(`The hub ${host} answered the approvals ledger append with text Hedge cannot read. Update Hedge on the hub, then try again.`);
}

async function appendOnHub(home: string, hub: HubLedgerOptions, request: AppendRequest, options: LedgerOptions): Promise<LedgerRow> {
  let answer: AppendAnswer | undefined;
  const newest = await underMirrorLock(home, hub.host, options, async (mirrored) => {
    answer = readAnswer(hub.host, request, await callHub(hub, "append", JSON.stringify(onTheWire(request))));
    return newerOf(hub.host, mirrored, answer.ledger);
  });
  if (!answer || newest === undefined) throw new HubLedgerError(`The hub ${hub.host} gave no answer to the approvals ledger append.`);
  if (answer.outcome === "stale") throw staleError(request, answer.current);
  if (request.type === "approve" && newest !== answer.ledger) {
    const kept = foldText(newest).get(request.input.repoKey);
    if (!Bun.deepEquals(kept?.approvals.get(answer.row.type === "approve" ? answer.row.commitSha : ""), answer.row)) throw staleError(request, kept?.epoch ?? 0);
  }
  return answer.row;
}

async function append(home: string, request: AppendRequest, options: LedgerOptions): Promise<LedgerRow> {
  checkRequest(request);
  return options.hub ? appendOnHub(home, options.hub, request, options) : appendHere(home, request, options);
}

async function readAuthoritative(home: string, options: LedgerOptions): Promise<FoldedApprovals> {
  return options.hub ? hubFold(options.hub.host, await callHub(options.hub, "read")) : foldText(await lockedRead(home, options));
}

export async function currentRevokeEpoch(home: string, repoKey: string, options: LedgerOptions = {}): Promise<number> {
  return epochOf(await readAuthoritative(home, options), repoKey);
}

export async function lookupApproval(home: string, repoKey: string, commitSha: string, options: LedgerOptions = {}): Promise<ApprovalRow | undefined> {
  return (await readAuthoritative(home, options)).get(repoKey)?.approvals.get(commitSha.toLowerCase());
}

export const hubMirrorPath = (host: string) => `.local/state/hedge/approved-sources.${createHash("sha256").update(host.trim().toLowerCase()).digest("hex")}.jsonl`;

export type KnownApproval = { row?: ApprovalRow; mirror: boolean };
export type KnownLedger = { folded?: FoldedApprovals; mirror: boolean };

export const approvalIn = (known: KnownLedger, repoKey: string, commitSha: string): KnownApproval => ({ row: known.folded?.get(repoKey)?.approvals.get(commitSha.toLowerCase()), mirror: known.mirror });

export async function knownApproval(home: string, repoKey: string, commitSha: string, options: LedgerOptions & { offline?: boolean } = {}): Promise<KnownApproval> {
  return approvalIn(await knownLedger(home, options), repoKey, commitSha);
}

export async function knownLedger(home: string, options: LedgerOptions & { offline?: boolean } = {}): Promise<KnownLedger> {
  const { hub } = options;
  if (!hub) return { folded: foldText(await lockedRead(home, options)), mirror: false };
  if (!options.offline) {
    const newest = await underMirrorLock(home, hub.host, options, async (mirrored) => {
      try {
        const ledger = await callHub(hub, "read");
        hubFold(hub.host, ledger);
        return newerOf(hub.host, mirrored, ledger);
      } catch (error) {
        if (!(error instanceof HubUnreachableError)) throw error;
        return undefined;
      }
    });
    if (newest !== undefined) return { folded: foldText(newest), mirror: false };
  }
  const mirrored = await readLedgerFile(home, hubMirrorPath(hub.host));
  return { ...(mirrored === undefined ? {} : { folded: foldText(mirrored) }), mirror: true };
}

function newerOf(host: string, mirrored: string | undefined, ledger: string): string {
  if (mirrored === undefined || ledger.startsWith(mirrored)) return ledger;
  if (mirrored.startsWith(ledger)) return mirrored;
  throw new HubLedgerError(`The hub ${host} answered with an approvals ledger that does not continue the copy this machine keeps at ${hubMirrorPath(host)}, so Hedge trusts neither and keeps that copy as it is. Check the ledger on the hub against the copy.`);
}

async function underMirrorLock(home: string, host: string, options: LedgerOptions, read: (mirrored: string | undefined) => Promise<string | undefined>): Promise<string | undefined> {
  await makeStateFolder(home);
  await checkParents(home, hubMirrorPath(host));
  const waitMs = options.lockWaitMs ?? (options.hub?.timeoutMs ?? defaultHubTimeoutMs) + mirrorLockBufferMs;
  const held = await waitLock(join(home, `${hubMirrorPath(host)}.lock`), options.sleep ?? Bun.sleep, waitMs, constants.O_NOFOLLOW);
  if (!held) throw new HubLedgerError(`Another Hedge run held this machine's copy of the hub's approvals at ${hubMirrorPath(host)} too long, so Hedge asked the hub ${host} nothing and trusts no approval. Run hedge apply again.`);
  try {
    const mirrored = await readLedgerFile(home, hubMirrorPath(host));
    const newest = await read(mirrored);
    if (newest !== undefined && newest !== mirrored) await writePrivateFile(join(home, hubMirrorPath(host)), newest);
    return newest;
  } finally {
    held.release();
  }
}

export async function listApprovals(home: string, options: LedgerOptions = {}): Promise<ApprovalRow[]> {
  return [...(await readAuthoritative(home, options)).values()].flatMap((source) => [...source.approvals.values()]);
}

export async function appendApproval(home: string, input: ApprovalInput, expectedEpoch: number, options: LedgerOptions = {}): Promise<ApprovalRow> {
  return (await append(home, { type: "approve", input, expectedEpoch }, options)) as ApprovalRow;
}

export async function appendRevoke(home: string, repoKey: string, options: RevokeOptions = {}): Promise<RevokeRow> {
  const { reason } = options;
  return (await append(home, { type: "revoke", repoKey, ...(reason === undefined ? {} : { reason }) }, options)) as RevokeRow;
}

function readRequest(stdin: string): AppendRequest {
  const request: unknown = JSON.parse(stdin);
  if (isRecord(request) && isApproveRequest(request)) return { ...request, type: "approve" } as ApproveRequest;
  if (isRecord(request) && request.type === "revoke" && typeof request.repoKey === "string") return request as RevokeRequest;
  throw new Error("The approvals ledger append is not an approve or revoke request.");
}

async function answerAppend(home: string, request: AppendRequest, options: LedgerOptions): Promise<AppendAnswer> {
  checkRequest(request);
  return commit(home, request, { ...options, hub: undefined });
}

export async function answerHubLedgerCall(home: string, call: keyof typeof hubLedgerArgs, stdin: string, options: LedgerOptions = {}): Promise<LedgerReply> {
  try {
    if (call === "read") {
      const text = await lockedRead(home, options);
      foldText(text);
      return { code: 0, stdout: text, stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify(await answerAppend(home, readRequest(stdin), options)), stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n` };
  }
}

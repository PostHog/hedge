import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkParents } from "../files/install.ts";
import { onHub } from "../hub/ssh.ts";
import { waitLock } from "../lock.ts";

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
};
export type RevokeRow = { type: "revoke"; repoKey: string; epoch: number; revokedAt: string; reason?: string };
export type LedgerRow = ApprovalRow | RevokeRow;
export type ApprovalInput = Omit<ApprovalRow, "type" | "epoch" | "approvedAt">;

export type SourceApprovals = { epoch: number; approvals: Map<string, ApprovalRow> };
export type FoldedApprovals = Map<string, SourceApprovals>;

export type LedgerReply = { code: number; stdout: string; stderr: string };
export type LedgerRunner = (argv: string[], stdin: string) => Promise<LedgerReply>;
export type HubLedgerOptions = { host: string; run?: LedgerRunner };
export type LedgerOptions = { hub?: HubLedgerOptions; now?: () => Date; sleep?: (ms: number) => Promise<void>; lockWaitMs?: number };
export type RevokeOptions = LedgerOptions & { reason?: string };

export class StaleEpochError extends Error {
  constructor(readonly repoKey: string, readonly expected: number, readonly current: number) {
    super(`The source ${repoKey} was removed after it was inspected: its revoke epoch is ${current}, and the inspection saw ${expected}. Inspect it again.`);
  }
}

export class HubUnreachableError extends Error {}

export class CorruptLedgerError extends Error {
  constructor(readonly line: number) {
    super(`line ${line} of ~/${approvalLedgerPath} is not an approvals ledger row. Hedge reads and writes no approval until the person repairs that line.`);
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
const isCommit = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const isOneOf = <T extends string>(choices: readonly T[], value: unknown): value is T => choices.includes(value as T);

export function isApprovalRow(value: unknown): value is ApprovalRow {
  return isRecord(value) && value.type === "approve" && isFilled(value.repoKey) && isCommit(value.commitSha) && isFilled(value.auditDigest)
    && isOneOf(capabilities, value.capability) && isOneOf(verdicts, value.verdict) && isEpoch(value.epoch) && isTime(value.approvedAt)
    && isOneOf(approvers, value.approvedBy) && isOptionalFilled(value.threadId) && isOptionalFilled(value.messageId);
}

export function isRevokeRow(value: unknown): value is RevokeRow {
  return isRecord(value) && value.type === "revoke" && isFilled(value.repoKey) && isEpoch(value.epoch) && isTime(value.revokedAt) && isOptionalFilled(value.reason);
}

function parseRow(line: string, number: number): LedgerRow {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new CorruptLedgerError(number);
  }
  if (isApprovalRow(value) || isRevokeRow(value)) return value;
  throw new CorruptLedgerError(number);
}

export function parseApprovalLedger(text: string): LedgerRow[] {
  return text.split("\n").flatMap((line, index) => (line.trim() === "" ? [] : [parseRow(line, index + 1)]));
}

export function foldApprovalLedger(rows: LedgerRow[]): FoldedApprovals {
  const folded: FoldedApprovals = new Map();
  for (const row of rows) {
    const source = folded.get(row.repoKey) ?? { epoch: 0, approvals: new Map<string, ApprovalRow>() };
    folded.set(row.repoKey, source);
    if (row.type === "revoke" && row.epoch > source.epoch) {
      source.epoch = row.epoch;
      source.approvals.clear();
    }
    if (row.type === "approve" && row.epoch === source.epoch) source.approvals.set(row.commitSha, row);
  }
  return folded;
}

const epochOf = (folded: FoldedApprovals, repoKey: string) => folded.get(repoKey)?.epoch ?? 0;
const ledgerText = (rows: LedgerRow[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

async function readLedgerFile(home: string): Promise<string> {
  await checkParents(home, approvalLedgerPath);
  let file;
  try {
    file = await open(join(home, approvalLedgerPath), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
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

async function appendLedgerFile(home: string, existing: string, row: LedgerRow) {
  const torn = existing !== "" && !existing.endsWith("\n");
  const file = await open(join(home, approvalLedgerPath), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.appendFile(`${torn ? "\n" : ""}${JSON.stringify(row)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function mirrorLedger(home: string, text: string) {
  parseApprovalLedger(text);
  await makeStateFolder(home);
  const target = join(home, approvalLedgerPath);
  const staged = `${target}.${randomUUID()}.tmp`;
  const file = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(staged, target);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

async function withLedgerLock<T>(home: string, options: LedgerOptions, work: (rows: LedgerRow[], text: string) => Promise<T>): Promise<T> {
  await makeStateFolder(home);
  const held = await waitLock(join(home, approvalLockPath), options.sleep ?? Bun.sleep, options.lockWaitMs ?? 10_000);
  if (!held) throw new LedgerBusyError();
  try {
    const text = await readLedgerFile(home);
    return await work(parseApprovalLedger(text), text);
  } finally {
    held.release();
  }
}

const runCommand: LedgerRunner = async (argv, stdin) => {
  try {
    const child = Bun.spawn(argv, { stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code: code ?? 255, stdout, stderr };
  } catch (error) {
    return { code: 255, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
};

async function callHub({ host, run = runCommand }: HubLedgerOptions, call: keyof typeof hubLedgerArgs, stdin = ""): Promise<string> {
  const reply = await run(onHub(host, [...hubLedgerArgs[call]]), stdin);
  if (reply.code === 0) return reply.stdout;
  const said = reply.stderr.trim().split("\n").at(-1);
  throw new HubUnreachableError(`The hub ${host} did not answer the approvals ledger ${call} (exit ${reply.code}${said ? `: ${said}` : ""}).`);
}

async function readAuthoritative(home: string, options: LedgerOptions): Promise<FoldedApprovals> {
  if (!options.hub) return foldApprovalLedger(parseApprovalLedger(await readLedgerFile(home)));
  const text = await callHub(options.hub, "read");
  const rows = parseApprovalLedger(text);
  await mirrorLedger(home, text);
  return foldApprovalLedger(rows);
}

export async function currentRevokeEpoch(home: string, repoKey: string, options: LedgerOptions = {}): Promise<number> {
  return epochOf(await readAuthoritative(home, options), repoKey);
}

export async function lookupApproval(home: string, repoKey: string, commitSha: string, options: LedgerOptions = {}): Promise<ApprovalRow | undefined> {
  return (await readAuthoritative(home, options)).get(repoKey)?.approvals.get(commitSha.toLowerCase());
}

export async function listApprovals(home: string, options: LedgerOptions = {}): Promise<ApprovalRow[]> {
  return [...(await readAuthoritative(home, options)).values()].flatMap((source) => [...source.approvals.values()]);
}

export async function readLocalApprovalCache(home: string): Promise<FoldedApprovals> {
  return foldApprovalLedger(parseApprovalLedger(await readLedgerFile(home)));
}

type AppendRequest = { type: "approve"; input: ApprovalInput; expectedEpoch: number } | { type: "revoke"; repoKey: string; reason?: string };
type AppendAnswer = { outcome: "appended"; row: LedgerRow; ledger: string } | { outcome: "stale"; repoKey: string; expected: number; current: number };

function readAnswer(host: string, stdout: string): AppendAnswer {
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    answer = undefined;
  }
  if (isRecord(answer) && answer.outcome === "appended" && (isApprovalRow(answer.row) || isRevokeRow(answer.row)) && typeof answer.ledger === "string") return answer as AppendAnswer;
  if (isRecord(answer) && answer.outcome === "stale" && isFilled(answer.repoKey) && isEpoch(answer.expected) && isEpoch(answer.current)) return answer as AppendAnswer;
  throw new HubUnreachableError(`The hub ${host} answered the approvals ledger append with text Hedge cannot read. Update Hedge on the hub, then try again.`);
}

async function appendOnHub(home: string, hub: HubLedgerOptions, request: AppendRequest): Promise<LedgerRow> {
  const answer = readAnswer(hub.host, await callHub(hub, "append", JSON.stringify(request)));
  if (answer.outcome === "stale") throw new StaleEpochError(answer.repoKey, answer.expected, answer.current);
  await mirrorLedger(home, answer.ledger);
  return answer.row;
}

function approvalRow(input: ApprovalInput, epoch: number, approvedAt: string): ApprovalRow {
  const { repoKey, commitSha, auditDigest, capability, verdict, approvedBy, threadId, messageId } = input;
  const row = {
    type: "approve" as const, repoKey, commitSha: String(commitSha).toLowerCase(), auditDigest, capability, verdict, epoch, approvedAt, approvedBy,
    ...(threadId === undefined ? {} : { threadId }), ...(messageId === undefined ? {} : { messageId }),
  };
  if (!isApprovalRow(row)) throw new Error(`This is not a valid approval for ${String(repoKey)}: check its commit, verdict, capability, digest, and approver.`);
  return row;
}

const checkedBeforeTime = new Date(0).toISOString();

export async function appendApproval(home: string, input: ApprovalInput, expectedEpoch: number, options: LedgerOptions = {}): Promise<ApprovalRow> {
  approvalRow(input, expectedEpoch, checkedBeforeTime);
  if (options.hub) return (await appendOnHub(home, options.hub, { type: "approve", input, expectedEpoch })) as ApprovalRow;
  const now = options.now ?? (() => new Date());
  return withLedgerLock(home, options, async (rows, text) => {
    const current = epochOf(foldApprovalLedger(rows), input.repoKey);
    if (current !== expectedEpoch) throw new StaleEpochError(input.repoKey, expectedEpoch, current);
    const row = approvalRow(input, current, now().toISOString());
    await appendLedgerFile(home, text, row);
    return row;
  });
}

export async function appendRevoke(home: string, repoKey: string, options: RevokeOptions = {}): Promise<RevokeRow> {
  const { reason } = options;
  if (!isFilled(repoKey) || !isOptionalFilled(reason)) throw new Error("A revoke names its source on one line, and its reason too.");
  if (options.hub) return (await appendOnHub(home, options.hub, { type: "revoke", repoKey, ...(reason === undefined ? {} : { reason }) })) as RevokeRow;
  const now = options.now ?? (() => new Date());
  return withLedgerLock(home, options, async (rows, text) => {
    const row: RevokeRow = { type: "revoke", repoKey, epoch: epochOf(foldApprovalLedger(rows), repoKey) + 1, revokedAt: now().toISOString(), ...(reason === undefined ? {} : { reason }) };
    await appendLedgerFile(home, text, row);
    return row;
  });
}

function readRequest(stdin: string): AppendRequest {
  const request: unknown = JSON.parse(stdin);
  if (isRecord(request) && request.type === "approve" && isRecord(request.input) && isEpoch(request.expectedEpoch)) return request as AppendRequest;
  if (isRecord(request) && request.type === "revoke" && isFilled(request.repoKey) && isOptionalFilled(request.reason)) return request as AppendRequest;
  throw new Error("The approvals ledger append is not an approve or revoke request.");
}

async function appendRequested(home: string, request: AppendRequest, options: LedgerOptions): Promise<AppendAnswer> {
  const local = { ...options, hub: undefined };
  try {
    const row = request.type === "approve"
      ? await appendApproval(home, request.input, request.expectedEpoch, local)
      : await appendRevoke(home, request.repoKey, { ...local, ...(request.reason === undefined ? {} : { reason: request.reason }) });
    return { outcome: "appended", row, ledger: await readLedgerFile(home) };
  } catch (error) {
    if (error instanceof StaleEpochError) return { outcome: "stale", repoKey: error.repoKey, expected: error.expected, current: error.current };
    throw error;
  }
}

export async function answerHubLedgerCall(home: string, call: keyof typeof hubLedgerArgs, stdin: string, options: LedgerOptions = {}): Promise<LedgerReply> {
  try {
    if (call === "read") {
      const text = await readLedgerFile(home);
      parseApprovalLedger(text);
      return { code: 0, stdout: text, stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify(await appendRequested(home, readRequest(stdin), options)), stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n` };
  }
}

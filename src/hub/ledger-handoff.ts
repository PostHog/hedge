import { constants, existsSync } from "node:fs";
import { access, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRunner } from "../adapters/run.ts";
import { writePrivateFile } from "../files/private.ts";
import { appendLedger, ledgerFile, ledgerPath, readLedger } from "./ledger.ts";
import { quote, sshLine } from "./ssh.ts";

export class HandoffRefused extends Error {}

export type LedgerMove = { home: string; candidate: string; holder?: string; probers: string[]; ssh: CommandRunner; print(line: string): void };

const stagedFile = `${ledgerFile}.incoming`;
const probeFile = `${ledgerFile}.probe`;
const lockFile = ".local/state/hedge/hub-move.lock";
const sshDeadline = 60_000;

const reason = (stderr: string | undefined, code: number) => stderr?.trim().split("\n").at(-1)?.replace(/\.$/, "") || `exit ${code}`;

async function onHost(move: LedgerMove, host: string, line: string, failed: string, input?: string) {
  const signal = AbortSignal.timeout(sshDeadline);
  const answer = await move.ssh(sshLine(host, line), { signal, ...(input === undefined ? {} : { input }) });
  if (signal.aborted) throw new HandoffRefused(`${failed}: no answer within ${sshDeadline / 1000} s`);
  if (answer.code !== 0) throw new HandoffRefused(`${failed}: ${reason(answer.stderr, answer.code)}`);
  return answer.stdout;
}

const throughCandidate = (move: LedgerMove, line: string) => sshLine(move.candidate, line).map(quote).join(" ");

async function ownLedger(home: string) {
  return readFile(ledgerPath(home), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

const holdsMore = (home: string, holder: string) => new HandoffRefused(`This machine's decision ledger, ${ledgerPath(home)}, holds decisions that the one on ${holder}, ~/${ledgerFile}, lacks. Keep the decisions you need in one of them, move the other aside, and run hedge hub here again`);

async function probe(move: LedgerMove, prober: string, file: string, expected: string | undefined, what: string) {
  const read = await onHost(move, prober, throughCandidate(move, readLedger(file)), `${prober} could not read ${what} through ${move.candidate}`);
  if (expected !== undefined && read !== expected) throw new HandoffRefused(`${prober} read a copy through ${move.candidate} that differs from the ledger on ${move.holder}`);
  const line = `${JSON.stringify({ probe: move.candidate, from: prober })}\n`;
  await rm(ledgerPath(move.home, probeFile), { force: true });
  try {
    await onHost(move, prober, throughCandidate(move, appendLedger(probeFile)), `${prober} could not write a probe through ${move.candidate}`, line);
    if ((await readFile(ledgerPath(move.home, probeFile), "utf8").catch(() => "")) !== line) throw new HandoffRefused(`the probe that ${prober} wrote through ${move.candidate} did not arrive`);
  } finally {
    await rm(ledgerPath(move.home, probeFile), { force: true });
  }
}

async function probeFromAny(move: LedgerMove, file: string, expected: string | undefined, what: string) {
  const failures: string[] = [];
  for (const prober of move.probers) {
    try {
      await probe(move, prober, file, expected, what);
      return move.print(`✓ ${prober} read ${what} and wrote a probe through ${move.candidate}.`);
    } catch (error) {
      if (!(error instanceof HandoffRefused)) throw error;
      failures.push(error.message);
    }
  }
  if (failures.length) throw new HandoffRefused(failures.join("; "));
}

async function copyFromHolder(move: LedgerMove, holder: string) {
  const ledger = await onHost(move, holder, readLedger(), `Could not read the decision ledger on ${holder}`);
  if (!ledger.startsWith(await ownLedger(move.home))) throw holdsMore(move.home, holder);
  await mkdir(dirname(ledgerPath(move.home)), { recursive: true, mode: 0o700 });
  await writePrivateFile(ledgerPath(move.home, stagedFile), ledger);
  move.print(`✓ Copied the decision ledger from ${holder}.`);
  return ledger;
}

async function refuseUnwritable(home: string) {
  if (!existsSync(ledgerPath(home))) return;
  await access(ledgerPath(home), constants.W_OK).catch(() => { throw new HandoffRefused(`This machine's decision ledger, ${ledgerPath(home)}, cannot be appended to. Give this account write access to it, then run hedge hub here again`); });
}

export async function prepareLedger(move: LedgerMove) {
  try {
    const ledger = move.holder ? await copyFromHolder(move, move.holder) : undefined;
    if (ledger === undefined) await refuseUnwritable(move.home);
    await probeFromAny(move, ledger === undefined ? ledgerFile : stagedFile, ledger, ledger === undefined ? "the decision ledger" : "the copy");
  } catch (error) {
    await dropStaged(move.home);
    throw error;
  }
}

export const stagedPath = (home: string) => ledgerPath(home, stagedFile);
export const dropStaged = (home: string) => rm(stagedPath(home), { force: true });

async function placeStaged(home: string, staged: string, holder: string) {
  if (!staged.startsWith(await ownLedger(home))) throw holdsMore(home, holder);
  await rename(stagedPath(home), ledgerPath(home));
}

const readStaged = (home: string) => readFile(stagedPath(home), "utf8").catch(() => { throw new HandoffRefused("The checked copy of the ledger is gone. Run hedge hub here again"); });

export async function checkStaged(move: LedgerMove) {
  if (move.holder && !(await readStaged(move.home)).startsWith(await ownLedger(move.home))) throw holdsMore(move.home, move.holder);
}

export async function placeLedger(move: LedgerMove) {
  if (move.holder) await placeStaged(move.home, await readStaged(move.home), move.holder);
}

export async function finishPublishedMove(home: string) {
  const staged = await readFile(stagedPath(home), "utf8").catch(() => undefined);
  if (staged !== undefined) await placeStaged(home, staged, "the old hub");
}

async function refuseHeldLock(path: string): Promise<never> {
  const holder = Number(await readFile(path, "utf8").catch(() => ""));
  if (!holder) throw new HandoffRefused("Another hedge hub here started on this machine just now. Wait for it to end");
  if (running(holder)) throw new HandoffRefused(`Another hedge hub here runs on this machine (process ${holder}). Wait for it to end`);
  throw new HandoffRefused(`A hedge hub here that stopped (process ${holder}) left ${path}. Remove it, then run hedge hub here again`);
}

export async function oneMoveAtATime<T>(home: string, move: () => Promise<T>): Promise<T> {
  const path = ledgerPath(home, lockFile);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => error.code === "EEXIST" ? refuseHeldLock(path) : Promise.reject(error));
  await file.writeFile(String(process.pid));
  await file.close();
  try { return await move(); }
  finally { await rm(path, { force: true }); }
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

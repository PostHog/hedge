import { constants, existsSync } from "node:fs";
import { access, chmod, link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRunner } from "../adapters/run.ts";
import { writePrivateFile } from "../files/private.ts";
import { appendLedger, ledgerFile, ledgerPath, movedCode, movedPath, readLedger, resumeWrites, stopWrites } from "./ledger.ts";
import { quote, sshLine } from "./ssh.ts";

export class HandoffRefused extends Error {}

export type LedgerMove = { home: string; candidate: string; holder?: string; probers: string[]; ssh: CommandRunner; print(line: string): void; deadline?: number };

const stagedFile = `${ledgerFile}.incoming`;
const probeFile = `${ledgerFile}.probe`;
const lockFile = ".local/state/hedge/hub-move.lock";
const sshDeadline = 60_000;

const reason = (stderr: string | undefined, code: number) => stderr?.trim().split("\n").at(-1)?.replace(/\.$/, "") || `exit ${code}`;

async function ask(move: Pick<LedgerMove, "ssh" | "deadline">, host: string, line: string, failed: string, input?: string) {
  const deadline = move.deadline ?? sshDeadline;
  const signal = AbortSignal.timeout(deadline);
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new HandoffRefused(`${failed}: no answer within ${deadline / 1000} s`)), { once: true }));
  return Promise.race([move.ssh(sshLine(host, line), { signal, ...(input === undefined ? {} : { input }) }), late]);
}

async function onHost(move: LedgerMove, host: string, line: string, failed: string, input?: string) {
  const answer = await ask(move, host, line, failed, input);
  const movedTo = answer.stdout.trim();
  if (answer.code === movedCode && host === move.holder && movedTo !== move.candidate) throw new HandoffRefused(`A move of the hub to ${movedTo} is under way. Run hedge hub here on ${movedTo} to finish it, or on ${host} to take it back`);
  if (answer.code !== 0) throw new HandoffRefused(`${failed}: ${reason(answer.stderr, answer.code)}`);
  return answer.stdout;
}

const throughCandidate = (move: LedgerMove, line: string) => sshLine(move.candidate, line).map(quote).join(" ");

async function ownLedger(home: string) {
  if (existsSync(movedPath(home))) return "";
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

const stagedPath = (home: string) => ledgerPath(home, stagedFile);

async function stage(move: LedgerMove, holder: string, ledger: string) {
  if (!ledger.startsWith(await ownLedger(move.home))) throw holdsMore(move.home, holder);
  await mkdir(dirname(ledgerPath(move.home)), { recursive: true, mode: 0o700 });
  await writePrivateFile(ledgerPath(move.home, stagedFile), ledger);
}

async function copyFromHolder(move: LedgerMove, holder: string) {
  const failed = `Could not read the decision ledger on ${holder}`;
  const first = await ask(move, holder, readLedger(), failed);
  const resumed = first.code === movedCode && first.stdout.trim() === move.candidate;
  const ledger = resumed || first.code !== 0 ? await onHost(move, holder, resumed ? stopWrites(move.candidate) : readLedger(), failed) : first.stdout;
  await stage(move, holder, ledger);
  move.print(resumed ? `✓ Copied the decision ledger from ${holder}, which already takes no more decisions for this move.` : `✓ Copied the decision ledger from ${holder}.`);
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

export async function stopHolderWrites(move: LedgerMove & { holder: string }) {
  try {
    await stage(move, move.holder, await onHost(move, move.holder, stopWrites(move.candidate), `${move.holder} could not stop taking decisions`));
  } catch (error) {
    await dropStaged(move.home).catch((dropped: Error) => move.print(`✗ Could not remove ${stagedPath(move.home)}: ${dropped.message}`));
    await resumeHolderWrites(move);
    throw error;
  }
  move.print(`✓ ${move.holder} takes no more decisions, and its ledger is here as it was.`);
}

export async function confirmHolderStopped(move: LedgerMove & { holder: string }, placed: string) {
  const ledger = await onHost(move, move.holder, stopWrites(move.candidate), `${move.holder} could not confirm that it takes no decisions`);
  if (ledger !== placed) throw new HandoffRefused(`A decision reached ${move.holder} after it stopped taking decisions. Run hedge hub here again to copy it`);
}

export async function resumeHolderWrites(move: LedgerMove & { holder: string }) {
  const answer = await ask(move, move.holder, resumeWrites(move.candidate), "no answer").catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
  if (answer.code === 0) return move.print(`${move.holder} takes decisions.`);
  if (answer.code === movedCode) return move.print(`${move.holder} takes no decisions while a move to ${answer.stdout.trim()} runs.`);
  move.print(`${move.holder} still takes no decisions: ${reason(answer.stderr, answer.code)}. Run hedge hub here on ${move.holder} to take the move back.`);
}

export async function stoppedForMove(ssh: CommandRunner, holder: string, candidate: string) {
  const answer = await ask({ ssh }, holder, readLedger(), `${holder} did not answer`).catch(() => undefined);
  return answer?.code === movedCode && answer.stdout.trim() === candidate;
}

export async function takeBack(home: string) {
  const movedTo = await readFile(movedPath(home), "utf8").catch(() => undefined);
  if (movedTo === undefined) return undefined;
  await chmod(ledgerPath(home), 0o600).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await rm(movedPath(home), { force: true });
  return movedTo.trim();
}

const dropStaged = (home: string) => rm(stagedPath(home), { force: true });

export async function placeLedger(move: LedgerMove) {
  if (!move.holder) return;
  const staged = await readFile(stagedPath(move.home), "utf8").catch(() => { throw new HandoffRefused("The checked copy of the ledger is gone. Run hedge hub here again"); });
  const own = await ownLedger(move.home).catch(async (error: unknown) => { await dropStaged(move.home); throw error; });
  if (!staged.startsWith(own)) {
    await dropStaged(move.home);
    throw holdsMore(move.home, move.holder);
  }
  if (existsSync(movedPath(move.home))) await chmod(stagedPath(move.home), 0);
  await rename(stagedPath(move.home), ledgerPath(move.home));
  return staged;
}

async function refuseHeldLock(path: string): Promise<never> {
  const holder = Number(await readFile(path, "utf8").catch(() => ""));
  if (holder && running(holder)) throw new HandoffRefused(`Another hedge hub here runs on this machine (process ${holder}). Wait for it to end`);
  throw new HandoffRefused(`A hedge hub here that stopped${holder ? ` (process ${holder})` : ""} left ${path}. Remove it, then run hedge hub here again`);
}

export async function oneMoveAtATime<T>(home: string, move: () => Promise<T>): Promise<T> {
  const path = ledgerPath(home, lockFile);
  const claim = `${path}.${process.pid}.${Date.now()}`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(claim, String(process.pid), { mode: 0o600, flag: "wx" });
  try { await link(claim, path).catch((error: NodeJS.ErrnoException) => error.code === "EEXIST" ? refuseHeldLock(path) : Promise.reject(error)); }
  finally { await rm(claim, { force: true }); }
  try { return await move(); }
  finally { await rm(path, { force: true }); }
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

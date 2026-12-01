import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, link, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRunner } from "../adapters/run.ts";
import { appendLedger, heldInOrder, ledgerFile, ledgerPath, ledgerSsh, readLedger } from "./ledger.ts";
import { quote, sshLine } from "./ssh.ts";

export class HandoffRefused extends Error {}
class OwnDecisionsRefused extends HandoffRefused {}

export type LedgerCheck = { home: string; candidate: string; probers: string[]; ssh: CommandRunner; print(line: string): void; timeout?: (ms: number) => AbortSignal };

const lockFile = ".local/state/hedge/hub-move.lock";

const reason = (stderr: string | undefined, code: number) => stderr?.trim().split("\n").at(-1)?.replace(/\.$/, "") || `exit ${code}`;

async function ask(check: LedgerCheck, host: string, line: string, failed: string, input?: string) {
  const signal = (check.timeout ?? AbortSignal.timeout)(ledgerSsh.answerMs);
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new HandoffRefused(`${failed}: no answer within ${ledgerSsh.answerMs / 1000} s`)), { once: true }));
  return Promise.race([check.ssh(sshLine(host, line, ledgerSsh.connectSeconds), { signal, ...(input === undefined ? {} : { input }) }), late]);
}

async function onHost(check: LedgerCheck, host: string, line: string, failed: string, input?: string) {
  const answer = await ask(check, host, line, failed, input);
  if (answer.code !== 0) throw new HandoffRefused(`${failed}: ${reason(answer.stderr, answer.code)}`);
  return answer.stdout;
}

const throughCandidate = (check: LedgerCheck, line: string) => sshLine(check.candidate, line, ledgerSsh.connectSeconds).map(quote).join(" ");

const events = (text: string) => text.split("\n").flatMap((line) => {
  try { return line.trim() ? [JSON.parse(line) as unknown] : []; }
  catch { return []; }
});

async function refuseOwnDecisions(check: LedgerCheck, prober: string, candidates: string) {
  const own = await onHost(check, prober, readLedger(), `${prober} could not read its own decision ledger`).catch((error: unknown) => { throw error instanceof HandoffRefused ? new OwnDecisionsRefused(error.message) : error; });
  if (!heldInOrder(events(own), events(candidates))) throw new OwnDecisionsRefused(`${prober}'s own decision ledger holds decisions that the ledger on ${check.candidate} lacks or holds in another order. Copy the decisions it needs into the ledger on ${check.candidate}, then move that file aside`);
}

async function probe(check: LedgerCheck, prober: string) {
  const candidates = await onHost(check, prober, throughCandidate(check, readLedger()), `${prober} could not read the decision ledger through ${check.candidate}`);
  await refuseOwnDecisions(check, prober, candidates);
  const attempt = randomUUID();
  const probeFile = `${ledgerFile}.probe-${attempt}`;
  const line = `${JSON.stringify({ probe: check.candidate, from: prober, attempt })}\n`;
  try {
    await onHost(check, prober, throughCandidate(check, appendLedger(probeFile)), `${prober} could not write a probe through ${check.candidate}`, line);
    if ((await readFile(ledgerPath(check.home, probeFile), "utf8").catch(() => "")) !== line) throw new HandoffRefused(`the probe that ${prober} wrote through ${check.candidate} did not arrive`);
  } finally {
    await rm(ledgerPath(check.home, probeFile), { force: true });
  }
}

async function probeFromAny(check: LedgerCheck) {
  const failures: string[] = [];
  for (const prober of check.probers) {
    try {
      await probe(check, prober);
      return check.print(`✓ ${prober} read the decision ledger and wrote a probe through ${check.candidate}.`);
    } catch (error) {
      if (!(error instanceof HandoffRefused) || error instanceof OwnDecisionsRefused) throw error;
      failures.push(error.message);
    }
  }
  if (failures.length) throw new HandoffRefused(failures.join("; "));
}

async function refuseUnwritable(home: string) {
  const path = ledgerPath(home);
  if (!(await lstat(path).catch(() => undefined))) return;
  if (!(await stat(path).catch(() => undefined))?.isFile()) throw new HandoffRefused(`This machine's decision ledger, ${path}, is not a file. Move it away, then run hedge hub here again`);
  await access(path, constants.W_OK).catch(() => { throw new HandoffRefused(`This machine's decision ledger, ${path}, cannot be appended to. Give this account write access to it, then run hedge hub here again`); });
}

export async function checkLedger(check: LedgerCheck) {
  await refuseUnwritable(check.home);
  await probeFromAny(check);
}

async function refuseHeldLock(path: string): Promise<never> {
  const holder = Number(await readFile(path, "utf8").catch(() => ""));
  if (holder && running(holder)) throw new HandoffRefused(`Another hedge hub here runs on this machine (process ${holder}). Wait for it to end`);
  throw new HandoffRefused(`A hedge hub here that stopped${holder ? ` (process ${holder})` : ""} left ${path}. Remove it, then run hedge hub here again`);
}

export async function oneMoveAtATime<T>(home: string, move: () => Promise<T>): Promise<T> {
  const path = ledgerPath(home, lockFile);
  const claim = `${path}.${process.pid}.${Date.now()}`;
  await claimBeside(path, claim);
  try { await link(claim, path).catch((error: NodeJS.ErrnoException) => error.code === "EEXIST" ? refuseHeldLock(path) : Promise.reject(error)); }
  finally { await rm(claim, { force: true }); }
  try { return await move(); }
  finally { await rm(path, { force: true }); }
}

async function claimBeside(path: string, claim: string) {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(claim, String(process.pid), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    throw new HandoffRefused(`This account cannot write to ${nearestDir(dirname(path))}, where the decision ledger goes. Give it write access, then run hedge hub here again`);
  }
}

function nearestDir(path: string): string {
  return existsSync(path) || dirname(path) === path ? path : nearestDir(dirname(path));
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

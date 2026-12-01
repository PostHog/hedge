import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRunner } from "../adapters/run.ts";
import { writePrivateFile } from "../files/private.ts";
import { appendLedger, ledgerFile, ledgerPath, readLedger } from "./ledger.ts";
import { quote, sshLine } from "./ssh.ts";

export class HandoffRefused extends Error {}

export type LedgerMove = { home: string; candidate: string; holder?: string; prober?: string; ssh: CommandRunner; print(line: string): void };

const stagedFile = `${ledgerFile}.incoming`;
const probeFile = `${ledgerFile}.probe`;

const reason = (stderr: string | undefined, code: number) => stderr?.trim().split("\n").at(-1)?.replace(/\.$/, "") || `exit ${code}`;

async function onHost(move: LedgerMove, host: string, line: string, failed: string, input?: string) {
  const answer = await move.ssh(sshLine(host, line), input === undefined ? {} : { input });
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

async function probe(move: LedgerMove, prober: string, file: string, expected: string | undefined, what: string) {
  const read = await onHost(move, prober, throughCandidate(move, readLedger(file)), `${prober} could not read ${what} through ${move.candidate}`);
  if (expected !== undefined && read !== expected) throw new HandoffRefused(`${prober} read a copy through ${move.candidate} that differs from the ledger on ${move.holder}`);
  const line = `${JSON.stringify({ probe: move.candidate, from: prober })}\n`;
  try {
    await onHost(move, prober, throughCandidate(move, appendLedger(probeFile)), `${prober} could not write a probe through ${move.candidate}`, line);
    if ((await readFile(ledgerPath(move.home, probeFile), "utf8").catch(() => "")) !== line) throw new HandoffRefused(`the probe that ${prober} wrote through ${move.candidate} did not arrive`);
  } finally {
    await rm(ledgerPath(move.home, probeFile), { force: true });
  }
}

async function copyFromHolder(move: LedgerMove, holder: string) {
  const ledger = await onHost(move, holder, readLedger(), `Could not read the decision ledger on ${holder}`);
  const own = await ownLedger(move.home);
  if (!ledger.startsWith(own)) throw new HandoffRefused(`This machine's decision ledger, ${ledgerPath(move.home)}, holds decisions that the one on ${holder}, ~/${ledgerFile}, lacks. Keep the decisions you need in one of them, move the other aside, and run hedge hub here again`);
  await mkdir(dirname(ledgerPath(move.home)), { recursive: true, mode: 0o700 });
  await writePrivateFile(ledgerPath(move.home, stagedFile), ledger);
  move.print(`✓ Copied the decision ledger from ${holder}.`);
  return ledger;
}

export async function prepareLedger(move: LedgerMove) {
  try {
    const ledger = move.holder ? await copyFromHolder(move, move.holder) : undefined;
    if (!move.prober) return;
    await probe(move, move.prober, ledger === undefined ? ledgerFile : stagedFile, ledger, ledger === undefined ? "the decision ledger" : "the copy");
    move.print(ledger === undefined ? `✓ ${move.prober} read the decision ledger and wrote a probe through ${move.candidate}.` : `✓ ${move.prober} read the copy and wrote a probe through ${move.candidate}.`);
  } catch (error) {
    await rm(ledgerPath(move.home, stagedFile), { force: true });
    throw error;
  }
}

export async function placeLedger(home: string) {
  await rename(ledgerPath(home, stagedFile), ledgerPath(home)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

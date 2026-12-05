import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import type { Env, PrRef } from "./decision-ledger.ts";
import { prDirectory, type ProofIdentity } from "./proof.ts";

export const candidateSetting = "pull-requests.gateOnCandidate";
export const candidateMarks = "~/.local/state/hedge/candidates/<owner>/<repo>/<pr>/<commit>, with the repository name in lower case";

const marksDirectory = (home: string, ref: PrRef) => (prDirectory(home, ref), join(home, ".local/state/hedge/candidates", ref.repository.toLowerCase(), String(ref.pr)));
const markPath = (home: string, head: ProofIdentity) => join(marksDirectory(home, head), head.commit);

export const gatesOnCandidate = (env: Env) => optionalStringSetting(candidateSetting, env) === "on";

export const checkMarksRef = (home: string, ref: PrRef) => void marksDirectory(home, ref);

export async function markCandidate(home: string, head: ProofIdentity, pushed: string, now: Date): Promise<string[]> {
  if (pushed !== head.commit) throw new Error(`${head.commit.slice(0, 7)} is not the head of ${head.repository}#${head.pr} on GitHub, which shows ${pushed.slice(0, 7)}. Push it first, then mark it`);
  const directory = marksDirectory(home, head);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${head.commit}.${randomUUID()}`);
  try {
    await writeFile(temporary, `${now.toISOString()}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, markPath(home, head));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return [`candidate: ${head.commit}`];
}

export async function isCandidate(home: string, head: ProofIdentity): Promise<boolean> {
  try { return (await lstat(markPath(home, head))).isFile(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export const refusal = (head: ProofIdentity) => `${head.commit.slice(0, 7)} is not a candidate. Fix every finding of the round, push once, mark the pushed head with hedge proof candidate, then run hedge proof gate again`;

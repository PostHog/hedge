import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readPullRequest, type Run } from "./pr-ci.ts";
import { gradeOf, type Grade } from "./proof-autonomy.ts";
import { isProductionFile, mergeBase } from "./proof-checkout.ts";
import { proofDirectory, type ProofIdentity } from "./proof.ts";

export const mutationSweepKind = "mutation-sweep";

type Hunk = { path: string; start: number; end: number };
type Killed = { path: string; line: number };

const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const killedLine = /^killed\s+(\S+):(\d+)\s+by\s+\S/;

export async function requireMutationSweep(home: string, head: ProofIdentity, run: Run) {
  const reason = sweepReason(gradeOf(readPullRequest(head, run).body));
  if (!reason) return;
  const killed = await killedMutants(home, head);
  const uncovered = changedHunks(head, run).filter((hunk) => !killed.some((mutant) => covers(hunk, mutant)));
  if (!uncovered.length) return;
  throw new Error(`${head.repository}#${head.pr} is ${reason}, so its first final read needs mutation-sweep evidence at HEAD ${head.commit.slice(0, 7)}: in each changed production hunk, a mutant that a test killed. No killed mutant covers:
${uncovered.map(hunkName).map((name) => `- ${name}\n`).join("")}Mutate each hunk, run the tests that should catch it, and print one line per killed mutant: "killed <path>:<line> by <test>". Save that output at HEAD with hedge proof run --kind ${mutationSweepKind} -- <your sweep command>, then run this command again.`);
}

function sweepReason({ tier, oneWay }: Grade) {
  const critical = tier === "critical";
  if (critical && oneWay) return "critical and a one-way door";
  return critical ? "critical" : oneWay ? "a one-way door" : undefined;
}

const covers = (hunk: Hunk, mutant: Killed) => mutant.path === hunk.path && mutant.line >= hunk.start && mutant.line <= hunk.end;

const hunkName = ({ path, start, end }: Hunk) => `${path}:${start === end ? start : `${start}-${end}`}`;

function changedHunks(head: ProofIdentity, run: Run) {
  const base = mergeBase(head, run);
  const diff = run(["git", "-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", base, head.commit]);
  if (diff.code !== 0) throw new Error(`Cannot diff ${base.slice(0, 7)}..${head.commit.slice(0, 7)} here (${diff.stderr.trim().split("\n")[0] ?? ""})`);
  return hunksOf(diff.stdout).filter(({ path }) => isProductionFile(path));
}

function hunksOf(diff: string) {
  const hunks: Hunk[] = [];
  let path: string | undefined;
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) [header, path] = [true, undefined];
    else if (header && line.startsWith("+++ ")) path = line.startsWith("+++ b/") ? line.slice("+++ b/".length) : undefined;
    const hunk = hunkHeader.exec(line);
    if (!hunk) continue;
    header = false;
    const start = Number(hunk[1]);
    const count = Number(hunk[2] ?? 1);
    if (path && count > 0) hunks.push({ path, start, end: start + count - 1 });
  }
  return hunks;
}

async function killedMutants(home: string, head: ProofIdentity) {
  const directory = join(proofDirectory(home, head), mutationSweepKind);
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
  const texts = await Promise.all(files.map((file) => readFile(join(directory, file), "utf8")));
  return texts.flatMap((text) => text.split("\n")).flatMap((line): Killed[] => {
    const killed = killedLine.exec(line.trim());
    return killed ? [{ path: killed[1]!, line: Number(killed[2]) }] : [];
  });
}

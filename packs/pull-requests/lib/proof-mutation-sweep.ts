import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readPullRequest, type Run } from "./pr-ci.ts";
import { gradeOf, type Grade } from "./proof-autonomy.ts";
import { isProductionFile, mergeBase } from "./proof-checkout.ts";
import { runRecordOf } from "./proof-provenance.ts";
import { proofDirectory, type ProofIdentity } from "./proof.ts";

export const mutationSweepKind = "mutation-sweep";

type Hunk = { path: string; start: number; end: number };
type Covered = { path: string; line: number };

const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const coveringLine = /^(?:killed (.+?):(\d+) by|equivalent (.+?):(\d+) because) +\S/;

export async function requireMutationSweep(home: string, head: ProofIdentity, run: Run, body?: string) {
  const reason = sweepReason(gradeOf(body ?? readPullRequest(head, run).body));
  if (!reason) return;
  const covered = await coveredLines(home, head);
  const uncovered = changedHunks(head, run).filter((hunk) => !covered.some((line) => covers(hunk, line)));
  if (!uncovered.length) return;
  throw new Error(`${head.repository}#${head.pr} is ${reason}, so its first final read needs mutation-sweep evidence at HEAD ${head.commit.slice(0, 7)}: in each changed production hunk, a mutant that a test killed. No killed mutant covers:
${uncovered.map(hunkName).map((name) => `- ${name}\n`).join("")}Mutate each hunk, run the tests that should catch it, and print one line per killed mutant: "killed <path>:<line> by <test>". For a hunk that no mutant can change, such as a comment, print "equivalent <path>:<line> because <why>". Save that output at HEAD with hedge proof run --kind ${mutationSweepKind} -- <your sweep command>, then run this command again. Only output that hedge proof run captured counts.`);
}

function sweepReason({ tier, oneWay }: Grade) {
  const critical = tier === "critical";
  if (critical && oneWay) return "critical and a one-way door";
  return critical ? "critical" : oneWay ? "a one-way door" : undefined;
}

const covers = (hunk: Hunk, line: Covered) => line.path === hunk.path && line.line >= hunk.start && line.line <= hunk.end;

const hunkName = ({ path, start, end }: Hunk) => `${path}:${start === end ? start : `${start}-${end}`}`;

function git(run: Run, args: string[]) {
  const result = run(["env", "-u", "GIT_DIFF_OPTS", "git", "-c", "core.quotePath=false", ...args]);
  if (result.code !== 0) throw new Error(`Cannot read the changed hunks here: git ${args[0]} failed (${result.stderr.trim().split("\n")[0] ?? ""})`);
  return result.stdout;
}

function changedHunks(head: ProofIdentity, run: Run) {
  const fields = git(run, ["diff", "--raw", "-z", "--no-abbrev", "--find-renames", "-l0", "--no-relative", mergeBase(head, run), head.commit]).split("\0");
  const hunks: Hunk[] = [];
  for (let index = 0; index + 1 < fields.length;) {
    const [oldMode, mode, before, after, status] = fields[index]!.split(" ");
    const paired = /^[RC]/.test(status ?? "");
    const path = fields[index + (paired ? 2 : 1)]!;
    index += paired ? 3 : 2;
    if (regular(mode) && isProductionFile(path)) hunks.push(...blobHunks(path, regular(oldMode) ? before : undefined, after!, run));
  }
  return hunks;
}

const regular = (mode = "") => /^:?100/.test(mode);

function blobHunks(path: string, before: string | undefined, after: string, run: Run): Hunk[] {
  if (!before) {
    const lines = git(run, ["cat-file", "blob", after]).split("\n");
    const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    return count > 0 ? [{ path, start: 1, end: count }] : [];
  }
  return hunksOf(path, git(run, ["diff", "--unified=0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", before, after]));
}

function hunksOf(path: string, diff: string) {
  return diff.split("\n").flatMap((line): Hunk[] => {
    const hunk = hunkHeader.exec(line);
    if (!hunk) return [];
    const start = Number(hunk[1]);
    const count = Number(hunk[2] ?? 1);
    return count > 0 ? [{ path, start, end: start + count - 1 }] : [];
  });
}

async function coveredLines(home: string, head: ProofIdentity) {
  const directory = join(proofDirectory(home, head), mutationSweepKind);
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
  const captured = (await Promise.all(files.map(async (file) => await runRecordOf(join(directory, file)) ? join(directory, file) : undefined))).filter((file) => file !== undefined);
  const texts = await Promise.all(captured.map((file) => readFile(file, "utf8")));
  return texts.flatMap((text) => text.split("\n")).flatMap((line): Covered[] => {
    const covering = coveringLine.exec(line);
    return covering ? [{ path: covering[1] ?? covering[3]!, line: Number(covering[2] ?? covering[4]) }] : [];
  });
}

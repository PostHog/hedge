import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { wholeDiff } from "./proof-range.ts";

export type DeltaKind = "test" | "revert" | "unchanged" | "rebase";
export type QuietStep = { parent: string; kinds: DeltaKind[]; cancels?: { commit: string; parent: string } };
export type SameTree = (start: string, reviewed: Set<string>, limit: number) => { from: string; commits: string[] } | undefined;
export type ReviewedRead = { commit: string; scope?: string; from?: string; directory?: string };
export type SamePatch = (start: string, reads: ReviewedRead[], baseSha: string) => boolean;
type Run = (command: string[]) => { code: number; stdout: string; stderr: string };
export type FileChange = { status: string; oldMode: string; newMode: string; oldBlob: string; newBlob: string; path: string };

const testFiles = [
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go)$/,
  /(^|\/)__snapshots__\/[^/]+\.snap$/,
];
export const isTestFile = (path: string) => testFiles.some((pattern) => pattern.test(path));
const regularFile = (mode: string) => mode === "100644" || mode === "100755";

const quietChange = ({ status, oldMode, newMode, path }: FileChange) => isTestFile(path) && (status === "D"
  ? regularFile(oldMode) && newMode === "000000"
  : regularFile(newMode) && ((status === "M" && oldMode === newMode) || (status === "A" && oldMode === "000000")));

export type CommitReader = {
  parents(commit: string): string[] | undefined;
  changes(from: string, to: string): FileChange[] | undefined;
  filesNaming(commit: string, word: string): string[] | undefined;
  message(commit: string): string | undefined;
  inBase(commit: string): boolean;
  isAncestor(ancestor: string, commit: string): boolean;
};

const pythonImporter = (file: string) => /\.py[ix]?$/.test(file) || !file.split("/").at(-1)!.includes(".");
const canImport = (test: string, file: string) => test.endsWith(".py") ? pythonImporter(file) : !file.endsWith(".md");
const importName = (path: string) => /_test\.go$/.test(path) ? undefined : path.endsWith(".snap") ? path.split("/").at(-1)! : path.split("/").at(-1)!.replace(/\.[cm]?[jt]sx?$|\.py$/, "");

function importedByCode(reader: CommitReader, commit: string, path: string) {
  const seen = new Set([path]);
  const queue = [path];
  while (queue.length) {
    const file = queue.shift()!;
    const name = importName(file);
    if (name === undefined) continue;
    const naming = reader.filesNaming(commit, name);
    if (naming === undefined) return true;
    for (const importer of naming.filter((candidate) => canImport(file, candidate))) {
      if (!isTestFile(importer)) return true;
      if (!seen.has(importer)) { seen.add(importer); queue.push(importer); }
    }
  }
  return false;
}

const undoes = (revert: FileChange[], reverted: FileChange[]) => revert.length === reverted.length
  && revert.every((change) => reverted.some((done) => done.path === change.path && done.oldBlob === change.newBlob && done.newBlob === change.oldBlob && done.oldMode === change.newMode && done.newMode === change.oldMode));

function revertedPrCommit(reader: CommitReader, commit: string, parent: string, changes: FileChange[]) {
  const reverted = /^This reverts commit ([0-9a-f]{40})\b/m.exec(reader.message(commit) ?? "")?.[1];
  const parents = reverted ? reader.parents(reverted) : undefined;
  if (!reverted || parents?.length !== 1 || !reader.isAncestor(reverted, parent) || reader.inBase(reverted)) return undefined;
  const undone = reader.changes(parents[0]!, reverted);
  return undone !== undefined && undoes(changes, undone) ? { commit: reverted, parent: parents[0]! } : undefined;
}

export function quietStep(reader: CommitReader, commit: string): QuietStep | undefined {
  const parents = reader.parents(commit);
  if (parents?.length !== 1) return undefined;
  const parent = parents[0]!;
  const changes = reader.changes(parent, commit);
  if (!changes?.length) return undefined;
  const reverted = revertedPrCommit(reader, commit, parent, changes);
  if (reverted) return { parent, kinds: ["revert"], cancels: reverted };
  if (!changes.every(quietChange)) return undefined;
  if (changes.some((change) => importedByCode(reader, commit, change.path))) return undefined;
  return { parent, kinds: ["test"] };
}

export function testOnlyRange(reader: CommitReader, from: string, to: string) {
  const changes = reader.changes(from, to);
  return Boolean(changes?.length) && changes!.every(quietChange) && !changes!.some((change) => importedByCode(reader, to, change.path));
}

const kindReasons: Record<DeltaKind, string> = { test: "test-only delta", revert: "revert of a PR commit", unchanged: "unchanged tree", rebase: "rebase with an unchanged PR diff" };
export const quietReason = (kinds: Iterable<DeltaKind>) => [...new Set(kinds)].map((kind) => kindReasons[kind]).join(" and ");

export function parseRawDiff(output: string): FileChange[] | undefined {
  const fields = output.split("\0");
  if (fields.pop() !== "") return undefined;
  const changes: FileChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[index]!);
    const path = fields[index + 1];
    if (!match || !path) return undefined;
    changes.push({ oldMode: match[1]!, newMode: match[2]!, oldBlob: match[3]!, newBlob: match[4]!, status: match[5]!, path });
  }
  return changes;
}

export function gitCommitReader(run: Run, baseRefs: () => string[]): CommitReader {
  const output = (command: string[]) => { const result = run(command); return result.code === 0 ? result.stdout : undefined; };
  return {
    parents: (commit) => output(["git", "rev-list", "--parents", "-n", "1", commit])?.trim().split(" ").slice(1),
    changes: (from, to) => {
      const raw = output(["git", "diff", "--raw", "--no-renames", "--no-relative", "--no-abbrev", "--ignore-submodules=none", "--no-ext-diff", "--no-color", "-z", from, to]);
      return raw === undefined ? undefined : parseRawDiff(raw);
    },
    filesNaming: (commit, word) => {
      const result = run(["git", "grep", "--no-color", "-z", "-l", "-F", "-w", "-e", word, commit, "--", ":(top)"]);
      if (result.code === 1 && !result.stdout) return [];
      if (result.code !== 0) return undefined;
      return result.stdout.split("\0").filter(Boolean).map((hit) => hit.slice(commit.length + 1));
    },
    isAncestor: (ancestor, commit) => run(["git", "merge-base", "--is-ancestor", ancestor, commit]).code === 0,
    message: (commit) => output(["git", "log", "-1", "--format=%B", commit]),
    inBase: (commit) => {
      const refs = (() => { try { return baseRefs(); } catch { return []; } })();
      return !refs.length || refs.some((ref) => run(["git", "merge-base", "--is-ancestor", commit, ref]).code !== 1);
    },
  };
}

export const quietCommitIn = (run: Run, baseRefs: () => string[]) => {
  const reader = gitCommitReader(run, baseRefs);
  return (commit: string) => quietStep(reader, commit);
};

export function sameTreeIn(run: Run): SameTree {
  const rev = (spec: string) => { const result = run(["git", "rev-parse", "--verify", spec]); return result.code === 0 ? result.stdout.trim() : undefined; };
  const parentOf = (commit: string) => {
    const result = run(["git", "rev-list", "--parents", "-n", "1", commit]);
    if (result.code !== 0) return undefined;
    const parts = result.stdout.trim().split(" ");
    return parts.length === 2 ? parts[1] : undefined;
  };
  return (start, reviewed, limit) => {
    const headTree = rev(`${start}^{tree}`);
    if (!headTree) return undefined;
    const targets = new Set([...reviewed].filter((candidate) => rev(`${candidate}^{tree}`) === headTree));
    if (!targets.size) return undefined;
    const commits: string[] = [];
    let commit = start;
    while (commits.length < limit) {
      const parent = parentOf(commit);
      if (!parent) return undefined;
      commits.push(commit);
      if (targets.has(parent)) return { from: parent, commits };
      commit = parent;
    }
    return undefined;
  };
}

const entry = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]\d*\t[^"]/;
const plainEntry = (line: string) => {
  const modes = entry.exec(line);
  return modes !== null && modes[1] !== "160000" && modes[2] !== "160000";
};

function everyLensRead(directory: string, whole: string) {
  const plan = join(directory, "panel.json");
  if (!existsSync(plan)) return !existsSync(join(directory, "lenses")) && (JSON.parse(readFileSync(join(directory, "round.json"), "utf8")) as { panel?: unknown }).panel === undefined;
  const { lenses } = JSON.parse(readFileSync(plan, "utf8")) as { lenses?: { name?: unknown }[] };
  const block = `<diff>\n${whole}\n</diff>`;
  const heldAlone = (prompt: string) => prompt.split("<diff>\n").length === 2 && prompt.includes(block);
  return Array.isArray(lenses) && lenses.length > 0 && lenses.every(({ name }) => typeof name === "string" && /^[a-z0-9-]+$/.test(name) && heldAlone(readFileSync(join(directory, "lenses", `${name}.prompt.md`), "utf8")));
}

export function samePatchIn(run: Run): SamePatch {
  const git = (...args: string[]) => run(["env", "GIT_NO_LAZY_FETCH=1", "git", ...args]);
  const seen = new Map<ReviewedRead, boolean>();
  const sawWhole = (read: ReviewedRead) => {
    if (!seen.has(read)) seen.set(read, savedDiffIsWhole(read));
    return seen.get(read)!;
  };
  const savedDiffIsWhole = ({ from, commit, directory }: ReviewedRead) => {
    if (!from || !directory) return false;
    try {
      const whole = wholeDiff((command) => run(["env", "GIT_NO_LAZY_FETCH=1", ...command]), from, commit);
      return readFileSync(join(directory, "diff.patch"), "utf8") === whole && everyLensRead(directory, whole);
    } catch { return false; }
  };
  const coveredFrom = (reads: ReviewedRead[], latest: string) => {
    for (let opening = reads.length - 1; opening >= 0; opening--) {
      const open = reads[opening]!;
      if (open.scope !== "full" || !sawWhole(open)) continue;
      const covered = new Set([open.from!, open.commit]);
      for (const read of reads.slice(opening + 1)) if (read.from && covered.has(read.from) && sawWhole(read)) covered.add(read.commit);
      if (covered.has(latest)) return open.from;
    }
    return undefined;
  };
  const changes = (from: string, to: string) => {
    const raw = git("-c", "core.quotePath=true", "diff", "--raw", "--no-renames", "--no-abbrev", "--no-relative", "--ignore-submodules=none", from, to);
    return raw.code === 0 && raw.stdout.split("\n").filter(Boolean).every(plainEntry) ? raw.stdout : undefined;
  };
  return (start, reads, baseSha) => {
    const latest = reads.at(-1);
    if (!latest || git("merge-base", "--is-ancestor", latest.commit, start).code !== 1) return false;
    const reviewedBase = coveredFrom(reads, latest.commit);
    const merged = git("merge-base", start, baseSha);
    const startBase = merged.code === 0 ? merged.stdout.trim() : "";
    if (!reviewedBase || !startBase) return false;
    const reviewed = changes(reviewedBase, latest.commit);
    return reviewed !== undefined && reviewed === changes(startBase, start);
  };
}

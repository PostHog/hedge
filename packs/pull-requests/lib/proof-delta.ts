import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wholeDiff } from "./proof-range.ts";

export type DeltaKind = "test" | "revert" | "unchanged" | "rebase";
export type QuietStep = { parent: string; kinds: DeltaKind[]; cancels?: { commit: string; parent: string } };
export type SameTree = (start: string, reviewed: Set<string>, limit: number) => { from: string; commits: string[] } | undefined;
export type PatchMatch = "same" | "changed" | "old git";
export type ReviewedRead = { commit: string; scope?: string; from?: string; directory?: string };
export type SamePatch = (start: string, reads: ReviewedRead[], baseSha: string) => PatchMatch;
type Result = { code: number; stdout: string; stderr: string };
type Run = (command: string[]) => Result;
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

const hunkHeader = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const indexLine = /^index [0-9a-f]+\.\.[0-9a-f]+/;
export const pullRequestPatch = (diff: string) => diff.split("\n").map((line) => line.replace(indexLine, "index").replace(hunkHeader, "@@")).join("\n");

const isolatedGitEnv = ["-u", "GIT_DIR", "-u", "GIT_WORK_TREE", "-u", "GIT_COMMON_DIR", "-u", "GIT_INDEX_FILE", "-u", "GIT_OBJECT_DIRECTORY", "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "-u", "GIT_CONFIG", "-u", "GIT_CONFIG_PARAMETERS", "-u", "GIT_CONFIG_COUNT", "-u", "GIT_ATTR_SOURCE", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ATTR_NOSYSTEM=1", "GIT_NO_LAZY_FETCH=1"];

function inIsolatedRepository<T>(run: Run, objects: string, format: string, use: (git: (...args: string[]) => Result) => T, otherwise: T): T {
  const directory = mkdtempSync(join(tmpdir(), "hedge-patch-"));
  try {
    const repository = join(directory, "repository");
    const git = (...args: string[]) => run(["env", ...isolatedGitEnv, "git", ...args]);
    if (git("init", "--bare", "--quiet", "--template=", `--object-format=${format}`, repository).code !== 0) return otherwise;
    mkdirSync(join(repository, "objects", "info"), { recursive: true });
    writeFileSync(join(repository, "objects", "info", "alternates"), `${objects}\n`);
    return use((...args) => git(`--git-dir=${repository}`, "-c", "core.attributesFile=/dev/null", ...args));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function samePatchIn(run: Run): SamePatch {
  const git = (...args: string[]) => run(["env", "GIT_NO_LAZY_FETCH=1", "git", ...args]);
  const sha = (...args: string[]) => { const result = git(...args); return result.code === 0 ? result.stdout.trim() || undefined : undefined; };
  const seen = new Map<ReviewedRead, boolean>();
  const sawWhole = (read: ReviewedRead) => {
    if (!seen.has(read)) seen.set(read, savedDiffIsWhole(read));
    return seen.get(read)!;
  };
  const savedDiffIsWhole = ({ from, commit, directory }: ReviewedRead) => {
    if (!from || !directory) return false;
    try {
      return wholeDiff((command) => run(["env", "GIT_NO_LAZY_FETCH=1", ...command]), from, commit) === readFileSync(join(directory, "diff.patch"), "utf8");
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
  const patchIn = (isolated: (...args: string[]) => Result, from: string, to: string) => {
    const directory = mkdtempSync(join(tmpdir(), "hedge-patch-"));
    try {
      const file = join(directory, "diff");
      const diff = isolated("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index", "--ignore-submodules=none", "--unified=3", `--output=${file}`, from, to);
      return diff.code === 0 ? pullRequestPatch(readFileSync(file, "latin1")) : undefined;
    } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return (start, reads, baseSha) => {
    const latest = reads.at(-1);
    if (!latest || git("merge-base", "--is-ancestor", latest.commit, start).code !== 1) return "changed";
    const reviewedBase = coveredFrom(reads, latest.commit);
    const startBase = sha("merge-base", start, baseSha);
    const objects = sha("rev-parse", "--path-format=absolute", "--git-path", "objects");
    const format = sha("rev-parse", "--show-object-format");
    const startTree = sha("rev-parse", "--verify", `${start}^{tree}`);
    if (!reviewedBase || !startBase || !objects || !format || !startTree) return "changed";
    return inIsolatedRepository<PatchMatch>(run, objects, format, (isolated) => {
      const replay = isolated("merge-tree", "--write-tree", "--no-messages", `--merge-base=${reviewedBase}`, startBase, latest.commit);
      if (replay.code === 129 && /merge-base/.test(replay.stderr)) return "old git";
      if (replay.code !== 0 || replay.stdout.trim() !== startTree) return "changed";
      const reviewedPatch = patchIn(isolated, reviewedBase, latest.commit);
      return reviewedPatch !== undefined && reviewedPatch === patchIn(isolated, startBase, start) ? "same" : "changed";
    }, "changed");
  };
}

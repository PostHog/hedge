import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type DeltaKind = "test" | "revert" | "unchanged" | "rebase";
export type QuietStep = { parent: string; kinds: DeltaKind[]; cancels?: { commit: string; parent: string } };
export type SameTree = (start: string, reviewed: Set<string>, limit: number) => { from: string; commits: string[] } | undefined;
export type PatchMatch = "same" | "changed" | "old git";
export type ReviewedRead = { commit: string; forkBase?: string; scope?: string; from?: string };
export type SamePatch = (start: string, reads: ReviewedRead[], baseSha: string) => PatchMatch;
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

const hunkHeader = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const indexLine = /^index [0-9a-f]+\.\.[0-9a-f]+/;
export const pullRequestPatch = (diff: string) => diff.split("\n").map((line) => line.replace(indexLine, "index").replace(hunkHeader, "@@")).join("\n");

export function samePatchIn(run: Run): SamePatch {
  const git = (...args: string[]) => run(["env", "GIT_NO_LAZY_FETCH=1", "git", ...args]);
  const sha = (...args: string[]) => { const result = git(...args); return result.code === 0 ? result.stdout.trim() || undefined : undefined; };
  const straight = (from: string, to: string) => {
    if (from === to) return true;
    const merges = git("rev-list", "--merges", "-n", "1", `${from}..${to}`);
    return git("merge-base", "--is-ancestor", from, to).code === 0 && merges.code === 0 && !merges.stdout.trim();
  };
  const forkPointOf = (read: ReviewedRead) => read.scope === "full" && read.from ? read.from : sha("merge-base", read.commit, read.forkBase!);
  const patch = (from: string, to: string) => {
    const directory = mkdtempSync(join(tmpdir(), "hedge-patch-"));
    try {
      const file = join(directory, "diff");
      const diff = git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative", "--full-index", "--ignore-submodules=none", "--unified=3", `--output=${file}`, from, to);
      return diff.code === 0 ? pullRequestPatch(readFileSync(file, "latin1")) : undefined;
    } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  return (start, reads, baseSha) => {
    const latest = reads.at(-1);
    if (!latest || git("merge-base", "--is-ancestor", latest.commit, start).code !== 1) return "changed";
    let first = reads.length - 1;
    while (first > 0 && straight(reads[first - 1]!.commit, reads[first]!.commit)) first--;
    const points = new Set(reads.slice(first).filter((read) => read.forkBase).map(forkPointOf));
    const reviewedBase = points.size === 1 ? [...points][0] : undefined;
    const startBase = sha("merge-base", start, baseSha);
    if (!reviewedBase || !startBase) return "changed";
    const empty = sha("hash-object", "-t", "tree", "/dev/null");
    const replay = git("-c", "merge.default=text", "-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`, "merge-tree", "--write-tree", "--no-messages", `--merge-base=${reviewedBase}`, startBase, latest.commit);
    if (replay.code === 129 && /attr-source|merge-base/.test(replay.stderr)) return "old git";
    if (replay.code !== 0 || replay.stdout.trim() !== sha("rev-parse", "--verify", `${start}^{tree}`)) return "changed";
    const reviewedPatch = patch(reviewedBase, latest.commit);
    return reviewedPatch !== undefined && reviewedPatch === patch(startBase, start) ? "same" : "changed";
  };
}

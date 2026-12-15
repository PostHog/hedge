export type DeltaKind = "test" | "changelog" | "revert" | "unchanged";
export type QuietStep = { parent: string; kinds: DeltaKind[]; cancels?: { commit: string; parent: string } };
export type SameTree = (start: string, reviewed: Set<string>, limit: number) => { from: string; commits: string[] } | undefined;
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

const isChangelog = (path: string) => path === "CHANGELOG.md";
const keepsFileType = ({ status, oldMode, newMode }: FileChange) => status === "D"
  ? regularFile(oldMode) && newMode === "000000"
  : regularFile(newMode) && ((status === "M" && oldMode === newMode) || (status === "A" && oldMode === "000000"));
const testChange = (change: FileChange) => isTestFile(change.path) && keepsFileType(change);
const quietChange = (change: FileChange) => (isTestFile(change.path) || isChangelog(change.path)) && keepsFileType(change);

export type CommitReader = {
  parents(commit: string): string[] | undefined;
  changes(from: string, to: string): FileChange[] | undefined;
  filesNaming(commit: string, word: string): string[] | undefined;
  fileText(commit: string, path: string): string | undefined;
  message(commit: string): string | undefined;
  inBase(commit: string): boolean;
  isAncestor(ancestor: string, commit: string): boolean;
};

const pythonImporter = (file: string) => /\.py[ix]?$/.test(file) || !file.split("/").at(-1)!.includes(".");
const canImport = (test: string, file: string) => test.endsWith(".py") ? pythonImporter(file) : !file.endsWith(".md");
const importName = (path: string) => /_test\.go$/.test(path) ? undefined : path.endsWith(".snap") ? path.split("/").at(-1)! : path.split("/").at(-1)!.replace(/\.[cm]?[jt]sx?$|\.py$/, "");

const unlistedImporter = "a file git grep could not list";
const junitRoot = /^\uFEFF?\s*(?:<\?(?:[^?]|\?(?!>))*\?>\s*|<!--(?:[^-]|-(?!->))*-->\s*|<!DOCTYPE[^<>[\]]*>\s*)*<testsuites?[\s/>]/;

function codeImporter(reader: CommitReader, commit: string, path: string) {
  const isTestReport = (file: string) => /\.xml$/i.test(file) && junitRoot.test(reader.fileText(commit, file) ?? "");
  const seen = new Set([path]);
  const queue = [path];
  while (queue.length) {
    const file = queue.shift()!;
    const name = importName(file);
    if (name === undefined) continue;
    const naming = reader.filesNaming(commit, name);
    if (naming === undefined) return unlistedImporter;
    for (const importer of naming.filter((candidate) => canImport(file, candidate) && !isTestReport(candidate))) {
      if (!isTestFile(importer)) return importer;
      if (!seen.has(importer)) { seen.add(importer); queue.push(importer); }
    }
  }
  return undefined;
}

const importedByCode = (reader: CommitReader, commit: string, path: string) => codeImporter(reader, commit, path) !== undefined;

const undoes = (revert: FileChange[], reverted: FileChange[]) => revert.length === reverted.length
  && revert.every((change) => reverted.some((done) => done.path === change.path && done.oldBlob === change.newBlob && done.newBlob === change.oldBlob && done.oldMode === change.newMode && done.newMode === change.oldMode));

function revertedPrCommit(reader: CommitReader, commit: string, parent: string, changes: FileChange[]) {
  const reverted = /^This reverts commit ([0-9a-f]{40})\b/m.exec(reader.message(commit) ?? "")?.[1];
  const parents = reverted ? reader.parents(reverted) : undefined;
  if (!reverted || parents?.length !== 1 || !reader.isAncestor(reverted, parent) || reader.inBase(reverted)) return undefined;
  const undone = reader.changes(parents[0]!, reverted);
  return undone !== undefined && undoes(changes, undone) ? { commit: reverted, parent: parents[0]! } : undefined;
}

const testImportedByCode = (reader: CommitReader, commit: string, changes: FileChange[]) =>
  changes.some((change) => isTestFile(change.path) && importedByCode(reader, commit, change.path));

const quietKinds = (changes: FileChange[]): DeltaKind[] =>
  [...changes.some((change) => isTestFile(change.path)) ? ["test" as const] : [], ...changes.some((change) => isChangelog(change.path)) ? ["changelog" as const] : []];

export function quietStep(reader: CommitReader, commit: string): QuietStep | undefined {
  const parents = reader.parents(commit);
  if (parents?.length !== 1) return undefined;
  const parent = parents[0]!;
  const changes = reader.changes(parent, commit);
  if (!changes?.length) return undefined;
  if (changes.every(quietChange) && !testImportedByCode(reader, commit, changes)) return { parent, kinds: quietKinds(changes) };
  const reverted = revertedPrCommit(reader, commit, parent, changes);
  return reverted ? { parent, kinds: ["revert"], cancels: reverted } : undefined;
}

export function testOnlyRange(reader: CommitReader, from: string, to: string) {
  const changes = reader.changes(from, to);
  return Boolean(changes?.length) && changes!.every(testChange) && !testImportedByCode(reader, to, changes!);
}

export function revertsIn(reader: CommitReader, from: string, to: string) {
  const reverts: { revert: string; reverted: string }[] = [];
  const undone = new Set<string>();
  let commit: string | undefined = to;
  for (let steps = 0; commit && steps < walkLimit && !reader.isAncestor(commit, from); steps++) {
    const parents = reader.parents(commit);
    const parent = parents?.length === 1 ? parents[0]! : undefined;
    const changes = parent && !undone.has(commit) && revertedBy(reader, commit) ? reader.changes(parent, commit) : undefined;
    const reverted = parent && changes?.length ? revertedPrCommit(reader, commit, parent, changes) : undefined;
    if (reverted) { reverts.unshift({ revert: commit, reverted: reverted.commit }); undone.add(reverted.commit); }
    commit = parents?.[0];
  }
  return reverts;
}

export type CarryBreak = { commit: string; why: string };

const walkLimit = 500;
const short = (commit: string) => commit.slice(0, 12);
const listed = (paths: string[]) => paths.length > 3 ? `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more` : paths.join(", ");
const revertedBy = (reader: CommitReader, commit: string) => /^This reverts commit ([0-9a-f]{40})\b/m.exec(reader.message(commit) ?? "")?.[1];

function whyNotQuiet(reader: CommitReader, commit: string, parent: string) {
  const reverted = revertedBy(reader, commit);
  if (reverted) return reader.inBase(reverted) ? `a revert of ${short(reverted)}, a commit of the base, not of the PR` : `a revert of ${short(reverted)} that is not exact: it does not undo that commit file for file`;
  const changes = reader.changes(parent, commit) ?? [];
  if (!changes.length) return "a commit that changes no file";
  const code = changes.filter((change) => !isTestFile(change.path) && !isChangelog(change.path)).map((change) => change.path);
  if (code.length) return `a change to a non-test file: ${listed(code)}`;
  const odd = changes.filter((change) => !quietChange(change)).map((change) => change.path);
  if (odd.length) return `a change to the mode or type of a test file: ${listed(odd)}`;
  for (const { path } of changes.filter((change) => isTestFile(change.path))) {
    const importer = codeImporter(reader, commit, path);
    if (importer) return `a change to a test that code imports: ${path}, imported by ${importer}`;
  }
  return "a change the gate does not count as test-only";
}

function firstReviewed(reader: CommitReader, start: string, reviewed: Set<string>) {
  let commit: string | undefined = start;
  for (let steps = 0; commit && !reviewed.has(commit); steps++) commit = steps < walkLimit ? reader.parents(commit)?.[0] : undefined;
  return commit;
}

export function carryBreaks(reader: CommitReader, start: string, reviewed: Set<string>, restored: (commit: string) => boolean) {
  const from = firstReviewed(reader, start, reviewed);
  const breaks: CarryBreak[] = [];
  if (!from) return { from, breaks };
  const cancelled = new Map<string, string>();
  const broken = (commit: string, why: string) => breaks.push({ commit, why });
  let commit: string | undefined = start;
  while (commit && commit !== from && !(cancelled.size === 0 && restored(commit))) {
    const undone = cancelled.get(commit);
    if (undone) { cancelled.delete(commit); commit = undone; continue; }
    const parents: string[] = reader.parents(commit) ?? [];
    const step = quietStep(reader, commit);
    if (step?.cancels && from && reader.isAncestor(step.cancels.commit, from)) broken(commit, `a revert of ${short(step.cancels.commit)}, which the last read already covered, so it brings back code no read checked`);
    else if (step?.cancels) cancelled.set(step.cancels.commit, step.cancels.parent);
    else if (!step && parents[0]) broken(commit, whyNotQuiet(reader, commit, parents[0]));
    commit = parents[0];
  }
  return { from, breaks };
}

const kindReasons: Record<DeltaKind, string> = { test: "test-only delta", changelog: "changelog-only delta", revert: "revert of a PR commit", unchanged: "unchanged tree" };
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
  const texts = new Map<string, string | undefined>();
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
    fileText: (commit, path) => {
      const key = `${commit}:${path}`;
      if (!texts.has(key)) texts.set(key, output(["git", "cat-file", "blob", key]));
      return texts.get(key);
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

import { freshPull, type PullReader, type Run } from "./pr-ci.ts";
import { plainDiff, reviewedDiff } from "./proof-review.ts";
import { isQuietTestFile } from "./proof-delta.ts";
import type { CleanBaseMerge, ProofIdentity } from "./proof.ts";

const short = (commit: string) => commit.slice(0, 7);
const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

export function topLevel(run: Run) {
  const result = run(["git", "rev-parse", "--show-toplevel"]);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

const baseOnly = ["--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap="];

/**
 * Where the PR branched from its base as its remotes hold it now. When no remote can be fetched, the local base refs
 * count, and a base branch this checkout has not fetched is fetched once; without such a remote, or without the
 * commit, the error names the commands that fix it.
 */
export function mergeBase(identity: ProofIdentity, run: Run, read?: PullReader) {
  return baseFork(identity, run, read).commit;
}

function baseFork(identity: ProofIdentity, run: Run, read?: PullReader) {
  const base = pullRequestDetails(identity, run, read).baseRefName;
  const remotes = remotesOf(identity.repository, run);
  const fresh = remotes.filter((remote) => run(["git", "fetch", ...baseOnly, remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`]).code === 0);
  const fetchedTips = fresh.map((remote) => `refs/remotes/${remote}/${base}`);
  const now = fresh.length ? run(["git", "merge-base", identity.commit, ...fetchedTips]) : undefined;
  if (now?.code === 0) return { commit: now.stdout.trim(), fetchedTips };
  const found = () => {
    for (const remote of remotes) {
      const result = run(["git", "merge-base", `refs/remotes/${remote}/${base}`, identity.commit]);
      if (result.code === 0) return { commit: result.stdout.trim(), fetchedTips: [] };
    }
    return undefined;
  };
  const before = found();
  if (before) return before;
  for (const remote of remotes) run(["git", "fetch", "--quiet", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`]);
  const after = found();
  if (after) return after;
  const where = `Cannot find where ${identity.repository}#${identity.pr} branched from its base ${base} here`;
  if (!remotes.length) throw new Error(`${where}: no remote of this checkout points at ${identity.repository}. Run the command in a checkout of ${identity.repository}, or add one here: git remote add hedge-base https://github.com/${identity.repository}.git && git fetch hedge-base ${base} pull/${identity.pr}/head`);
  if (run(["git", "cat-file", "-e", `${identity.commit}^{commit}`]).code !== 0) throw new Error(`${where}: ${short(identity.commit)} is not in this checkout. Run git fetch ${remotes[0]} pull/${identity.pr}/head`);
  throw new Error(`${where}, after fetching ${base} from ${remotes.join(", ")}: ${short(identity.commit)} shares no history with it`);
}

export function baseDrift(identity: ProofIdentity, run: Run) {
  const fork = baseFork(identity, run);
  const tips = fork.fetchedTips.length ? fork.fetchedTips : baseRefs(identity, run).filter((ref) => run(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).code === 0);
  const newestFork = tips.length ? run(["git", "merge-base", identity.commit, ...tips]) : undefined;
  const ours = new Set(changedFiles(newestFork?.code === 0 ? newestFork.stdout.trim() : fork.commit, identity.commit, run));
  const files = [...new Set(tips.flatMap((tip) => changedFiles(identity.commit, tip, run)))].filter((file) => ours.has(file)).sort();
  const counted = files.length ? run(["git", "rev-list", "--count", ...tips, `^${identity.commit}`, "--", ...files.map((file) => `:(top,literal)${file}`)]) : undefined;
  if (counted && counted.code !== 0) throw new Error(`Cannot count the base commits that change ${files.join(", ")} (${counted.stderr.trim()})`);
  return { base: pullRequestDetails(identity, run).baseRefName, files, commits: Number(counted?.stdout.trim() ?? 0) };
}

function changedFiles(from: string, to: string, run: Run) {
  const listed = run(["git", "diff", "--name-only", "-z", "--no-renames", "--no-relative", `${from}...${to}`]);
  if (listed.code !== 0) throw new Error(`Cannot list the files changed from ${short(from)} to ${short(to)} (${listed.stderr.trim()})`);
  return listed.stdout.split("\0").filter(Boolean);
}

export function baseTip(identity: ProofIdentity, run: Run) {
  for (const ref of baseRefs(identity, run)) {
    const result = run(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (result.code === 0) return result.stdout.trim();
  }
  throw new Error(`Cannot find the base branch of ${identity.repository}#${identity.pr} here. Fetch it from a remote of ${identity.repository}`);
}

const templateEntry = /^100(?:644|755) blob ([0-9a-f]+)\t(?:\.github\/|docs\/)?pull_request_template\.md$/i;

export function pullRequestTemplate(mergeBase: string, run: Run) {
  const listed = run(["git", "ls-tree", "--full-tree", mergeBase, "--", ".", ".github/", "docs/"]);
  const blob = listed.code === 0 ? listed.stdout.split("\n").map((line) => templateEntry.exec(line)?.[1]).find(Boolean) : undefined;
  const shown = blob ? run(["git", "cat-file", "blob", blob]) : undefined;
  return shown?.code === 0 && shown.stdout.trim() ? shown.stdout : undefined;
}

export function diffOf(from: string, to: string, run: Run) {
  const diff = run(["git", "diff", ...plainDiff, from, to]);
  if (diff.code !== 0) throw new Error(`Cannot diff ${short(from)}..${short(to)} here (${firstLine(diff.stderr)})`);
  return reviewedDiff(diff.stdout);
}

const docsFile = /\.(md|mdx|markdown|rst)$/i;
const lockFile = /(^|\/)([^/]+\.lockb?|package-lock\.json|pnpm-lock\.yaml|go\.sum)$/;
const generatedFile = /(^|\/)(__generated__|generated)\/|\.(generated|gen|min)\.[a-z]+$|\.pb\.go$|_pb2\.pyi?$/;
const authored = (path: string) => !isQuietTestFile(path) && ![docsFile, lockFile, generatedFile].some((pattern) => pattern.test(path));
export const isProductionFile = authored;

function changedLines(identity: ProofIdentity, run: Run, start: string) {
  const stat = run(["git", "diff", "--numstat", "-z", "--find-renames", "--no-relative", start, identity.commit]);
  if (stat.code !== 0 || stat.stderr.trim()) return undefined;
  const fields = stat.stdout.split("\0");
  const changed: { lines: number; path: string }[] = [];
  for (let index = 0; index < fields.length; index++) {
    if (!fields[index]) continue;
    const [added = "", deleted = "", ...named] = fields[index]!.split("\t");
    const binary = added === "-" || deleted === "-";
    const path = named.join("\t");
    if (path) changed.push({ lines: binary ? Number.POSITIVE_INFINITY : (Number(added) || 0) + (Number(deleted) || 0), path });
    else {
      changed.push({ lines: binary ? Number.POSITIVE_INFINITY : Number(deleted) || 0, path: fields[index + 1] ?? "" }, { lines: binary ? Number.POSITIVE_INFINITY : Number(added) || 0, path: fields[index + 2] ?? "" });
      index += 2;
    }
  }
  return changed;
}

const linesOf = (changed: { lines: number; path: string }[], kept: (path: string) => boolean) =>
  changed.filter(({ path }) => kept(path)).reduce((sum, { lines }) => sum + lines, 0);

export type DiffSize = { production: number; tests: number; docs: number };

const offline = (run: Run): Run => (command) => run(["env", "GIT_NO_LAZY_FETCH=1", ...command]);

export function forkPoint(identity: ProofIdentity, run: Run, baseSha: string) {
  const found = offline(run)(["git", "merge-base", identity.commit, baseSha]);
  return found.code === 0 && found.stdout.trim() || undefined;
}

export function diffSize(identity: ProofIdentity, run: Run, start: string): DiffSize | undefined {
  try {
    if (start === identity.commit) return undefined;
    const changed = changedLines(identity, offline(run), start)?.filter(({ lines }) => Number.isFinite(lines));
    return changed && { production: linesOf(changed, authored), tests: linesOf(changed, isQuietTestFile), docs: linesOf(changed, (path) => docsFile.test(path)) };
  } catch { return undefined; }
}

export function pullRequestDetails(identity: ProofIdentity, run: Run, read = freshPull(identity, run)) {
  try {
    const { title, body, base } = read();
    return { title, body, baseRefName: base };
  } catch (error) {
    throw new Error(`Cannot read ${identity.repository}#${identity.pr} over GitHub's REST API (${(error as Error).message})`);
  }
}

export function baseRefs(identity: ProofIdentity, run: Run, read?: PullReader) {
  const base = pullRequestDetails(identity, run, read).baseRefName;
  return remotesOf(identity.repository, run).map((remote) => `refs/remotes/${remote}/${base}`);
}

export function remotesOf(repository: string, run: Run) {
  const remotes = run(["git", "remote"]).stdout.split("\n").filter(Boolean);
  const onGithub = new RegExp(`^(?:(?:https?|ssh|git|git\\+ssh|ssh\\+git)://(?:[\\w.~%!$&'()*+,;=:-]+@)?(?:www\\.)?github\\.com/|(?:[^@/:]+@)?(?:www\\.)?github\\.com:)${repository.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?:\\.git)?/?$`, "i");
  return remotes.filter((remote) => onGithub.test(run(["git", "remote", "get-url", remote]).stdout.trim()));
}

export function cleanBaseMerge(identity: ProofIdentity, run: Run, conflicted = false, read?: PullReader): CleanBaseMerge {
  let bases: string[] | undefined;
  return (commit) => {
    const parents = run(["git", "rev-list", "--parents", "-n", "1", commit]);
    const [, reviewedSide, baseSide, ...more] = parents.code === 0 ? parents.stdout.trim().split(" ") : [];
    if (!reviewedSide || !baseSide || more.length) return undefined;
    bases ??= baseRefs(identity, run, read);
    if (!bases.some((ref) => run(["git", "merge-base", "--is-ancestor", baseSide, ref]).code === 0)) return undefined;
    const remerge = run(["env", "LC_ALL=C", "git", "show", "--no-color", "--remerge-diff", "--format=", "--no-relative", "--no-ext-diff", "--no-textconv", commit]);
    if (remerge.code !== 0) return undefined;
    return !remerge.stdout.trim() || (conflicted && /^remerge CONFLICT /m.test(remerge.stdout)) ? reviewedSide : undefined;
  };
}

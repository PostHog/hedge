import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { loadPacks, sourceName } from "./manifest.ts";
import { normalizeRepoKey } from "./source-policy.ts";
import { tryLock, waitLock } from "../lock.ts";
import type { AvailableSource, FetchedSource, Finding, LoadedPack, SourceRef } from "./types.ts";
import { bunScript } from "../runner/bun.ts";
import { promptlessGitEnv } from "../repo-env.ts";

const fetchTimeoutMs = 120_000;
const cacheWaitMs = 10 * 60_000;

export type Clock = { sleep(ms: number): Promise<void> };

const realClock: Clock = { sleep: (ms) => Bun.sleep(ms) };

type Good = { repo: string; ref: string; commit: string; fetchedRef?: string };

export const withoutUserinfo = (text: string) => text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1");

function cleaned(source: FetchedSource): FetchedSource {
  if ("error" in source) return { ...source, error: withoutUserinfo(source.error) };
  return source.stale === undefined ? source : { ...source, stale: withoutUserinfo(source.stale) };
}

export async function fetchSources(refs: SourceRef[], cacheRoot: string): Promise<FetchedSource[]> {
  return Promise.all(refs.map((ref) => fetchSource(ref, cacheRoot)));
}

export async function fetchSource(ref: SourceRef, cacheRoot: string, loadLimitMs = fetchTimeoutMs, clock: Clock = realClock): Promise<FetchedSource> {
  const dir = cacheDir(ref, cacheRoot);
  if (typeof dir !== "string") return { ref, error: dir.error };
  const lock = await waitLock(cacheLock(cacheRoot, ref.name), clock.sleep, cacheWaitMs);
  if (!lock) return { ref, error: `another Hedge run kept working in ${dir} for over ${cacheWaitMs / 60_000} minutes` };
  try {
    return cleaned(await fetchLocked(ref, await checkoutDir(ref, dir), loadLimitMs));
  } finally {
    lock.release();
  }
}

const gitHash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
export const isCommitPin = (ref: string) => gitHash.test(ref);
const isBranchRef = (ref: string) => ref.startsWith("refs/heads/");
const shown = (ref: SourceRef) => ref.ref.replace(/^refs\/heads\//, "");
export const branchRef = (ref: SourceRef): SourceRef => (isCommitPin(ref.ref) || isBranchRef(ref.ref) ? ref : { ...ref, ref: `refs/heads/${ref.ref}` });
const repoDigest = (repo: string) => createHash("sha256").update(repo).digest("hex");
const pinRef = (repo: string, commit: string) => `refs/hedge/pins/${repoDigest(repo)}/${commit.toLowerCase()}`;

async function cachedPin(dir: string, repo: string, ref: string, good: Good | undefined): Promise<string | undefined> {
  if (!isCommitPin(ref) || !existsSync(join(dir, ".git"))) return undefined;
  const sha = ref.toLowerCase();
  const pinned = await git(dir, "rev-parse", "--verify", "--quiet", `${pinRef(repo, sha)}^{commit}`);
  if (pinned.ok && pinned.stdout.toLowerCase() === sha) return sha;
  if (good?.repo === repo && typeof good.commit === "string" && gitHash.test(good.commit)) {
    const goodSha = good.commit.toLowerCase();
    const verified = await git(dir, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    if (verified.ok && verified.stdout.toLowerCase() === sha) {
      if (goodSha === sha || (await git(dir, "merge-base", "--is-ancestor", sha, `${goodSha}^{commit}`)).ok) return sha;
    }
  }
  return undefined;
}

async function headCommit(dir: string) {
  const read = await git(dir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}");
  return read.ok && gitHash.test(read.stdout) ? read.stdout.toLowerCase() : undefined;
}

async function fetchLocked(ref: SourceRef, dir: string, loadLimitMs: number): Promise<FetchedSource> {
  const repo = repoUrl(ref.repo);
  const edits = await localEdits(dir);
  if (edits.length) return { ref, error: editsReason(ref, dir, edits), todo: true };
  const good = await lastGood(dir);
  const hit = trusted(good, ref, repo) ? await cachedPin(dir, repo, ref.ref, good) : undefined;
  if (hit && (await headCommit(dir)) === hit) {
    const loaded = await loadClean(ref, dir, loadLimitMs);
    if (!("error" in loaded)) {
      await saveGood(dir, { repo, ref: ref.ref, commit: hit });
      return { ref, dir, packs: loaded.packs };
    }
    return fallBack(ref, dir, repo, good, `${shown(ref)} from ${ref.repo} does not load: ${loaded.error}`, loadLimitMs);
  }
  const fetchError = await checkout(dir, repo, ref.ref);
  if (!fetchError) {
    const commit = await headCommit(dir);
    if (!commit || (isCommitPin(ref.ref) && commit !== ref.ref.toLowerCase())) {
      return fallBack(ref, dir, repo, good, `${ref.repo} answered with ${commit ?? "no commit"}, not ${shown(ref)}`, loadLimitMs);
    }
    const loaded = await loadClean(ref, dir, loadLimitMs);
    if (!("error" in loaded)) {
      await saveGood(dir, { repo, ref: ref.ref, commit, ...(isBranchRef(ref.ref) ? { fetchedRef: ref.ref } : {}) });
      return { ref, dir, packs: loaded.packs };
    }
    return fallBack(ref, dir, repo, good, `${shown(ref)} from ${ref.repo} does not load: ${loaded.error}`, loadLimitMs);
  }
  return fallBack(ref, dir, repo, good, `could not fetch ${shown(ref)} from ${ref.repo}: ${fetchError}`, loadLimitMs);
}

function cacheDir(ref: SourceRef, cacheRoot: string): string | { error: string } {
  const dir = resolve(cacheRoot, ref.name);
  if (!sourceName.test(ref.name) || relative(resolve(cacheRoot), dir) !== ref.name) {
    return { error: `source name ${JSON.stringify(ref.name)} must be lowercase words joined by dashes` };
  }
  return dir;
}

const cacheLock = (cacheRoot: string, name: string) => join(cacheRoot, `${name}.lock`);

export const pinnedCopies = (cache: string, name: string) => join(cache, ".pins", name);

async function checkoutDir(ref: SourceRef, dir: string) {
  if (!isCommitPin(ref.ref)) return dir;
  const copy = join(pinnedCopies(dirname(dir), ref.name), ref.ref.toLowerCase());
  if (existsSync(copy)) return copy;
  const good = await lastGood(dir);
  return good && isCommitPin(good.ref) && !trusted(good, ref, repoUrl(ref.repo)) ? copy : dir;
}

const maxShownEdits = 20;

async function localEdits(dir: string) {
  if (!existsSync(join(dir, ".git"))) return [];
  const status = await git(dir, "-c", "core.fileMode=true", "status", "--porcelain", "--untracked-files=normal", "--ignored");
  if (!status.ok) return [`an unreadable status (${status.stderr})`];
  return status.stdout ? status.stdout.split("\n").map((line) => line.trim().replace(/^\S+\s+/, "")) : [];
}

function editsReason(ref: SourceRef, dir: string, edits: string[]) {
  const shown = edits.length > maxShownEdits ? `${edits.slice(0, maxShownEdits).join(", ")}, and ${edits.length - maxShownEdits} more` : edits.join(", ");
  return `${dir} holds changes that no commit of ${ref.name} has: ${shown}. Hedge loads no pack source with local changes. Commit and push them, or discard them there, then run hedge apply`;
}

async function loadClean(ref: SourceRef, dir: string, limitMs: number) {
  const edits = await localEdits(dir);
  return edits.length ? { error: editsReason(ref, dir, edits) } : load(dir, limitMs);
}

const trusted = (good: Good | undefined, ref: SourceRef, repo: string): good is Good =>
  good !== undefined &&
  good.repo === repo &&
  gitHash.test(good.commit) &&
  (isCommitPin(ref.ref) ? good.ref.toLowerCase() === ref.ref.toLowerCase() && good.commit.toLowerCase() === ref.ref.toLowerCase() : good.ref === ref.ref) &&
  (!isBranchRef(ref.ref) || good.fetchedRef === ref.ref);

export function repoUrl(repo: string) {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo;
}

async function fallBack(ref: SourceRef, dir: string, repo: string, good: Good | undefined, reason: string, loadLimitMs: number): Promise<FetchedSource> {
  if (!trusted(good, ref, repo)) return { ref, error: reason };
  const expected = good.commit.toLowerCase();
  if (!(await git(dir, "checkout", "-q", "--detach", `${expected}^{commit}`)).ok || (await headCommit(dir)) !== expected) return { ref, error: reason };
  const loaded = await loadClean(ref, dir, loadLimitMs);
  if ("error" in loaded) return { ref, error: `${reason}; ${loaded.error}` };
  await saveGood(dir, good);
  return { ref, dir, packs: loaded.packs, stale: reason };
}

const loadedModules = createRequire(import.meta.url).cache;

async function load(dir: string, limitMs: number): Promise<{ packs: LoadedPack[] } | { error: string }> {
  if (await hasPackTs(dir)) {
    const error = await loadsElsewhere(dir, limitMs);
    if (error) return { error };
    const folders = [resolve(dir), realpathSync(dir)].map((folder) => folder + sep);
    for (const loaded of Object.keys(loadedModules)) if (folders.some((folder) => loaded.startsWith(folder))) delete loadedModules[loaded];
  }
  try {
    return { packs: await loadPacks(dir) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function goodPath(dir: string) {
  return join(dir, ".git", "hedge-source.json");
}

async function lastGood(dir: string): Promise<Good | undefined> {
  try {
    return JSON.parse(await readFile(goodPath(dir), "utf8")) as Good;
  } catch {
    return undefined;
  }
}

async function saveGood(dir: string, good: Good) {
  if (typeof good.commit === "string" && gitHash.test(good.commit)) {
    await git(dir, "update-ref", pinRef(good.repo, good.commit), good.commit.toLowerCase());
  }
  await writeFile(goodPath(dir), JSON.stringify(good) + "\n");
}

async function checkout(dir: string, url: string, ref: string): Promise<string | undefined> {
  await mkdir(dir, { recursive: true });
  if (!existsSync(join(dir, ".git"))) await git(dir, "init", "-q");
  const fetched = await git(dir, "fetch", "-q", "--depth", "1", "--no-tags", url, ref);
  if (!fetched.ok) return fetched.stderr;
  const moved = await git(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
  return moved.ok ? undefined : moved.stderr;
}

async function git(dir: string, ...args: string[]) {
  const env = promptlessGitEnv();
  const process = Bun.spawn(["git", "-C", dir, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env, timeout: fetchTimeoutMs });
  const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
  const message = process.signalCode ? `git timed out after ${fetchTimeoutMs / 1000} seconds` : (stderr.trim().split("\n").at(-1) ?? "");
  return { ok: code === 0, code: process.signalCode ? undefined : code, stdout: stdout.trim(), stderr: message };
}

export function sourceCache(home: string) {
  return join(home, ".local", "share", "hedge", "sources");
}

export async function followsBranch(ref: SourceRef, cacheRoot: string) {
  if (isCommitPin(ref.ref)) return false;
  const fetched = await readFile(join(cacheRoot, ref.name, ".git", "FETCH_HEAD"), "utf8").catch(() => "");
  const branch = ref.ref.replace(/^refs\/heads\//, "");
  return fetched.split("\n")[0]?.includes(`\tbranch '${branch}' of `) ?? false;
}

export async function unpinnedSources(sources: SourceRef[], profileDir: string): Promise<Finding[]> {
  const unpinned = sources.filter((ref) => !isCommitPin(ref.ref));
  if (!unpinned.length) return [];
  const origin = await git(profileDir, "config", "--get", "remote.origin.url").then((read) => (read.ok ? read.stdout : ""), () => "");
  const own = origin ? normalizeRepoKey(origin) : "";
  return unpinned
    .filter((ref) => !own || normalizeRepoKey(ref.repo) !== own)
    .map((ref) => ({
      id: `source:unpinned:${ref.name}`,
      pack: "engine",
      say: `The pack source ${ref.name} is not pinned to a commit SHA. Pin its ref in hedge.json, so each apply loads the same packs, even offline.`,
    }));
}

export type OnBranch = { state: "on" } | { state: "off" | "unknown"; say: string };

const seenBranch = "refs/hedge/branch";

export async function commitOnBranch(ref: SourceRef, branch: string, cacheRoot: string, fetch: boolean, clock: Clock = realClock): Promise<OnBranch> {
  if (!isCommitPin(ref.ref)) return { state: "unknown", say: `${ref.ref} is not a full commit SHA` };
  const history = join(cacheRoot, ".branches", repoDigest(`${repoUrl(ref.repo)}\n${branch}`));
  const shownBranch = `${branch} of ${ref.repo}`;
  const fetched = fetch ? await fetchBranch(repoUrl(ref.repo), `refs/heads/${branch}`, shownBranch, history, clock) : undefined;
  return branchVerdict(ref.ref.toLowerCase(), shownBranch, history, fetched);
}

type BranchFetch = { state: "fetched" } | { state: "failed"; say: string };

async function fetchBranch(repo: string, head: string, shownBranch: string, history: string, clock: Clock): Promise<BranchFetch> {
  const lock = await waitLock(`${history}.lock`, clock.sleep, cacheWaitMs);
  if (!lock) return { state: "failed", say: `another Hedge run kept working in ${history} for over ${cacheWaitMs / 60_000} minutes` };
  try {
    if (!existsSync(join(history, "HEAD"))) {
      await mkdir(history, { recursive: true, mode: 0o700 });
      const made = await git(history, "init", "-q", "--bare");
      if (!made.ok) return { state: "failed", say: `could not keep the history of ${shownBranch}: ${made.stderr}` };
    }
    const fetched = await git(history, "fetch", "-q", "--no-tags", repo, `+${head}:${seenBranch}`);
    return fetched.ok ? { state: "fetched" } : { state: "failed", say: `could not fetch ${shownBranch}: ${fetched.stderr}` };
  } finally {
    lock.release();
  }
}

async function branchVerdict(commit: string, shownBranch: string, history: string, fetched: BranchFetch | undefined): Promise<OnBranch> {
  if (fetched?.state === "failed") return { state: "unknown", say: `${fetched.say}, so Hedge cannot check that ${commit.slice(0, 12)} is on it` };
  const tip = existsSync(join(history, "HEAD")) ? await git(history, "rev-parse", "--verify", "--quiet", `${seenBranch}^{commit}`) : undefined;
  const unseen = { state: "unknown" as const, say: `Hedge has not seen ${commit.slice(0, 12)} on ${shownBranch}; run hedge apply` };
  if (!tip?.ok) return unseen;
  const unchecked = (failed: { stderr: string }) => ({ state: "unknown" as const, say: `Hedge could not check ${commit.slice(0, 12)} against its history of ${shownBranch}: ${failed.stderr}` });
  const present = await git(history, "cat-file", "-e", commit);
  if (present.ok) {
    const ancestry = await git(history, "merge-base", "--is-ancestor", commit, tip.stdout);
    if (ancestry.ok) return { state: "on" };
    if (ancestry.code !== 1) return unchecked(ancestry);
  } else if (present.code !== 1) return unchecked(present);
  if (!fetched) return unseen;
  const walked = await git(history, "rev-list", "--quiet", tip.stdout);
  if (walked.ok) return { state: "off", say: `${commit.slice(0, 12)} is not on ${shownBranch}` };
  return { state: "unknown", say: `Hedge could not read its history of ${shownBranch} in ${history}: ${walked.stderr}. Stop and report it` };
}

export async function loadedCommit(ref: SourceRef, cacheRoot: string) {
  return (await lastGood(await checkoutDir(ref, join(cacheRoot, ref.name))))?.commit;
}

export type Advance =
  | { state: "same"; commit: string }
  | { state: "moved"; commit: string; source: AvailableSource }
  | { state: "busy" }
  | { state: "edited"; say: string }
  | { state: "refused"; say: string }
  | { state: "failed"; say: string };

/**
 * Moves a branch source forward from the commit it last loaded, for hedge refresh.
 * It asks the remote first and fetches only when the branch moved. It leaves the
 * source as it is while another run works in its cache, while it has local edits,
 * and when the new commit does not build on the old one.
 */
export async function advanceSource(ref: SourceRef, cacheRoot: string, from: string, loadLimitMs = fetchTimeoutMs): Promise<Advance> {
  const dir = cacheDir(ref, cacheRoot);
  if (typeof dir !== "string") return { state: "failed", say: dir.error };
  const lock = tryLock(cacheLock(cacheRoot, ref.name));
  if (!lock) return { state: "busy" };
  try {
    const advanced = await advanceLocked(ref, dir, from, loadLimitMs);
    return "say" in advanced ? { ...advanced, say: withoutUserinfo(advanced.say) } : advanced;
  } finally {
    lock.release();
  }
}

async function advanceLocked(ref: SourceRef, dir: string, from: string, loadLimitMs: number): Promise<Advance> {
  const repo = repoUrl(ref.repo);
  const branch = ref.ref.replace(/^refs\/heads\//, "");
  const head = `refs/heads/${branch}`;
  const listed = await git(dir, "ls-remote", repo, head);
  if (!listed.ok) return { state: "failed", say: `could not reach ${ref.repo}: ${listed.stderr}` };
  const commit = listed.stdout.split("\n").map((line) => line.split("\t")).find(([, name]) => name === head)?.[0];
  if (!commit) return { state: "failed", say: `${ref.repo} has no branch ${branch}` };
  if (commit === from) return { state: "same", commit };
  const rewritten = (tip: string) => ({ state: "refused" as const, say: `${branch} of ${ref.repo} moved to ${tip.slice(0, 12)}, which does not build on ${from.slice(0, 12)}, the commit Hedge loaded last. Hedge refresh runs no pack code from a rewritten branch. Run hedge update to take it.` });
  const edits = await localEdits(dir);
  if (edits.length) return { state: "edited", say: `${ref.name} moved, but ${editsReason(ref, dir, edits)}.` };
  const fetched = await git(dir, "fetch", "-q", "--no-tags", repo, head);
  if (!fetched.ok) return { state: "failed", say: `could not fetch ${branch} from ${ref.repo}: ${fetched.stderr}` };
  const tip = (await git(dir, "rev-parse", "FETCH_HEAD")).stdout;
  if (!(await git(dir, "merge-base", "--is-ancestor", from, tip)).ok) return rewritten(tip);
  const moved = await git(dir, "checkout", "-q", "--detach", tip);
  if (!moved.ok) return { state: "failed", say: `could not check out ${tip.slice(0, 12)} of ${ref.name}: ${moved.stderr}` };
  const loaded = await loadClean(ref, dir, loadLimitMs);
  if ("error" in loaded) {
    await git(dir, "checkout", "-q", "--detach", from);
    return { state: "failed", say: `${branch} of ${ref.repo} at ${tip.slice(0, 12)} does not load: ${loaded.error}` };
  }
  await saveGood(dir, { repo, ref: ref.ref, commit: tip, fetchedRef: head });
  return { state: "moved", commit: tip, source: { ref, dir, packs: loaded.packs } };
}

export async function cachedSource(ref: SourceRef, cacheRoot: string, clock: Clock = realClock): Promise<FetchedSource> {
  const root = cacheDir(ref, cacheRoot);
  if (typeof root !== "string") return { ref, error: root.error };
  const dir = await checkoutDir(ref, root);
  if (!existsSync(join(dir, ".git"))) return { ref, error: "never fetched; run hedge apply" };
  const lock = await waitLock(cacheLock(cacheRoot, ref.name), clock.sleep, cacheWaitMs);
  if (!lock) return { ref, error: `another Hedge run kept working in ${dir} for over ${cacheWaitMs / 60_000} minutes` };
  try {
    const good = await lastGood(dir);
    const head = await headCommit(dir);
    if (!trusted(good, ref, repoUrl(ref.repo)) || !head || good.commit.toLowerCase() !== head) return { ref, error: `the cached checkout is not ${shown(ref)}; run hedge apply` };
    const edits = await localEdits(dir);
    if (edits.length) return { ref, error: editsReason(ref, dir, edits), todo: true };
    return { ref, dir, packs: await loadPacks(dir) };
  } finally {
    lock.release();
  }
}

async function hasPackTs(dir: string) {
  const packs = await readdir(join(dir, "packs")).catch(() => [] as string[]);
  return packs.some((name) => existsSync(join(dir, "packs", name, "pack.ts")));
}

async function loadsElsewhere(dir: string, limitMs: number): Promise<string | undefined> {
  const started = performance.now();
  const child = Bun.spawn(bunScript(join(import.meta.dir, "load-source.ts"), dir), { env: process.env, stdout: "ignore", stderr: "pipe", timeout: limitMs, killSignal: "SIGKILL" });
  const stderr = readUntilQuiet(child.stderr);
  const code = await child.exited;
  if (code === 0) return undefined;
  if (performance.now() - started >= limitMs) return `the packs did not finish loading within ${limitMs / 1000} seconds`;
  const lastLine = (await stderr()).trim().split("\n").at(-1);
  const how = child.signalCode ? `stop on ${child.signalCode}` : `exit ${code}`;
  return [`the packs ${how} as they load`, lastLine].filter(Boolean).join(": ");
}

const drainMs = 100;

function readUntilQuiet(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value, { stream: true });
  })().catch(() => {});
  return async () => {
    const drained = await Promise.race([done.then(() => true), Bun.sleep(drainMs).then(() => false)]);
    if (!drained) await reader.cancel().catch(() => {});
    return text;
  };
}

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { checkParents } from "../files/install.ts";
import { waitLock } from "../lock.ts";
import { withoutRepoEnv } from "../repo-env.ts";
import { isFullCommitSha, readNoFollow, repoHash, sourceLimits, validateRemoteRepo, validateTreeEntries, validateTreeLayout, type FileMode, type SourceFile, type TreeEntry } from "./source-policy.ts";

export type FetchedFile = SourceFile & { sha256: string };
export type QuarantinedSource = { outcome: "fetched"; bareDir: string; repoKey: string; url: string; commitSha: string; entries: FetchedFile[]; cleanup(): Promise<void> };
export type QuarantineResult = QuarantinedSource | { outcome: "refused"; reasons: string[] } | { outcome: "failed"; error: string };
export type FetchOptions = { env?: Record<string, string | undefined>; timeoutMs?: number };
export type StageOptions = { sleep?: (ms: number) => Promise<void>; waitMs?: number };
export type Verified = { ok: true; dir: string } | { ok: false; reason: string };

type ManifestFile = { path: string; mode: FileMode; size: number; sha256: string };
type StageManifest = { version: 1; repoKey: string; commitSha: string; files: ManifestFile[] };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function verifiedSourceDir(cacheRoot: string, repoKey: string, commitSha: string) {
  return join(resolve(cacheRoot), ".verified", repoHash(repoKey), commitSha.toLowerCase());
}

export function verifiedManifestPath(cacheRoot: string, repoKey: string, commitSha: string) {
  return `${verifiedSourceDir(cacheRoot, repoKey, commitSha)}.manifest.json`;
}

const passedEnv = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];

function quarantineEnv(base: Env) {
  const passed = Object.fromEntries(passedEnv.flatMap((name) => (base[name] === undefined ? [] : [[name, base[name]]])));
  return {
    ...withoutRepoEnv(passed),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "true",
    SSH_ASKPASS: "true",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "https:ssh",
    GIT_NO_LAZY_FETCH: "1",
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
}

const quarantineConfig = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.file.allow=never", "filter.lfs.smudge=", "filter.lfs.process=", "gc.auto=0", "maintenance.auto=false"].flatMap((setting) => ["-c", setting]);

type Git = (...args: string[]) => Promise<Uint8Array>;
type Env = Record<string, string | undefined>;

async function runGit(dir: string, env: Env, timeoutMs: number, args: string[]) {
  const child = Bun.spawn(["git", ...quarantineConfig, "-C", dir, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env, timeout: timeoutMs });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).bytes(), new Response(child.stderr).text()]);
  if (child.signalCode) throw new Error(`git ${args[0]} timed out after ${timeoutMs / 1000} seconds`);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim().split("\n").at(-1) ?? ""}`);
  return { stdout, stderr };
}

function quarantinedGit(dir: string, env: Env, timeoutMs: number): Git {
  return async (...args) => (await runGit(dir, env, timeoutMs, args)).stdout;
}

const refName = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const isRefName = (ref: string) => refName.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".lock");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const receivedPacket = /packet:\s+(?:git|ls-remote)< (.*)$/;
const filterCapability = /(?:^|[^A-Za-z0-9_/.-])filter(?:[\s=]|$)/;

async function advertisement(dir: string, env: Env, timeoutMs: number, url: string, ref: string) {
  const { stdout, stderr } = await runGit(dir, { ...env, GIT_TRACE_PACKET: "1" }, timeoutMs, ["ls-remote", "--", url, ref, `${ref}^{}`]);
  const refs = new Map(text(stdout).split("\n").filter(Boolean).map((line) => {
    const [sha, name] = line.split("\t");
    return [name!, sha!.toLowerCase()] as const;
  }));
  const filters = stderr.split("\n").some((line) => filterCapability.test(line.match(receivedPacket)?.[1] ?? ""));
  return { refs, filters };
}

function resolveRef(refs: Map<string, string>, ref: string) {
  const candidates = ref === "HEAD" || ref.startsWith("refs/") ? [`${ref}^{}`, ref] : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];
  const found = candidates.map((name) => refs.get(name)).find((sha) => sha !== undefined);
  if (!found || !isFullCommitSha(found)) throw new Error(`the remote has no ref ${ref}`);
  return found;
}

type ListedEntry = TreeEntry & { oid: string };

function parseTree(bytes: Uint8Array): { entries: ListedEntry[]; problems: string[] } {
  const entries: ListedEntry[] = [];
  const problems: string[] = [];
  const pathText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let start = 0;
  for (let end = bytes.indexOf(0, start); end >= 0; start = end + 1, end = bytes.indexOf(0, start)) {
    const record = bytes.subarray(start, end);
    const tab = record.indexOf(9);
    if (tab < 0) throw new Error("git ls-tree printed a line without a path");
    const [mode, , oid, size] = text(record.subarray(0, tab)).trim().split(/ +/);
    try {
      entries.push({ path: pathText.decode(record.subarray(tab + 1)), mode: mode!, oid: oid!, size: size === "-" ? Number.NaN : Number(size) });
    } catch {
      problems.push(`the object ${oid} has a path that is not UTF-8`);
    }
  }
  return { entries, problems };
}

const fetchFlags = ["fetch", "-q", "--depth", "1", "--no-tags"];

async function fetchedBlobsOrRefusal(git: Git, url: string, commitSha: string): Promise<{ entries: ListedEntry[] } | { refused: string[] }> {
  await git(...fetchFlags, "--filter=blob:none", "--", url, commitSha);
  if (text(await git("rev-parse", "--verify", `${commitSha}^{commit}`)).trim() !== commitSha) throw new Error(`${commitSha} is not a commit`);
  const layout = parseTree(await git("ls-tree", "-r", "-z", commitSha));
  const layoutProblems = [...layout.problems, ...validateTreeLayout(layout.entries)];
  if (layoutProblems.length) return { refused: layoutProblems };
  await git(...fetchFlags, `--filter=blob:limit=${sourceLimits.imageBytes + 1}`, "--", url, commitSha);
  const missing = new Set(text(await git("rev-list", "--objects", "--missing=print", commitSha)).split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1).trim()));
  const oversized = layout.entries.filter((entry) => missing.has(entry.oid)).map((entry) => `${entry.path} is over the 512 KB fetch limit`);
  if (oversized.length) return { refused: oversized };
  const listed = parseTree(await git("ls-tree", "-r", "-l", "-z", commitSha));
  const problems = [...listed.problems, ...validateTreeEntries(listed.entries)];
  return problems.length ? { refused: problems } : { entries: listed.entries };
}

export async function quarantinedFetch(repo: string, ref: string | undefined, tempRoot: string, options: FetchOptions = {}): Promise<QuarantineResult> {
  const remote = validateRemoteRepo(repo);
  if (!remote.ok) return { outcome: "refused", reasons: [remote.reason] };
  const wanted = ref ?? "HEAD";
  if (!isFullCommitSha(wanted) && !isRefName(wanted)) return { outcome: "refused", reasons: [`${JSON.stringify(wanted)} is not a commit SHA or a ref name`] };
  await mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const quarantine = await mkdtemp(join(tempRoot, "hedge-quarantine-"));
  const cleanup = () => rm(quarantine, { recursive: true, force: true });
  try {
    await chmod(quarantine, 0o700);
    const env = quarantineEnv(options.env ?? Bun.env);
    const timeoutMs = options.timeoutMs ?? 120_000;
    await mkdir(join(quarantine, "resolve.git"), { mode: 0o700 });
    await mkdir(join(quarantine, "source.git"), { mode: 0o700 });
    await quarantinedGit(join(quarantine, "resolve.git"), env, timeoutMs)("init", "-q", "--bare");
    const advertised = await advertisement(join(quarantine, "resolve.git"), env, timeoutMs, remote.url, isFullCommitSha(wanted) ? "HEAD" : wanted);
    if (!advertised.filters) throw new Error(`${remote.url} does not offer partial fetches, so Hedge cannot bound what it downloads`);
    const commitSha = isFullCommitSha(wanted) ? wanted.toLowerCase() : resolveRef(advertised.refs, wanted);
    const bareDir = join(quarantine, "source.git");
    const git = quarantinedGit(bareDir, env, timeoutMs);
    await git("init", "-q", "--bare", `--object-format=${commitSha.length === 64 ? "sha256" : "sha1"}`);
    const listed = await fetchedBlobsOrRefusal(git, remote.url, commitSha);
    if ("refused" in listed) {
      await cleanup();
      return { outcome: "refused", reasons: listed.refused };
    }
    const entries: FetchedFile[] = [];
    for (const entry of listed.entries) {
      const bytes = await git("cat-file", "blob", entry.oid);
      if (bytes.length !== entry.size) throw new Error(`${entry.path} does not match its listed size`);
      entries.push({ path: entry.path, mode: entry.mode as FileMode, bytes, sha256: sha256(bytes) });
    }
    return { outcome: "fetched", bareDir, repoKey: remote.repoKey, url: remote.url, commitSha, entries, cleanup };
  } catch (error) {
    await cleanup();
    return { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

const exists = async (path: string) => (await lstat(path).catch(() => undefined)) !== undefined;
const modeBits = (mode: FileMode) => (mode === "100755" ? 0o755 : 0o644);

function homeRelative(home: string, path: string) {
  return relative(resolve(home), path);
}

async function writeExclusive(path: string, bytes: Uint8Array, mode: number) {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

export async function materializeVerifiedSource(home: string, cacheRoot: string, repoKey: string, commitSha: string, files: ReadonlyArray<SourceFile>, options: StageOptions = {}): Promise<string> {
  if (!isFullCommitSha(commitSha)) throw new Error(`${commitSha} is not a full commit SHA`);
  const problems = validateTreeEntries(files.map((file) => ({ path: file.path, mode: file.mode, size: file.bytes.length })));
  if (problems.length) throw new Error(`the source tree is not safe to write: ${problems.join("; ")}`);
  const dir = verifiedSourceDir(cacheRoot, repoKey, commitSha);
  const parent = dirname(dir);
  await checkParents(home, homeRelative(home, dir));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkParents(home, homeRelative(home, dir));
  const lock = await waitLock(`${parent}.lock`, options.sleep ?? Bun.sleep, options.waitMs ?? 10 * 60_000);
  if (!lock) throw new Error(`another Hedge run kept ${parent}.lock for too long`);
  try {
    if (await exists(dir)) {
      const verified = await verifyMaterializedSource(home, cacheRoot, repoKey, commitSha);
      if (!verified.ok) throw new Error(`the verified copy of ${commitSha} is damaged: ${verified.reason}`);
      return dir;
    }
    const staging = join(parent, `.staging-${randomUUID()}`);
    const manifestTemp = `${verifiedManifestPath(cacheRoot, repoKey, commitSha)}.${randomUUID()}.tmp`;
    await mkdir(staging, { mode: 0o700 });
    try {
      const written: ManifestFile[] = [];
      for (const file of [...files].sort((one, other) => (one.path < other.path ? -1 : 1))) {
        const path = join(staging, file.path);
        await mkdir(dirname(path), { recursive: true, mode: 0o755 });
        await writeExclusive(path, file.bytes, modeBits(file.mode));
        const digest = sha256(await readNoFollow(path, file.bytes.length));
        if (digest !== sha256(file.bytes)) throw new Error(`${file.path} changed while Hedge wrote it`);
        written.push({ path: file.path, mode: file.mode, size: file.bytes.length, sha256: digest });
      }
      const manifest: StageManifest = { version: 1, repoKey, commitSha: commitSha.toLowerCase(), files: written };
      await writeExclusive(manifestTemp, new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n"), 0o600);
      await rename(manifestTemp, verifiedManifestPath(cacheRoot, repoKey, commitSha));
      await rename(staging, dir);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      await rm(manifestTemp, { force: true });
      throw error;
    }
    return dir;
  } finally {
    lock.release();
  }
}

function readManifest(raw: unknown, repoKey: string, commitSha: string): StageManifest {
  const manifest = raw as Partial<StageManifest> | null;
  const fileShape = (file: Partial<ManifestFile>) => typeof file?.path === "string" && (file.mode === "100644" || file.mode === "100755") && Number.isInteger(file.size) && typeof file.sha256 === "string";
  if (manifest?.version !== 1 || manifest.repoKey !== repoKey || manifest.commitSha !== commitSha || !Array.isArray(manifest.files) || !manifest.files.every(fileShape)) throw new Error("its manifest does not describe this commit");
  const problems = validateTreeEntries(manifest.files);
  if (problems.length) throw new Error(`its manifest lists unsafe files: ${problems.join("; ")}`);
  return manifest as StageManifest;
}

async function listTree(root: string, relativePath = "", found = new Map<string, { mode: number; size: number }>()) {
  for (const name of await readdir(relativePath ? join(root, relativePath) : root)) {
    const path = relativePath ? `${relativePath}/${name}` : name;
    const info = await lstat(join(root, path));
    if (info.isSymbolicLink()) throw new Error(`${path} is a symbolic link`);
    if (info.isDirectory()) await listTree(root, path, found);
    else if (info.isFile()) found.set(path, { mode: info.mode, size: info.size });
    else throw new Error(`${path} is not a regular file`);
  }
  return found;
}

export async function verifyMaterializedSource(home: string, cacheRoot: string, repoKey: string, commitSha: string): Promise<Verified> {
  const dir = verifiedSourceDir(cacheRoot, repoKey, commitSha);
  try {
    await checkParents(home, homeRelative(home, dir));
    const info = await lstat(dir).catch(() => undefined);
    if (!info) throw new Error(`${dir} is missing`);
    if (!info.isDirectory()) throw new Error(`${dir} is not a real directory`);
    const manifest = readManifest(JSON.parse(text(await readNoFollow(verifiedManifestPath(cacheRoot, repoKey, commitSha)))), repoKey, commitSha.toLowerCase());
    const found = await listTree(dir);
    const expected = new Set(manifest.files.map((file) => file.path));
    const extra = [...found.keys()].filter((path) => !expected.has(path)).sort();
    if (extra.length) throw new Error(`it holds files the commit does not: ${extra.join(", ")}`);
    for (const file of manifest.files) {
      const actual = found.get(file.path);
      if (!actual) throw new Error(`${file.path} is missing`);
      if ((actual.mode & 0o111) !== 0 !== (file.mode === "100755")) throw new Error(`${file.path} has the wrong executable bit`);
      if (actual.size !== file.size || sha256(await readNoFollow(join(dir, file.path), actual.size)) !== file.sha256) throw new Error(`${file.path} differs from the commit`);
    }
    return { ok: true, dir };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

const diffLineLimit = 2000;
const diffCellLimit = 4_000_000;
const hidden = /[\u0000-\u0008\u000b-\u001f\u007f؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const visible = (line: string) => line.replace(hidden, (char) => `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);

function textOf(bytes: Uint8Array) {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function lineDiff(before: string[], after: string[]): string[] | undefined {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  const old = before.slice(start, before.length - end);
  const next = after.slice(start, after.length - end);
  if ((old.length + 1) * (next.length + 1) > diffCellLimit) return undefined;
  const width = next.length + 1;
  const common = new Uint32Array((old.length + 1) * width);
  for (let row = old.length - 1; row >= 0; row--) {
    for (let column = next.length - 1; column >= 0; column--) {
      common[row * width + column] = old[row] === next[column] ? common[(row + 1) * width + column + 1]! + 1 : Math.max(common[(row + 1) * width + column]!, common[row * width + column + 1]!);
    }
  }
  const lines: string[] = [];
  let row = 0;
  let column = 0;
  while (row < old.length || column < next.length) {
    if (row < old.length && column < next.length && old[row] === next[column]) {
      row += 1;
      column += 1;
    } else if (row < old.length && (column === next.length || common[(row + 1) * width + column]! >= common[row * width + column + 1]!)) lines.push(`-${visible(old[row++]!)}`);
    else lines.push(`+${visible(next[column++]!)}`);
  }
  return lines;
}

export function diffSourceFiles(previous: ReadonlyArray<SourceFile>, next: ReadonlyArray<SourceFile>): string {
  const before = new Map(previous.map((file) => [file.path, file]));
  const after = new Map(next.map((file) => [file.path, file]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const lines: string[] = [];
  for (const path of paths) {
    const old = before.get(path);
    const now = after.get(path);
    const shown = visible(path);
    if (!old) lines.push(`added ${shown}`);
    else if (!now) lines.push(`removed ${shown}`);
    else {
      if (old.mode !== now.mode) lines.push(`mode ${shown} ${old.mode} -> ${now.mode}`);
      if (sha256(old.bytes) === sha256(now.bytes)) continue;
      const oldText = textOf(old.bytes);
      const nowText = textOf(now.bytes);
      const changed = oldText === undefined || nowText === undefined ? undefined : lineDiff(oldText.split("\n"), nowText.split("\n"));
      lines.push(changed ? `changed ${shown}` : `changed ${shown} (no line diff)`);
      for (const line of changed ?? []) lines.push(`  ${line}`);
    }
  }
  const kept = lines.slice(0, diffLineLimit);
  if (lines.length > diffLineLimit) kept.push(`... ${lines.length - diffLineLimit} more lines`);
  return kept.join("\n");
}

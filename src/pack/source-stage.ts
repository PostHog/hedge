import { createHash, randomUUID } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, opendir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { checkParents } from "../files/install.ts";
import { waitLock } from "../lock.ts";
import { promptlessGitEnv } from "../repo-env.ts";
import { inspectedEntries, isFullCommitSha, readNoFollow, repoHash, sourceLimits, validateRemoteRepo, validateTreeEntries, validateTreeLayout, type FileMode, type SourceFile, type TreeEntry } from "./source-policy.ts";

export type FetchedFile = SourceFile & { sha256: string };
export type QuarantinedSource = { outcome: "fetched"; bareDir: string; repoKey: string; url: string; commitSha: string; entries: FetchedFile[]; cleanup(): Promise<void> };
export type QuarantineResult = QuarantinedSource | { outcome: "refused"; reasons: string[] } | { outcome: "failed"; error: string };
export type FetchClock = { after: (ms: number, fire: () => void) => () => void };
export type FetchOptions = { env?: Record<string, string | undefined>; timeoutMs?: number; clock?: FetchClock };
export type StageOptions = { sleep?: (ms: number) => Promise<void>; waitMs?: number };
export type Verified = { ok: true; dir: string; treeDigest: string } | { ok: false; reason: string };

type ManifestFile = { path: string; mode: FileMode; size: number; sha256: string };
type StageManifest = { version: 1; repoKey: string; commitSha: string; files: ManifestFile[] };

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const listedDigest = (files: ReadonlyArray<{ path: string; mode: string; sha256: string }>) =>
  sha256(JSON.stringify([...files].sort((one, other) => (one.path < other.path ? -1 : 1)).map((file) => [file.path, file.mode, file.sha256])));

export const treeDigest = (files: ReadonlyArray<SourceFile>) => listedDigest(files.map((file) => ({ path: file.path, mode: file.mode, sha256: sha256(file.bytes) })));

export function verifiedSourceDir(cacheRoot: string, repoKey: string, commitSha: string) {
  return join(resolve(cacheRoot), ".verified", repoHash(repoKey), commitSha.toLowerCase());
}

export function verifiedManifestPath(cacheRoot: string, repoKey: string, commitSha: string) {
  return `${verifiedSourceDir(cacheRoot, repoKey, commitSha)}.manifest.json`;
}

const passedEnv = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];

function quarantineEnv(base: Env, credential: Credential | undefined) {
  const passed = Object.fromEntries(passedEnv.flatMap((name) => (base[name] === undefined ? [] : [[name, base[name]]])));
  return {
    ...promptlessGitEnv(passed),
    ...(credential ? { HEDGE_SOURCE_USERNAME: credential.username, HEDGE_SOURCE_PASSWORD: credential.password } : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "https:ssh",
    GIT_NO_LAZY_FETCH: "1",
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
  };
}

const quarantineConfig = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "protocol.file.allow=never", "filter.lfs.smudge=", "filter.lfs.process=", "gc.auto=0", "maintenance.auto=false"].flatMap((setting) => ["-c", setting]);

type Git = (args: string[], maxStdoutBytes: number) => Promise<Uint8Array>;
type Env = Record<string, string | undefined>;

const maxListingBytes = 256 * 1024;
const maxTraceBytes = 2 * 1024 * 1024;
const maxTreePackBytes = 2 * 1024 * 1024;
const maxBlobPackBytes = 8 * 1024 * 1024;
const maxCommitBytes = 64 * 1024;
const maxMetadataBytes = 2 * 1024 * 1024;
const maxFetchMemoryKiB = 384 * 1024;
const maxControlBytes = 64 * 1024;
const fetchMemoryConfig = [
  "fetch.unpackLimit=1",
  "core.bigFileThreshold=512k",
  "pack.threads=1",
  "pack.deltaCacheSize=16m",
  "pack.windowMemory=16m",
  "core.packedGitLimit=32m",
  "core.deltaBaseCacheLimit=16m",
].flatMap((setting) => ["-c", setting]);

class RefusalError extends Error {}
class StoppedError extends Error {}

function killProcess(child: ReturnType<typeof Bun.spawn>) {
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  try { child.kill("SIGKILL"); } catch {}
}

async function readBoundedBytes(stream: ReadableStream<Uint8Array>, maxBytes: number, onOverflow: () => void): Promise<Uint8Array | undefined> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      total += value.byteLength;
      if (total > maxBytes) {
        onOverflow();
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

const receivedPacket = /packet:\s+[A-Za-z0-9_-]+< (.*)$/;
const filterCapability = /(?:^|[^A-Za-z0-9_/.-])filter(?:[\s=]|$)/;
const packetLine = /packet:\s+[A-Za-z0-9_-]+[<>] /;

type TraceResult = { sawFilter: boolean; filterRejected: boolean; overflow: boolean; sizeExceeded: boolean; memoryExceeded: boolean; lastError: string };

async function readPacketTrace(stream: ReadableStream<Uint8Array>, maxBytes: number, requireFilter: boolean, onStop: () => void): Promise<TraceResult> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let pending = "";
  let sawCapability = false;
  let sawFilter = false;
  let filterRejected = false;
  let sizeExceeded = false;
  let memoryExceeded = false;
  const errorLines: string[] = [];
  const lastError = () => errorLines.join(" ").slice(-512);
  const handleLine = (line: string) => {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) return;
    if (requireFilter && /filtering not recognized by server/i.test(trimmed)) {
      filterRejected = true;
      onStop();
      return;
    }
    const packet = trimmed.match(receivedPacket)?.[1];
    if (packet !== undefined) {
      if (packet.startsWith("# service=")) return;
      if (packet === "0000") {
        if (requireFilter && sawCapability && !sawFilter) {
          filterRejected = true;
          onStop();
        }
        return;
      }
      if (packet !== "0001" && packet !== "0002") sawCapability = true;
      if (filterCapability.test(packet)) sawFilter = true;
      return;
    }
    if (!packetLine.test(trimmed)) {
      if (/file too large|efbig|signal 25|sigxfsz/i.test(trimmed)) sizeExceeded = true;
      if (/out of memory|cannot allocate|malloc failed|mmap failed|bad_alloc/i.test(trimmed)) memoryExceeded = true;
      errorLines.push(trimmed.slice(0, 512));
      if (errorLines.length > 4) errorLines.shift();
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        handleLine(pending + decoder.decode());
        return { sawFilter, filterRejected, overflow: false, sizeExceeded, memoryExceeded, lastError: lastError() };
      }
      total += value.byteLength;
      if (total > maxBytes) {
        onStop();
        await reader.cancel().catch(() => undefined);
        return { sawFilter, filterRejected, overflow: true, sizeExceeded, memoryExceeded, lastError: lastError() };
      }
      pending += decoder.decode(value, { stream: true });
      for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
        handleLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (filterRejected) {
          await reader.cancel().catch(() => undefined);
          return { sawFilter, filterRejected, overflow: false, sizeExceeded, memoryExceeded, lastError: lastError() };
        }
      }
      if (pending.length > 16 * 1024) {
        handleLine(pending);
        pending = "";
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function objectStoreBytes(dir: string): Promise<number> {
  let total = 0;
  const walk = async (folder: string) => {
    const items = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const path = join(folder, item.name);
      if (item.isDirectory()) await walk(path);
      else if (item.isFile()) total += (await lstat(path)).size;
    }
  };
  await walk(join(dir, "objects"));
  return total;
}

function limitedArgv(gitArgv: string[], maxFileBytes: number) {
  const blocks = String(Math.ceil(maxFileBytes / 512));
  if (process.platform === "linux") {
    return ["sh", "-c", 'trap "" XFSZ && ulimit -f "$1" && ulimit -v "$2" && shift 2 && exec "$@"', "sh", blocks, String(maxFetchMemoryKiB), ...gitArgv];
  }
  return ["sh", "-c", 'trap "" XFSZ && ulimit -f "$1" && shift && exec "$@"', "sh", blocks, ...gitArgv];
}

const realClock: FetchClock = {
  after(ms, fire) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

type RunContext = { env: Env; transportConfig: string[]; timeoutMs: number; clock: FetchClock; onInterrupt: () => void; credentialFor?: string };

async function runGit(dir: string, ctx: RunContext, args: string[], maxStdoutBytes: number, trace = false, requireFilter = false, maxFileBytes?: number) {
  const gitArgv = ["git", ...quarantineConfig, ...ctx.transportConfig, ...(maxFileBytes ? fetchMemoryConfig : []), "-C", dir, ...args];
  return await runBounded(maxFileBytes ? limitedArgv(gitArgv, maxFileBytes) : gitArgv, ctx, args[0]!, maxStdoutBytes, { trace, requireFilter, maxFileBytes });
}

type RunOptions = { trace?: boolean; requireFilter?: boolean; maxFileBytes?: number; input?: string; cwd?: string };

async function runBounded(argv: string[], ctx: RunContext, command: string, maxStdoutBytes: number, { trace = false, requireFilter = false, maxFileBytes, input, cwd }: RunOptions) {
  const childEnv = trace ? { ...ctx.env, GIT_TRACE_PACKET: "1" } : ctx.env;
  let settled = false;
  let timedOut = false;
  let interrupted: NodeJS.Signals | undefined;
  let stdoutOverflow = false;
  const stop = () => {
    if (settled) return;
    settled = true;
    killProcess(child);
  };
  let resolveStop = (_why: "timeout" | "interrupted") => {};
  const stopped = new Promise<"timeout" | "interrupted">((resolve) => {
    resolveStop = resolve;
  });
  const onSignal = (sig: NodeJS.Signals) => {
    interrupted = sig;
    stop();
    ctx.onInterrupt();
    detachSignals();
    resolveStop("interrupted");
    if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  const detachSignals = () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("exit", stop);
  };
  process.prependListener("SIGINT", onSigint);
  process.prependListener("SIGTERM", onSigterm);
  process.on("exit", stop);
  // Attached before the spawn: a signal in between would end Hedge and leave the child running.
  const child = (() => {
    try {
      return Bun.spawn(argv, { stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", env: childEnv, detached: true, ...(cwd ? { cwd } : {}) });
    } catch (error) {
      detachSignals();
      throw error;
    }
  })();
  const cancelTimer = ctx.clock.after(ctx.timeoutMs, () => {
    timedOut = true;
    stop();
    resolveStop("timeout");
  });
  const finished = Promise.all([
    child.exited,
    readBoundedBytes(child.stdout, maxStdoutBytes, () => {
      stdoutOverflow = true;
      stop();
    }),
    readPacketTrace(child.stderr, trace ? maxTraceBytes : maxListingBytes, requireFilter, stop),
  ]).then((outcome) => {
    settled = true;
    return outcome;
  });
  let outcome: [number, Uint8Array | undefined, TraceResult] | "timeout" | "interrupted";
  try {
    outcome = await Promise.race([finished, stopped]);
  } finally {
    cancelTimer();
    detachSignals();
    if (timedOut || interrupted) void finished.catch(() => undefined);
  }
  if (interrupted || outcome === "interrupted") throw new StoppedError(`git ${command} was interrupted by ${interrupted ?? "signal"}`);
  if (outcome === "timeout" || timedOut) throw new StoppedError(`git ${command} timed out after ${ctx.timeoutMs / 1000} seconds`);
  const [code, stdout, stderr] = outcome;
  if (stderr.filterRejected) throw new Error(`git ${command} does not offer partial fetches, so Hedge cannot bound what it downloads`);
  if (stdoutOverflow || stdout === undefined) throw new RefusalError(`git ${command} output exceeded the ${Math.round(maxStdoutBytes / 1024)} KB limit`);
  if (stderr.overflow) throw new RefusalError(`git ${command} trace exceeded the ${Math.round(maxTraceBytes / (1024 * 1024))} MB limit`);
  if (child.signalCode || code !== 0) {
    if (maxFileBytes && (child.signalCode === "SIGXFSZ" || stderr.sizeExceeded)) {
      throw new RefusalError(`git ${command} exceeded the ${Math.round(maxFileBytes / (1024 * 1024))} MB transfer limit`);
    }
    if (maxFileBytes && stderr.memoryExceeded) {
      throw new RefusalError(`git ${command} exceeded the ${Math.round(maxFetchMemoryKiB / 1024)} MB memory limit`);
    }
    if (child.signalCode) throw new Error(`git ${command} ended with signal ${child.signalCode}`);
    if (ctx.credentialFor) throw new Error(`git ${command} failed. Hedge hides git's message because it sent your credential for ${ctx.credentialFor}.`);
    throw new Error(`git ${command} failed: ${stderr.lastError}`);
  }
  if (requireFilter && !stderr.sawFilter) throw new Error(`git ${command} does not offer partial fetches, so Hedge cannot bound what it downloads`);
  return { stdout, sawFilter: stderr.sawFilter };
}

function quarantinedGit(dir: string, ctx: RunContext): Git {
  const { HEDGE_SOURCE_USERNAME: _username, HEDGE_SOURCE_PASSWORD: _password, ...withoutCredential } = ctx.env;
  const { credentialFor: _sentTo, ...local } = ctx;
  const offline: RunContext = { ...local, transportConfig: [], env: { ...withoutCredential, GIT_ALLOW_PROTOCOL: "", GIT_SSH_COMMAND: "false" } };
  return async (args, maxStdoutBytes) => (await runGit(dir, offline, args, maxStdoutBytes)).stdout;
}

const refName = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const isRefName = (ref: string) => refName.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".lock");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function advertisement(dir: string, ctx: RunContext, url: string, ref: string) {
  const { stdout, sawFilter } = await runGit(dir, ctx, ["ls-remote", "--", url, ref, `${ref}^{}`], maxListingBytes, true);
  const refs = new Map(text(stdout).split("\n").filter(Boolean).map((line) => {
    const [sha, name] = line.split("\t");
    return [name!, sha!.toLowerCase()] as const;
  }));
  return { refs, filters: sawFilter };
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

function parseInspectedTree(bytes: Uint8Array) {
  const tree = parseTree(bytes);
  return { entries: inspectedEntries(tree.entries), problems: tree.problems };
}

const fetchFlags = ["fetch", "-q", "--depth", "1", "--no-tags"];

async function boundedFetch(dir: string, ctx: RunContext, filter: string, url: string, commitSha: string, maxFileBytes: number, maxStoreBytes: number) {
  await runGit(dir, ctx, [...fetchFlags, filter, "--", url, commitSha], maxControlBytes, true, true, maxFileBytes);
  if (await objectStoreBytes(dir) > maxStoreBytes) {
    throw new RefusalError(`fetched data exceeded the ${Math.round(maxStoreBytes / (1024 * 1024))} MB limit`);
  }
}

async function checkMetadataSizes(git: Git, commitSha: string) {
  const commitSize = Number(text(await git(["cat-file", "-s", commitSha], maxControlBytes)).trim());
  if (!Number.isFinite(commitSize) || commitSize > maxCommitBytes) {
    throw new RefusalError(`commit metadata is over the ${Math.round(maxCommitBytes / 1024)} KB limit`);
  }
  const sizes = text(await git(["cat-file", "--batch-check=%(objectsize)", "--batch-all-objects"], maxListingBytes)).split("\n").filter(Boolean);
  let total = 0;
  for (const line of sizes) {
    const value = Number(line.trim());
    if (!Number.isFinite(value)) throw new Error("git cat-file reported a non-numeric object size");
    total += value;
    if (total > maxMetadataBytes) {
      throw new RefusalError(`uncompressed commit and tree metadata is over the ${Math.round(maxMetadataBytes / (1024 * 1024))} MB limit`);
    }
  }
}

async function fetchedBlobsOrRefusal(dir: string, ctx: RunContext, git: Git, url: string, commitSha: string): Promise<{ entries: ListedEntry[] } | { refused: string[] }> {
  await boundedFetch(dir, ctx, "--filter=blob:none", url, commitSha, maxTreePackBytes, maxTreePackBytes);
  if (text(await git(["rev-parse", "--verify", `${commitSha}^{commit}`], maxControlBytes)).trim() !== commitSha) throw new Error(`${commitSha} is not a commit`);
  await checkMetadataSizes(git, commitSha);
  const layout = parseInspectedTree(await git(["ls-tree", "-r", "-z", commitSha], maxListingBytes));
  const layoutProblems = [...layout.problems, ...validateTreeLayout(layout.entries)];
  if (layoutProblems.length) return { refused: layoutProblems };
  await boundedFetch(dir, ctx, `--filter=blob:limit=${sourceLimits.imageBytes + 1}`, url, commitSha, maxBlobPackBytes, maxTreePackBytes + maxBlobPackBytes);
  const missing = new Set(text(await git(["rev-list", "--objects", "--missing=print", commitSha], maxListingBytes)).split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1).trim()));
  const oversized = layout.entries.filter((entry) => missing.has(entry.oid)).map((entry) => `${entry.path} is over the 512 KB fetch limit`);
  if (oversized.length) return { refused: oversized };
  const listed = parseInspectedTree(await git(["ls-tree", "-r", "-l", "-z", commitSha], maxListingBytes));
  const problems = [...listed.problems, ...validateTreeEntries(listed.entries)];
  return problems.length ? { refused: problems } : { entries: listed.entries };
}

type Credential = { username: string; password: string };

const replayCredential = `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' "$HEDGE_SOURCE_USERNAME" "$HEDGE_SOURCE_PASSWORD"; }; f`;

async function userCredential(url: string, ctx: RunContext): Promise<Credential | undefined> {
  if (!url.startsWith("https://")) return undefined;
  const userCtx: RunContext = { ...ctx, env: { ...ctx.env, GIT_ASKPASS: "false" }, transportConfig: [] };
  const answer = await runBounded(["git", "credential", "fill"], userCtx, "credential", maxControlBytes, { input: `url=${url}\n\n`, cwd: "/" }).then(({ stdout }) => text(stdout), (error: unknown) => {
    if (error instanceof StoppedError) throw error;
    return "";
  });
  const filled = new Map(answer.split("\n").flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : [];
  }));
  const password = filled.get("password");
  return password === undefined ? undefined : { username: filled.get("username") ?? "", password };
}

export async function quarantinedFetch(repo: string, ref: string | undefined, tempRoot: string, options: FetchOptions = {}): Promise<QuarantineResult> {
  const remote = validateRemoteRepo(repo);
  if (!remote.ok) return { outcome: "refused", reasons: [remote.reason] };
  const wanted = ref ?? "HEAD";
  if (!isFullCommitSha(wanted) && !isRefName(wanted)) return { outcome: "refused", reasons: [`${JSON.stringify(wanted)} is not a commit SHA or a ref name`] };
  await mkdir(tempRoot, { recursive: true, mode: 0o700 });
  const quarantine = await mkdtemp(join(tempRoot, "hedge-quarantine-"));
  const cleanup = () => rm(quarantine, { recursive: true, force: true });
  const onInterrupt = () => {
    try { rmSync(quarantine, { recursive: true, force: true }); } catch {}
  };
  try {
    await chmod(quarantine, 0o700);
    const base = options.env ?? Bun.env;
    const timing = { timeoutMs: options.timeoutMs ?? 120_000, clock: options.clock ?? realClock, onInterrupt };
    const credential = await userCredential(remote.url, { ...timing, env: promptlessGitEnv(base), transportConfig: [] });
    const ctx: RunContext = { ...timing, env: quarantineEnv(base, credential), transportConfig: credential ? ["-c", `credential.${remote.url}.helper=${replayCredential}`] : [], ...(credential ? { credentialFor: remote.url } : {}) };
    await mkdir(join(quarantine, "resolve.git"), { mode: 0o700 });
    await mkdir(join(quarantine, "source.git"), { mode: 0o700 });
    await quarantinedGit(join(quarantine, "resolve.git"), ctx)(["init", "-q", "--bare"], maxControlBytes);
    const advertised = await advertisement(join(quarantine, "resolve.git"), ctx, remote.url, isFullCommitSha(wanted) ? "HEAD" : wanted);
    if (!advertised.filters) throw new Error(`${remote.url} does not offer partial fetches, so Hedge cannot bound what it downloads`);
    const commitSha = isFullCommitSha(wanted) ? wanted.toLowerCase() : resolveRef(advertised.refs, wanted);
    const bareDir = join(quarantine, "source.git");
    const git = quarantinedGit(bareDir, ctx);
    await git(["init", "-q", "--bare", `--object-format=${commitSha.length === 64 ? "sha256" : "sha1"}`], maxControlBytes);
    const listed = await fetchedBlobsOrRefusal(bareDir, ctx, git, remote.url, commitSha);
    if ("refused" in listed) {
      await cleanup();
      return { outcome: "refused", reasons: listed.refused };
    }
    const entries: FetchedFile[] = [];
    for (const entry of listed.entries) {
      const bytes = await git(["cat-file", "blob", entry.oid], sourceLimits.imageBytes);
      if (bytes.length !== entry.size) throw new Error(`${entry.path} does not match its listed size`);
      entries.push({ path: entry.path, mode: entry.mode as FileMode, bytes, sha256: sha256(bytes) });
    }
    return { outcome: "fetched", bareDir, repoKey: remote.repoKey, url: remote.url, commitSha, entries, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof RefusalError) return { outcome: "refused", reasons: [error.message] };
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

function expectedParents(files: ReadonlyArray<ManifestFile>) {
  const dirs = new Set<string>();
  for (const file of files) {
    for (let slash = file.path.indexOf("/"); slash >= 0; slash = file.path.indexOf("/", slash + 1)) {
      dirs.add(file.path.slice(0, slash));
    }
  }
  return dirs;
}

async function listTree(root: string, expectedFiles: ReadonlySet<string>, expectedDirs: ReadonlySet<string>, relativePath = "", found = new Map<string, { mode: number; size: number }>()) {
  const handle = await opendir(relativePath ? join(root, relativePath) : root);
  try {
    for await (const entry of handle) {
      const path = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) throw new Error(`${path} is a symbolic link`);
      if (info.isDirectory()) {
        if (!expectedDirs.has(path)) throw new Error(`it holds folders the commit does not: ${path}`);
        await listTree(root, expectedFiles, expectedDirs, path, found);
      } else if (info.isFile()) {
        if (!expectedFiles.has(path)) throw new Error(`it holds files the commit does not: ${path}`);
        found.set(path, { mode: info.mode, size: info.size });
      } else {
        throw new Error(`${path} is not a regular file`);
      }
    }
  } finally {
    await Promise.resolve(handle.close()).catch(() => undefined);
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
    const manifest = readManifest(JSON.parse(text(await readNoFollow(verifiedManifestPath(cacheRoot, repoKey, commitSha), undefined, maxListingBytes))), repoKey, commitSha.toLowerCase());
    const expected = new Set(manifest.files.map((file) => file.path));
    const found = await listTree(dir, expected, expectedParents(manifest.files));
    for (const file of manifest.files) {
      const actual = found.get(file.path);
      if (!actual) throw new Error(`${file.path} is missing`);
      if ((actual.mode & 0o111) !== 0 !== (file.mode === "100755")) throw new Error(`${file.path} has the wrong executable bit`);
      if (actual.size !== file.size || sha256(await readNoFollow(join(dir, file.path), actual.size)) !== file.sha256) throw new Error(`${file.path} differs from the commit`);
    }
    return { ok: true, dir, treeDigest: listedDigest(manifest.files) };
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

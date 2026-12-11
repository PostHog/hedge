import { mkdir, readFile, rename, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { stoppable } from "../../../src/adapters/run.ts";
import { waitLock } from "../../../src/lock.ts";
import { eventLines, parseEvents, type Env, type LedgerEvent } from "./decision-ledger.ts";

export const ledgerBranch = "hedge-decisions";
export const sharedFile = "decisions.jsonl";
const branchRef = `refs/heads/${ledgerBranch}`;
const freshFor = 30_000;
const staleAfter = 24 * 60 * 60_000;
const readDeadline = 5_000;
const writeDeadline = 15_000;
const queueWait = 5_000;

export class LedgerUnavailable extends Error {}

export type Run = { code: number; stdout: string; stderr: string };
export type Unfetched = { missing: boolean; why: string };
export type Shared = { shared: true } | { shared: false; why: string };
export type StoreContext = { home: string; env: Env; remote: string; machine: string; now?: () => Date; sleep?: (ms: number) => Promise<void>; notice?: (text: string) => void };

export const storeDir = (home: string) => join(home, ".local/state/hedge/decisions");

const repoVariables = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"]);

export async function run(command: string[], options: { env: Env; timeoutMs: number; input?: string; cwd?: string; signal?: AbortSignal }): Promise<Run> {
  const env = Object.fromEntries(Object.entries(options.env).filter(([name]) => !repoVariables.has(name)));
  const deadline = AbortSignal.any([AbortSignal.timeout(options.timeoutMs), ...(options.signal ? [options.signal] : [])]);
  try {
    const child = Bun.spawn(command, {
      cwd: options.cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } as Record<string, string>,
      stdin: options.input === undefined ? "ignore" : new Blob([options.input]), stdout: "pipe", stderr: "pipe", detached: true,
    });
    let stopped = false;
    const endGroup = () => {
      stopped = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    };
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const { code, stdout, stderr } = await stoppable(endGroup, child.exited, output, deadline);
    return stopped ? { code: 124, stdout, stderr: `${command[0]} ${command[1] === "-C" ? command[3] : command[1]} did not finish within ${Math.round(options.timeoutMs / 1000)} s` } : { code, stdout, stderr };
  } catch (error) {
    return { code: 127, stdout: "", stderr: (error as Error).message };
  }
}

const textLines = (text: string) => text.split("\n").filter((entry) => entry.trim() !== "");
const gitError = (text: string) => text.split("\n").map((entry) => entry.trim()).find((entry) => entry !== "" && !entry.startsWith("To ")) ?? "";
const joined = (base: string, added: string[]) => `${base}${base === "" || base.endsWith("\n") ? "" : "\n"}${added.map((entry) => `${entry}\n`).join("")}`;
const isEvent = (entry: string) => parseEvents(entry).length === 1;

export function ago(ms: number) {
  const [count, unit] = ms < 120_000 ? [Math.round(ms / 1000), "second"] : ms < 2 * 3600_000 ? [Math.round(ms / 60_000), "minute"] : [Math.floor(ms / 3600_000), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function ledgerRepo(context: StoreContext) {
  const now = context.now ?? (() => new Date());
  const repo = join(storeDir(context.home), "repo");
  const git = async (args: string[], timeoutMs = writeDeadline, input?: string) => {
    await mkdir(repo, { recursive: true, mode: 0o700 });
    if (args[0] !== "init" && !(await readFile(join(repo, "HEAD")).then(() => true, () => false))) await run(["git", "-C", repo, "init", "-q", "--bare"], { env: context.env, timeoutMs });
    return run(["git", "-C", repo, ...args], { env: context.env, timeoutMs, input });
  };
  const fetchedPath = join(storeDir(context.home), "fetched");

  async function fetch(timeoutMs: number): Promise<Unfetched | undefined> {
    const fetched = await git(["fetch", "--quiet", "--no-tags", context.remote, `+${branchRef}:${branchRef}`], timeoutMs);
    if (fetched.code === 0) return void (await writeFile(fetchedPath, now().toISOString()));
    if (/couldn't find remote ref/i.test(fetched.stderr)) return { missing: true, why: `${context.remote} has no ${ledgerBranch} branch yet: run hedge decision migrate on the hub` };
    return { missing: false, why: `could not fetch ${context.remote}: ${gitError(fetched.stderr)}` };
  }

  async function lastFetched() {
    const text = await readFile(fetchedPath, "utf8").catch(() => "");
    const time = Date.parse(text);
    return Number.isNaN(time) ? undefined : time;
  }

  async function snapshot(): Promise<{ parent?: string; text: string }> {
    const parsed = await git(["rev-parse", "--verify", "--quiet", branchRef], readDeadline);
    if (parsed.code === 1 && parsed.stdout.trim() === "") return { text: "" };
    if (parsed.code !== 0) throw new LedgerUnavailable(`The shared decision ledger cannot be read: git rev-parse failed: ${gitError(parsed.stderr)}`);
    const parent = parsed.stdout.trim();
    const blob = await git(["cat-file", "blob", `${parent}:${sharedFile}`], readDeadline);
    if (blob.code !== 0) throw new LedgerUnavailable(`The shared decision ledger cannot be read: git cat-file failed: ${gitError(blob.stderr)}`);
    return { parent, text: blob.stdout };
  }

  async function must(args: string[], timeoutMs: number, input?: string) {
    const result = await git(args, timeoutMs, input);
    if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${gitError(result.stderr || result.stdout)}`);
    return result.stdout.trim();
  }

  async function commit(blob: string, parent: string | undefined, message: string, timeoutMs: number) {
    const tree = await must(["mktree"], timeoutMs, `100644 blob ${blob}\t${sharedFile}\n`);
    const signs = (await git(["config", "--type=bool", "--get", "commit.gpgsign"], timeoutMs)).stdout.trim() === "true";
    return must(["commit-tree", tree, ...(parent ? ["-p", parent] : []), ...(signs ? ["-S"] : []), "-m", message], timeoutMs);
  }

  async function push(made: string, parent: string | undefined, timeoutMs: number) {
    const pushed = await git(["push", "--quiet", context.remote, `${made}:${branchRef}`], timeoutMs);
    if (pushed.code !== 0) return gitError(pushed.stderr);
    await git(["update-ref", branchRef, made, ...(parent ? [parent] : [])], timeoutMs);
    return undefined;
  }

  return { git, fetch, lastFetched, snapshot, must, commit, push };
}

export function gitLedger(context: StoreContext) {
  const now = context.now ?? (() => new Date());
  const sleep = context.sleep ?? Bun.sleep;
  const dir = storeDir(context.home);
  const pendingPath = join(dir, "pending.jsonl");
  const repo = ledgerRepo(context);

  async function queued<T>(work: () => Promise<T>) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const held = await waitLock(join(dir, "queue.lock"), sleep, queueWait);
    if (!held) throw new LedgerUnavailable(`Another Hedge command holds the decision queue in ${dir}. Run this again once it ends.`);
    try { return await work(); }
    finally { held.release(); }
  }

  const pendingText = () => readFile(pendingPath, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });

  async function confirm(snapshot: string[]) {
    const done = new Set(snapshot);
    await queued(async () => {
      const kept = textLines(await pendingText()).filter((entry) => !done.has(entry));
      const temporary = `${pendingPath}.${process.pid}`;
      await writeFile(temporary, kept.map((entry) => `${entry}\n`).join(""), { mode: 0o600 });
      await rename(temporary, pendingPath);
    });
  }

  async function share(snapshot: string[], until: number): Promise<Shared> {
    const left = () => Math.max(1, until - now().getTime());
    let why = "the deadline passed";
    for (let attempt = 0; attempt < 5 && now().getTime() < until; attempt++) {
      const failed = await repo.fetch(left());
      if (failed) return { shared: false, why: failed.why };
      try {
        const { parent, text: base } = await repo.snapshot();
        const present = new Set(textLines(base));
        const missing = [...new Set(snapshot.filter((entry) => isEvent(entry) && !present.has(entry)))];
        if (!missing.length) return await confirm(snapshot), { shared: true };
        const blob = await repo.must(["hash-object", "-w", "--stdin"], left(), joined(base, missing));
        const made = await repo.commit(blob, parent, `Share ${missing.length} decision ledger ${missing.length === 1 ? "line" : "lines"} from ${context.machine}`, left());
        const rejected = await repo.push(made, parent, left());
        if (!rejected) {
          const held = new Set(textLines((await repo.snapshot()).text));
          if (missing.every((entry) => held.has(entry))) return await confirm(snapshot), { shared: true };
          return { shared: false, why: "the push went through, but this machine's copy of the branch did not update, so its lines stay queued until the next sync" };
        }
        why = `GitHub refused the push: ${rejected}`;
      } catch (error) {
        return { shared: false, why: (error as Error).message };
      }
    }
    return { shared: false, why };
  }

  async function sync(deadlineMs = writeDeadline): Promise<Shared> {
    const until = now().getTime() + deadlineMs;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const held = await waitLock(join(dir, "sync.lock"), sleep, deadlineMs);
    if (!held) return { shared: false, why: "another sync of this machine did not end in time" };
    try { return await share(await queued(async () => textLines(await pendingText())), until); }
    finally { held.release(); }
  }

  async function fresh() {
    const fetched = await repo.lastFetched();
    if (fetched !== undefined && now().getTime() >= fetched && now().getTime() - fetched <= freshFor) return;
    const failed = await repo.fetch(readDeadline);
    if (!failed) return;
    if (fetched !== undefined && now().getTime() < fetched) throw new LedgerUnavailable(`The shared decision ledger was last fetched at a time after this machine's clock, so Hedge cannot tell how old its copy is and does not trust it: ${failed.why}.`);
    if (fetched === undefined) throw new LedgerUnavailable(`The shared decision ledger cannot be read: ${failed.why}. Decisions recorded here stay on this machine until it can.`);
    const age = now().getTime() - fetched;
    if (age > staleAfter) throw new LedgerUnavailable(`The shared decision ledger was last fetched ${ago(age)} ago, more than a day, so Hedge does not trust it: ${failed.why}.`);
    context.notice?.(`Could not fetch the shared decision ledger, so this reads the copy fetched ${ago(age)} ago: ${failed.why}.`);
  }

  async function view() {
    return queued(async () => ({ shared: textLines((await repo.snapshot()).text), pending: textLines(await pendingText()) }));
  }

  async function read(): Promise<LedgerEvent[]> {
    await fresh();
    const { shared, pending } = await view();
    return parseEvents([...new Set([...shared, ...pending])].join("\n"));
  }

  async function append(...events: LedgerEvent[]): Promise<Shared> {
    await queued(async () => {
      const before = await pendingText();
      await appendFile(pendingPath, (before === "" || before.endsWith("\n") ? "" : "\n") + eventLines(events), { mode: 0o600 });
    });
    return sync();
  }

  return { source: `github:${ledgerBranch}`, read, append, sync, view };
}

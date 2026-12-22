import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { remoteHub } from "../../hub/lib/hub-transport.ts";
import { githubRepoOf, isPrivateRepo } from "../../../src/setup/profile.ts";
import { ledgerPath, type Env } from "./decision-ledger.ts";
import { fetchedCopy, ledgerBranch, ledgerRepo, run, sharedFile, storeDir } from "./decision-store.ts";

const legacyWriterCap = 21_000;
const networkDeadline = 30_000;

export type MigrateContext = { home: string; env: Env; machine: string; print: (text: string) => void; sleep: (ms: number) => Promise<void>; now?: () => Date };

const lineCount = (text: string) => text.split("\n").filter((entry) => entry.trim() !== "").length;

async function profileRemote(env: Env) {
  const dir = env.HEDGE_PROFILE_DIR;
  if (!dir) throw new Error("No profile repo is set up on this machine, so there is no branch to move the decision ledger to. Run hedge setup first.");
  const origin = await run(["git", "-C", dir, "config", "--get", "remote.origin.url"], { env, timeoutMs: networkDeadline });
  const remote = origin.stdout.trim();
  const repo = githubRepoOf(remote);
  if (origin.code !== 0 || !repo) throw new Error(`The profile repo in ${dir} has no GitHub origin, so there is no branch to move the decision ledger to.`);
  return { remote, repo };
}

async function refusePublic(repo: string, env: Env) {
  const exec = async (command: string[]) => {
    const result = await run(command, { env, timeoutMs: networkDeadline });
    return { code: result.code, output: result.stdout + result.stderr, stdout: result.stdout };
  };
  if (!(await isPrivateRepo({ exec }, repo))) throw new Error(`${repo} is not private, and the decision ledger would go on its ${ledgerBranch} branch. Make it private, then run hedge decision migrate again.`);
}

const lateFiles = async (path: string) => (await readdir(dirname(path))).filter((name) => name.startsWith(`${basename(path)}.late-`)).sort((a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)));

async function fence(path: string, moved: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    const found = await stat(path).catch(() => undefined);
    if (found?.isDirectory()) return;
    if (found) await rename(path, existsSync(moved) ? `${path}.late-${(await lateFiles(path)).length}` : moved);
    else if (!existsSync(moved)) await writeFile(moved, "", { mode: 0o600 });
    try { return await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}

async function carryLate(path: string, moved: string) {
  for (const name of await lateFiles(path)) {
    const late = join(dirname(path), name);
    const before = await readFile(moved, "utf8");
    await appendFile(moved, (before === "" || before.endsWith("\n") ? "" : "\n") + (await readFile(late, "utf8")));
    await rm(late);
  }
}

async function canCommit(store: ReturnType<typeof ledgerRepo>) {
  try {
    await store.commit(await store.must(["hash-object", "-w", "--stdin"], networkDeadline, ""), undefined, "Check that this machine can make ledger commits", networkDeadline);
  } catch (error) {
    throw new Error(`This machine cannot make the decision ledger's commits (${(error as Error).message}). Give Git an identity, and a signing key when it signs commits, then run hedge decision migrate again. Nothing moved.`);
  }
}

async function migrateHub(context: MigrateContext, remote: string, repo: string) {
  const path = ledgerPath(context.home);
  const moved = `${path}.migrated`;
  const store = ledgerRepo({ ...context, remote });
  await canCommit(store);
  await fence(path, moved);
  await context.sleep(legacyWriterCap);
  await carryLate(path, moved);
  const old = await readFile(moved, "utf8");
  const result = await store.synced(networkDeadline, async () => {
    const absent = await store.fetch(networkDeadline);
    if (absent && !absent.missing) throw new Error(`${absent.why}. Run hedge decision migrate again.`);
    if (absent) {
      const blob = await store.must(["hash-object", "-w", moved], networkDeadline);
      const refused = await store.push(await store.commit(blob, undefined, `Move the decision ledger from the hub ${context.machine}`, networkDeadline), undefined, networkDeadline);
      if (refused) throw new Error(`GitHub refused the ${ledgerBranch} branch: ${refused}. Run hedge decision migrate again.`);
      const unverified = await store.fetch(networkDeadline);
      if (unverified) throw new Error(`${unverified.why}. Run hedge decision migrate again to verify the branch.`);
    }
    if (!(await store.snapshot()).text.startsWith(old)) throw new Error(`The ${ledgerBranch} branch of ${repo} does not start with the lines of ${moved}. Stop and compare them before anything writes to the branch.`);
    return { shared: true };
  });
  if (!result.shared) throw new Error(`${result.why}. Run hedge decision migrate again.`);
  const count = lineCount(old);
  context.print(`${count} ${count === 1 ? "line of the decision ledger is" : "lines of the decision ledger are"} on the ${ledgerBranch} branch of ${repo}, verified line for line.`);
  context.print(`${path} is now a folder, so an older Hedge engine fails closed on it. The old file is ${moved}.`);
}

export async function ledgerMigrated(context: Pick<MigrateContext, "home" | "env">) {
  if (!optionalStringSetting("hub.alias", context.env) || remoteHub(context.home, context.env)) return true;
  const fenced = (await stat(ledgerPath(context.home)).catch(() => undefined))?.isDirectory() === true;
  const branch = await run(["git", "-C", join(storeDir(context.home), "repo"), "cat-file", "blob", `${(await fetchedCopy(context.home)).ref}:${sharedFile}`], { env: context.env, timeoutMs: networkDeadline });
  const old = await readFile(`${ledgerPath(context.home)}.migrated`, "utf8").catch(() => undefined);
  return fenced && old !== undefined && branch.code === 0 && branch.stdout.startsWith(old);
}

export async function migrateLedger(context: MigrateContext) {
  if (!optionalStringSetting("hub.alias", context.env)) throw new Error("This Hedge has no hub, so its decision ledger stays in the file on this machine. There is nothing to migrate.");
  const hub = remoteHub(context.home, context.env);
  if (hub) throw new Error(`Run hedge decision migrate on the hub, ${hub}: it moves the hub's decision ledger.`);
  const { remote, repo } = await profileRemote(context.env);
  await refusePublic(repo, context.env);
  await migrateHub(context, remote, repo);
  return 0;
}

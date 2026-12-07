import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { checkParents, inside } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { asHedge } from "./engine-command.ts";
import { isFullCommitSha } from "../pack/source-policy.ts";
import { trustClasses, type SourceOrigin } from "../pack/types.ts";

/** A step with an undo that held on this machine, as it was when it last applied, so Hedge can undo it after it leaves the plan. */
export type LedgerStep = { pack: string; id: string; check: string[]; undo: string[]; after?: string; prerequisite?: string[]; origin?: SourceOrigin };

/** A human step with an undo text whose probe passed on this machine, so doctor can say what a person removes after it leaves the plan. */
export type LedgerHuman = { pack: string; id: string; probe: string[]; undo: string; origin?: SourceOrigin };
export type Ledger = { steps: LedgerStep[]; human: LedgerHuman[] };

const ledgerPath = ".local/state/hedge/steps.json";
const lockPath = ".local/state/hedge/steps.lock";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");

export const ledgerKey = (step: { pack: string; id: string }) => `${step.pack}/${step.id}`;

export const undoVariable = "HEDGE_UNDO";

/** The pack whose command line this is, when it is the undo, check or prerequisite of the ledger step that HEDGE_UNDO names, or the probe of its human step. */
export async function undoingPack(home: string, env: Record<string, string | undefined>, command: string[], packOf: (name: string) => string): Promise<{ pack: string; id: string; origin?: SourceOrigin } | undefined> {
  const key = env[undoVariable];
  if (!key) return undefined;
  const ledger = currentNames(await readLedger(home), packOf);
  const typed = asHedge(command);
  const same = (line: string[] | undefined) => line?.length === typed.length && asHedge(line).every((part, index) => part === typed[index]);
  const step = ledger.steps.find((item) => ledgerKey(item) === key);
  const human = ledger.human.find((item) => ledgerKey(item) === key);
  const row = step && [step.undo, step.check, step.prerequisite].some(same) ? step : human && same(human.probe) ? human : undefined;
  return row ? { pack: row.pack, id: row.id, ...(row.origin ? { origin: row.origin } : {}) } : undefined;
}

export const referencedThirdParty = (ledger: Ledger) =>
  [...new Map([...ledger.steps, ...ledger.human].flatMap((row) => (row.origin?.trustClass === "third-party" ? [[`${row.origin.repoKey}@${row.origin.commitSha}`, { repoKey: row.origin.repoKey, commitSha: row.origin.commitSha }] as const] : []))).values()];

const isOrigin = (value: unknown): value is SourceOrigin => {
  const origin = value as Partial<SourceOrigin> | null;
  return typeof origin === "object" && origin !== null && trustClasses.includes(origin.trustClass as never) && typeof origin.repoKey === "string" && origin.repoKey !== ""
    && typeof origin.commitSha === "string" && (origin.trustClass === "third-party" ? isFullCommitSha(origin.commitSha) : origin.commitSha === "" || isFullCommitSha(origin.commitSha));
};

export async function readLedger(home: string): Promise<Ledger> {
  await checkParents(home, ledgerPath);
  const path = inside(home, ledgerPath);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return { steps: [], human: [] };
  if (!info.isFile()) throw new Error(`${ledgerPath} must be a regular file`);
  const ledger = asLedger(JSON.parse(await readFile(path, "utf8")));
  if (!ledger) throw new Error(`${ledgerPath} is not a Hedge step ledger`);
  return ledger;
}

export function asLedger(parsed: unknown): Ledger | undefined {
  const value = (parsed ?? {}) as { version?: unknown; steps?: unknown; human?: unknown };
  const valid = (step: Partial<LedgerStep>) =>
    typeof step.pack === "string" && typeof step.id === "string" && isStrings(step.check) && isStrings(step.undo) && (step.after === undefined || typeof step.after === "string") && (step.prerequisite === undefined || isStrings(step.prerequisite)) && (step.origin === undefined || isOrigin(step.origin));
  const validHuman = (step: Partial<LedgerHuman>) => typeof step.pack === "string" && typeof step.id === "string" && isStrings(step.probe) && typeof step.undo === "string" && (step.origin === undefined || isOrigin(step.origin));
  const human = value.human ?? [];
  const records = (list: unknown, check: (item: never) => boolean) => Array.isArray(list) && list.every((item) => item && typeof item === "object" && check(item as never));
  if (value.version !== 1 || !records(value.steps, valid) || !records(human, validHuman)) return undefined;
  return { steps: value.steps as LedgerStep[], human: human as LedgerHuman[] };
}

const sorted = <T extends { pack: string; id: string }>(items: T[]) => [...items].sort((a, b) => ledgerKey(a).localeCompare(ledgerKey(b)));

let queue: Promise<unknown> = Promise.resolve();

function serially<T>(home: string, work: () => Promise<T>): Promise<T> {
  const change = queue.then(() => locked(home, work));
  queue = change.catch(() => undefined);
  return change;
}

/** Records or forgets one entry in the ledger as it is on disk now, under a lock, so another apply's entries survive and each step is kept as soon as it holds. */
export function changeLedger<List extends keyof Ledger>(home: string, list: List, key: string, entry?: Ledger[List][number]): Promise<void> {
  return serially(home, async () => {
    const ledger = await readLedger(home);
    const kept = (ledger[list] as Array<{ pack: string; id: string }>).filter((item) => ledgerKey(item) !== key);
    await write(home, ledger, { ...ledger, [list]: entry ? [...kept, entry] : kept });
  });
}

export async function renameLedger(home: string, packOf: (name: string) => string): Promise<Ledger> {
  const current = await readLedger(home);
  if ([...current.steps, ...current.human].every((item) => packOf(item.pack) === item.pack)) return current;
  return serially(home, async () => {
    const ledger = await readLedger(home);
    const renamed = currentNames(ledger, packOf);
    await write(home, ledger, renamed);
    return renamed;
  });
}

export const currentNames = (ledger: Ledger, packOf: (name: string) => string): Ledger => ({ steps: renamedItems(ledger.steps, packOf), human: renamedItems(ledger.human, packOf) });

function renamedItems<T extends { pack: string; id: string }>(items: T[], packOf: (name: string) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    const moved = { ...item, pack: packOf(item.pack) };
    if (!byKey.has(ledgerKey(moved)) || moved.pack === item.pack) byKey.set(ledgerKey(moved), moved);
  }
  return [...byKey.values()];
}

async function write(home: string, before: Ledger, next: Ledger) {
  const text = (value: Ledger) => JSON.stringify({ version: 1, steps: sorted(value.steps), human: sorted(value.human) }, null, 2) + "\n";
  if (text(next) !== text(before)) await writePrivateFile(inside(home, ledgerPath), text(next));
}

const lockWaits = 400;

/** Holds the ledger's lock while work runs. Another Hedge process holds it only for one read and write, so this waits a little for it, and names it when it stays. */
async function locked<T>(home: string, work: () => Promise<T>): Promise<T> {
  await checkParents(home, lockPath);
  const lock = inside(home, lockPath);
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  for (let wait = 0; ; wait++) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (wait === lockWaits) throw new Error(`Another Hedge apply holds ${lock}. Remove it only if that apply has stopped.`);
      await Bun.sleep(5);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

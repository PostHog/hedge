import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvedSettings } from "../../base/lib/settings.ts";
import { slackStarted } from "../../base/lib/slack-started.ts";
import { answeredCap, matchThread, t3CliRunner, withT3Session, type ShellThread } from "../../base/lib/t3/index.ts";
import { sameThread, validEvent, type Env, type LedgerEvent, type ModeGrant, type RepoGrant } from "./decision-ledger.ts";
import { normalized } from "./proof-answers.ts";

export const modes = ["supervised", "auto", "full"] as const;
export type Mode = (typeof modes)[number];
export type ResolvedMode = { mode: Mode; from: string; repo?: string };

export const isMode = (value: unknown): value is Mode => (modes as readonly unknown[]).includes(value);
export const modeName = (mode: Mode) => `${mode[0]!.toUpperCase()}${mode.slice(1)}`;
export const modeLine = (mode: Mode) => `Mode: ${modeName(mode)}`;
export const modeLabel = (mode: Mode) => `mode:${mode}`;

export const modeQuestion = (thread: string) => `Which mode should thread ${thread} run in?`;
export const repoFullDisclosure = "Full merges pull requests in every repository this scope covers on its own, also where a repository wants your approval for each one.";
export const repoQuestionStart = (scope: string) => `Which mode should repository \`${scope}\` run in?`;
export const repoModeQuestion = (scope: string) => `${repoQuestionStart(scope)} ${repoFullDisclosure}`;
const plainText = (text: string) => text.replace(/[`*_"“”‘’']/g, "").replace(/\s+/g, " ").trim().toLowerCase();
export const disclosesFull = (question: string, scope: string) => question.length < answeredCap && plainText(question) === plainText(repoModeQuestion(scope));
export const modeChoices = modes.map((mode) => `mode ${mode}`);

export function grantedBy(choice: string): Mode | undefined {
  const match = /^mode (supervised|auto|full)(?: \(recommended\))?$/.exec(normalized(choice.replace(/^\s*\d{4}-\d{2}-\d{2}\s+/, "")));
  return match ? match[1] as Mode : undefined;
}

export const covers = (entry: string, repository: string) => entry === repository.toLowerCase() || (entry.endsWith("/*") && repository.toLowerCase().startsWith(entry.slice(0, -1)));

export class NoMode extends Error {}

const noMode = (source: string, problem: string) => new NoMode(`No mode: ${source} could not be read (${problem}). Hedge gives no lower or higher mode in its place. Run the same command again once; when it fails again, stop and ask the user`);

export async function readModeLedger(env: Env, read: () => Promise<LedgerEvent[]>): Promise<LedgerEvent[]> {
  resolvedSettings(env);
  try { return await read(); } catch (error) { throw noMode("the decision ledger", (error as Error).message); }
}

export const lastReadLimitHours = 24;
const hourMs = 3_600_000;
const readsDirectory = (home: string) => join(home, ".local/state/hedge/logs/mode-ledger");
const readName = /^(\d{15})-[\d-]+\.json$/;
const isModeRow = (value: unknown): value is LedgerEvent => validEvent(value) && value.type === "mode";
const isWrittenTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const count = (amount: number, unit: string) => `${amount} ${unit}${amount === 1 ? "" : "s"}`;
const ageText = (ms: number) => ms < hourMs ? count(Math.floor(ms / 60_000), "minute") : count(Math.floor(ms / hourMs), "hour");

type SavedRead = { name: string; at: number; source: string; events: LedgerEvent[] };
const laterFirst = (a: SavedRead, b: SavedRead) => b.events.length - a.events.length || b.at - a.at || b.name.localeCompare(a.name);
let written = 0;

async function savedFile(directory: string, name: string, named: number): Promise<SavedRead | undefined> {
  const saved: unknown = await readFile(join(directory, name), "utf8").then(JSON.parse).catch(() => undefined);
  if (typeof saved !== "object" || saved === null) return undefined;
  const { at, source, events } = saved as { at?: unknown; source?: unknown; events?: unknown };
  if (typeof source !== "string" || !isWrittenTime(at) || Date.parse(at) !== named || !Array.isArray(events) || !events.every(isModeRow)) return undefined;
  return { name, at: named, source, events };
}

async function savedReads(home: string) {
  const directory = readsDirectory(home);
  const names = (await readdir(directory).catch(() => [])).flatMap((name) => { const time = readName.exec(name)?.[1]; return time ? [{ name, at: Number(time) }] : []; });
  return Promise.all(names.map(async ({ name, at }) => ({ name, at, read: await savedFile(directory, name, at) })));
}

async function savedRead(home: string, source: string, now: Date) {
  const reads = await savedReads(home);
  if (reads.some(({ read }) => !read)) return undefined;
  const same = reads.flatMap(({ read }) => read?.source === source ? [read] : []);
  const longest = Math.max(...same.map(({ events }) => events.length));
  return same.filter(({ events, at }) => events.length === longest && at <= now.getTime()).sort(laterFirst)[0];
}

async function keepModeRead(home: string, source: string, events: LedgerEvent[], readAt: Date) {
  const directory = readsDirectory(home);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const own: SavedRead = { name: `${String(readAt.getTime()).padStart(15, "0")}-${process.pid}-${written++}.json`, at: readAt.getTime(), source, events: events.filter(isModeRow) };
  const staged = join(directory, `.${own.name}`);
  await writeFile(staged, JSON.stringify({ at: readAt.toISOString(), source, events: own.events }), { mode: 0o600 });
  await rename(staged, join(directory, own.name));
  const stale = (await savedReads(home)).filter(({ read }) => read?.source === source && laterFirst(own, read) < 0);
  for (const { name } of stale) await rm(join(directory, name), { force: true });
}

export type ShownLedger = { events: LedgerEvent[]; lastRead?: string };
export type SourcedLedger = { read(): Promise<LedgerEvent[]>; source: string };

export function savingReads<L extends SourcedLedger>(home: string, ledger: L, clock: () => Date): L {
  return {
    ...ledger,
    read: async () => {
      const readAt = clock();
      const events = await ledger.read();
      await keepModeRead(home, ledger.source, events, readAt).catch(() => undefined);
      return events;
    },
  };
}

export async function readShownLedger(home: string, env: Env, ledger: SourcedLedger, clock: () => Date): Promise<ShownLedger> {
  resolvedSettings(env);
  let problem: string;
  try { return { events: await savingReads(home, ledger, clock).read() }; } catch (error) { problem = (error as Error).message; }
  const now = clock();
  const kept = await savedRead(home, ledger.source, now);
  if (!kept) throw noMode("the decision ledger", problem);
  const at = new Date(kept.at).toISOString();
  const age = now.getTime() - kept.at;
  if (age > lastReadLimitHours * hourMs) throw noMode("the decision ledger", `${problem}; this machine's last read of it, of ${at}, is older than ${lastReadLimitHours} hours`);
  return { events: kept.events, lastRead: `the decision ledger could not be read (${problem}). This is this machine's last read of it, of ${at}, ${ageText(age)} old: a grant since then does not show. The proof and decision commands and the merge hook still need the ledger itself.` };
}

export type ReadThreads = (thread?: string) => Promise<ShellThread[]>;

const t3CallMs = 3_000;

const whole = (threads: ShellThread[], thread: string) => { try { return lineage(threads, thread).length > 0; } catch { return false; } };

const listOf = (snapshot: { threads?: unknown } | undefined, which: string): ShellThread[] => {
  if (!Array.isArray(snapshot?.threads)) throw new Error(`T3 gave no list of ${which} threads`);
  return snapshot.threads;
};

export const t3Threads = (home: string): ReadThreads => (thread) =>
  withT3Session(async (client) => {
    const active = listOf(await client.getShell<{ threads: ShellThread[] }>(), "active");
    if (thread && whole(active, thread)) return active;
    return [...active, ...listOf(await client.call<{ threads: ShellThread[] }>("orchestration.getArchivedShellSnapshot", {}), "archived").filter((item) => typeof item?.id === "string")];
  }, { home, ttl: "1m", timeoutMs: t3CallMs, runCli: t3CliRunner({ timeoutMs: t3CallMs }) });

export function lineage(threads: ShellThread[], thread: string): string[] {
  const chain: string[] = [];
  const broken = (problem: string) => noMode(`the T3 lineage of thread ${thread}`, problem);
  let current: ShellThread | undefined = matchThread(threads, thread, (item) => item.id);
  if (!current) throw broken(`T3 does not list thread ${thread}`);
  while (current) {
    if (chain.includes(current.id)) throw broken(`it loops at thread ${current.id}`);
    chain.push(current.id);
    const link: unknown = current.lineage;
    if (link !== undefined && link !== null && (typeof link !== "object" || !("parentThreadId" in link))) throw broken(`T3 gives thread ${current.id} the lineage ${JSON.stringify(link)}`);
    const parent = parentOf(current);
    if (parent === undefined || parent === null) return chain;
    if (typeof parent !== "string" || !parent) throw broken(`T3 gives thread ${current.id} the parent ${JSON.stringify(parent)}`);
    current = matchThread(threads, parent, (item) => item.id);
    if (!current) throw broken(`T3 does not list thread ${parent}, which started thread ${chain.at(-1)}`);
  }
  return chain;
}

const parentOf = (thread: ShellThread): unknown => (thread.lineage as { parentThreadId?: unknown } | null | undefined)?.parentThreadId;

export async function chainOf(thread: string, threads: ReadThreads): Promise<string[]> {
  let listed: unknown;
  try { listed = await threads(thread); } catch (error) { throw noMode(`the T3 lineage of thread ${thread}`, (error as Error).message); }
  if (!Array.isArray(listed) || !listed.every((item) => typeof item?.id === "string")) throw noMode(`the T3 lineage of thread ${thread}`, "T3 gave no list of threads");
  return lineage(listed, thread);
}

const isGrant = (event: LedgerEvent): event is ModeGrant => event.type === "mode" && "for" in event && grantedBy(event.words) === event.mode;
export const isRepoGrant = (event: LedgerEvent): event is RepoGrant => event.type === "mode" && "repo" in event && grantedBy(event.words) === event.mode;
const reach = (scope: string) => scope === "*" ? 0 : scope.endsWith("/*") ? 1 : 2;

export const newestRepoGrants = (events: LedgerEvent[]) => [...new Map(events.filter(isRepoGrant).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || strictness(b.mode) - strictness(a.mode)).map((grant) => [grant.repo.toLowerCase(), { ...grant, repo: grant.repo.toLowerCase() }])).values()];

const resolvedGrant = (grant: RepoGrant): ResolvedMode => ({ mode: grant.mode, from: `the repository grant for ${grant.repo} of ${grant.at.slice(0, 10)} in thread ${grant.thread}`, repo: grant.repo });

export function repoGrantOf(events: LedgerEvent[], repository?: string): ResolvedMode | undefined {
  const grant = newestRepoGrants(events).filter(({ repo }) => repository !== undefined && (repo === "*" || covers(repo, repository)))
    .sort((a, b) => reach(a.repo) - reach(b.repo)).at(-1);
  return grant && resolvedGrant(grant);
}

const byAnswer = (a: ModeGrant, b: ModeGrant) => Date.parse(a.at) - Date.parse(b.at) || strictness(b.mode) - strictness(a.mode);

export function grantFor(events: LedgerEvent[], chain: string[]): (ModeGrant & { inherited: boolean }) | undefined {
  const grants = events.filter(isGrant);
  for (const [index, thread] of chain.entries()) {
    const latest = grants.filter((grant) => sameThread(grant.for, thread)).sort(byAnswer).at(-1);
    if (latest) return { ...latest, inherited: index > 0 };
  }
  return undefined;
}

export const newerGrant = (events: LedgerEvent[], grant: ModeGrant, chain: string[], lineageUnknown: boolean) => lineageUnknown
  ? events.filter(isGrant).find((one) => Date.parse(one.at) >= Date.parse(grant.at))
  : [grantFor(events, chain)].find((one) => one !== undefined && byAnswer(one, grant) > 0);

export async function grantOf(events: LedgerEvent[], thread: string | undefined, threads: ReadThreads): Promise<ResolvedMode | undefined> {
  if (!thread) return undefined;
  const grant = grantFor(events, [thread]) ?? grantFor(events, await chainOf(thread, threads));
  if (!grant) return undefined;
  const said = `${grant.at.slice(0, 10)} in thread ${grant.thread}`;
  return { mode: grant.mode, from: grant.inherited ? `inherited from thread ${grant.for}, granted ${said}` : `granted ${said}` };
}

export type ThreadMode = { of: (repository?: string) => ResolvedMode };

export const noGrant: ResolvedMode = { mode: "supervised", from: "no grant for this thread or its repository" };

export const slackCeiling: Mode = "auto";
const heldFromSlack = `held at mode ${slackCeiling}, because Slack started this thread or a thread before it`;
export const overSlackCeiling = (mode: Mode) => stricter(mode, slackCeiling) !== mode;
export const slackHeld = (mode: Mode, fromSlack: boolean): Mode => fromSlack ? stricter(mode, slackCeiling) : mode;

export const slackStartedAmong = async (home: string, chain: string[]) => chain.some((await slackStarted(home)).has);

export async function startedFromSlack(home: string, events: LedgerEvent[], thread: string | undefined, threads: ReadThreads): Promise<boolean> {
  if (!thread || !events.some((event) => event.type === "mode" && overSlackCeiling(event.mode))) return false;
  const started = await slackStarted(home);
  return started.size > 0 && (started.has(thread) || (await chainOf(thread, threads)).some(started.has));
}

export function threadMode(own: ResolvedMode | undefined, { events = [], fromSlack }: { events?: LedgerEvent[]; fromSlack: boolean }): ThreadMode {
  return {
    of: (repository?: string) => {
      const resolved = own ?? repoGrantOf(events, repository) ?? noGrant;
      const mode = slackHeld(resolved.mode, fromSlack);
      return mode === resolved.mode ? resolved : { ...resolved, mode, from: `${resolved.from}, ${heldFromSlack}` };
    },
  };
}

export function rememberingThreads(read: ReadThreads): ReadThreads {
  const seen = new Map<string | undefined, ReturnType<ReadThreads>>();
  return (thread) => { const known = seen.get(thread) ?? read(thread); seen.set(thread, known); return known; };
}

export async function threadModeOf(home: string, events: LedgerEvent[], thread: string | undefined, threads: ReadThreads): Promise<ThreadMode> {
  const listed = rememberingThreads(threads);
  const own = await grantOf(events, thread, listed);
  const fromSlack = (!own || overSlackCeiling(own.mode)) && await startedFromSlack(home, events, thread, listed);
  return threadMode(own, { events, fromSlack });
}

export type Modes = (repository?: string) => Promise<ResolvedMode>;

export function commandModes(env: Env, ledger: () => Promise<LedgerEvent[]>, threads: ReadThreads, home: string): Modes {
  const thread = env.T3CODE_THREAD_ID || undefined;
  let read: Promise<ThreadMode> | undefined;
  const mode = () => read ??= readModeLedger(env, ledger).then((events) => threadModeOf(home, events, thread, threads));
  return async (repository) => (await mode()).of(repository);
}

const strictness = (mode: Mode) => modes.indexOf(mode);
export const stricter = (a: Mode, b: Mode) => strictness(a) <= strictness(b) ? a : b;

const asked = (kind: string, question: string) => new RegExp(`^which mode should ${kind} (\\S+) run in\\?`, "i").exec(question.replace(/[`"“”‘’']/g, "").trim())?.[1];
export const askedFor = (question: string) => asked("thread", question.replace(/\*/g, ""));
export const repoAskedFor = (question: string) => /^which mode should repository `([^`\s]+)` run in\?/i.exec(question.replace(/^[\s"“”‘’']+/, ""))?.[1];

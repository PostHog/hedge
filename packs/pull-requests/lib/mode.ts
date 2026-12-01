import { optionalStringSetting, resolvedSettings } from "../../base/lib/settings.ts";
import { answeredCap, matchThread, t3CliRunner, withT3Session, type ShellThread } from "../../base/lib/t3/index.ts";
import { sameThread, type Env, type LedgerEvent, type ModeGrant, type RepoGrant } from "./decision-ledger.ts";
import { normalized } from "./proof-answers.ts";

export const modes = ["supervised", "auto", "full"] as const;
export type Mode = (typeof modes)[number];
export type ResolvedMode = { mode: Mode; from: string };

export const isMode = (value: unknown): value is Mode => (modes as readonly unknown[]).includes(value);
export const modeName = (mode: Mode) => `${mode[0]!.toUpperCase()}${mode.slice(1)}`;
export const modeLine = (mode: Mode) => `Mode: ${modeName(mode)}`;
export const modeLabel = (mode: Mode) => `mode:${mode}`;

const legacyAutonomy = "pull-requests.autonomy";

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

function parsedMode(value: string, from: string): Mode {
  const mode = value.trim().toLowerCase();
  if (!isMode(mode)) throw new Error(`${from} is ${value}, not one of ${modes.join(", ")}`);
  return mode;
}

export function repositoryModes(env: Env): [string, Mode][] {
  const pairs = (optionalStringSetting("pull-requests.repoModes", env) ?? "").split(/[\s,]+/).filter(Boolean);
  return pairs.map((pair) => {
    const split = pair.indexOf("=");
    if (split <= 0) throw new Error(`pull-requests.repoModes takes owner/name=mode pairs, not ${pair}`);
    return [pair.slice(0, split).toLowerCase(), parsedMode(pair.slice(split + 1), `the mode of ${pair.slice(0, split)} in pull-requests.repoModes`)];
  });
}

export const covers = (entry: string, repository: string) => entry === repository.toLowerCase() || (entry.endsWith("/*") && repository.toLowerCase().startsWith(entry.slice(0, -1)));

export function configuredMode(env: Env, repository?: string): ResolvedMode {
  const repo = repository ? repositoryModes(env).find(([entry]) => covers(entry, repository)) : undefined;
  if (repo) return { mode: repo[1], from: `the default of ${repository}` };
  const mode = optionalStringSetting("pull-requests.mode", env);
  if (mode) return { mode: parsedMode(mode, "pull-requests.mode"), from: "the profile default" };
  return { mode: optionalStringSetting(legacyAutonomy, env) === "end" ? "auto" : "supervised", from: "the profile default" };
}

export class NoMode extends Error {}

const noMode = (source: string, problem: string) => new NoMode(`No mode: ${source} could not be read (${problem}). Hedge gives no lower or higher mode in its place. Run the same command again once; when it fails again, stop and ask the user`);

export async function readModeLedger(env: Env, read: () => Promise<LedgerEvent[]>): Promise<LedgerEvent[]> {
  resolvedSettings(env);
  try { return await read(); } catch (error) { throw noMode("the decision ledger", (error as Error).message); }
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

const resolvedGrant = (grant: RepoGrant): ResolvedMode => ({ mode: grant.mode, from: `the repository grant for ${grant.repo} of ${grant.at.slice(0, 10)} in thread ${grant.thread}` });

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

const unreadSession: ResolvedMode = { mode: "supervised", from: "the session's settings could not be read" };

export function threadMode(env: Env, own: ResolvedMode | undefined, { session, events = [] }: { session?: string; events?: LedgerEvent[] } = {}): ThreadMode {
  const of = (repository?: string) => {
    const granted = own ?? repoGrantOf(events, repository);
    const everywhere = own || repository !== undefined ? undefined : newestRepoGrants(events).find((grant) => grant.repo === "*");
    const capped = (mode: ResolvedMode) => everywhere && stricter(everywhere.mode, mode.mode) !== mode.mode ? resolvedGrant(everywhere) : mode;
    const configured = (settings: string | undefined) => granted ?? capped(configuredMode({ ...env, HEDGE_SETTINGS: settings }, repository));
    const applied = configured(env.HEDGE_SETTINGS);
    if (session === undefined) return applied;
    const held = (settings: string) => { try { return configured(settings); } catch { return unreadSession; } };
    if (held(session).mode === applied.mode) return applied;
    const lowered = held(fullHeldAtAuto(session));
    return stricter(applied.mode, lowered.mode) === applied.mode ? applied : lowered;
  };
  return { of };
}

export type Modes = (repository?: string) => Promise<ResolvedMode>;

export function commandModes(env: Env, ledger: () => Promise<LedgerEvent[]>, threads: ReadThreads): Modes {
  const thread = env.T3CODE_THREAD_ID || undefined;
  let read: Promise<{ events: LedgerEvent[]; own?: ResolvedMode }> | undefined;
  const grants = () => read ??= readModeLedger(env, ledger).then(async (events) => ({ events, own: await grantOf(events, thread, threads) }));
  return async (repository) => { const { events, own } = await grants(); return threadMode(env, own, { events }).of(repository); };
}

export function fullHeldAtAuto(text: string | undefined): string {
  try {
    const settings: unknown = JSON.parse(text ?? "{}");
    return typeof settings === "object" && settings !== null && !Array.isArray(settings) ? JSON.stringify(heldAtAuto(settings as Record<string, unknown>)) : "{}";
  } catch { return "{}"; }
}

const strictness = (mode: Mode) => modes.indexOf(mode);
export const stricter = (a: Mode, b: Mode) => strictness(a) <= strictness(b) ? a : b;

const asked = (kind: string, question: string) => new RegExp(`^which mode should ${kind} (\\S+) run in\\?`, "i").exec(question.replace(/[`"“”‘’']/g, "").trim())?.[1];
export const askedFor = (question: string) => asked("thread", question.replace(/\*/g, ""));
export const repoAskedFor = (question: string) => /^which mode should repository `([^`\s]+)` run in\?/i.exec(question.replace(/^[\s"“”‘’']+/, ""))?.[1];

const heldAtAuto = (settings: Record<string, unknown>) => ({
  ...settings,
  ...String(settings["pull-requests.mode"]).trim().toLowerCase() === "full" ? { "pull-requests.mode": "auto" } : {},
  ...typeof settings["pull-requests.repoModes"] === "string" ? { "pull-requests.repoModes": settings["pull-requests.repoModes"].replace(/=\s*full\b/gi, "=auto") } : {},
});

import { listScheduledTasks, preparationFailedCode, readThreadRuns, retryPreparation, sendContinue, type ScheduledTask, type StoppedThread, type T3HttpClient, type ThreadRuns } from "../../../base/lib/t3/index.ts";
import type { DiskStatus } from "../../../base/lib/disk.ts";
import { startAlert } from "./outage.ts";
import { readTries, saveTries, type Tries } from "./tries.ts";

export type StartContext = { home: string; env: Record<string, string | undefined>; now: number; room: () => DiskStatus; stillRefused: () => Promise<StoppedThread[]>; print: (line: string) => void };
type Client = Pick<T3HttpClient, "call" | "callTool" | "get">;
type StartEntry = Tries & { requestedAt: string };
type StartSweep = StartContext & { entries: Record<string, StartEntry>; disk: DiskStatus };
type RefusedCheck = { title: string; name: string; thread: StoppedThread; runId: string; requestedAt: string };
type StartOutcome = { succeeded: boolean; started?: RefusedCheck };

const refusedSetup = /^(?:Workspace preparation failed during run setup script: )?Setup script exited with 75\b/;
const resumeCommand = /^hedge-start-resume:(.+):\d+$/;
const maxStartTries = 4;
const alertAfterMs = 60 * 60_000;
const staleAfterMs = 24 * 60 * 60_000;
const stateFile = "refused-starts.json";

const stale = ({ requestedAt }: { requestedAt: string }, now: number) => !(now - Date.parse(requestedAt) < staleAfterMs);

export function startRefused(thread: StoppedThread): boolean {
  return thread.status === "failed" && Boolean(thread.latestRunId) && !thread.latestRunStartedAt && !thread.latestRunStopRequested
    && refusedSetup.test(thread.lastError ?? "");
}

export async function sweepRefusedStarts(client: Client, threads: StoppedThread[], context: StartContext): Promise<boolean> {
  const found = await refusedChecks(client, threads);
  if (!found.length) return true;
  const checks = await untouched(found, context);
  const entries = savedEntries(checks, context);
  for (const { runId, requestedAt } of checks) entries[runId] ??= { tries: 0, requestedAt };
  const sweep = { ...context, entries, disk: context.room() };
  const { succeeded, started } = sweep.disk.critical ? reportWaiting(checks, sweep) : await startNext(client, checks, sweep);
  const alerted = await alertOverdue(checks.filter((check) => check !== started), sweep);
  await saveTries(context.home, stateFile, entries);
  return succeeded && alerted;
}

async function untouched(checks: RefusedCheck[], { stillRefused }: StartContext): Promise<RefusedCheck[]> {
  const latestRuns = new Map((await stillRefused()).map(({ id, latestRunId }) => [id, latestRunId]));
  return checks.filter(({ thread }) => latestRuns.get(thread.id) === thread.latestRunId);
}

function savedEntries(checks: RefusedCheck[], { home, now }: StartContext): Record<string, StartEntry> {
  const saved = readTries<StartEntry>(home, stateFile, (entry) => entry.requestedAt);
  const waiting = new Set(checks.map(({ runId }) => runId));
  return Object.fromEntries(Object.entries(saved).filter(([runId, entry]) => waiting.has(runId) || !stale(entry, now)));
}

function reportWaiting(checks: RefusedCheck[], { disk, now, print }: StartSweep): StartOutcome {
  for (const { name } of checks.filter((check) => !stale(check, now))) print(`${name}: waits for room. ${disk.message.split("\n")[0]}`);
  return { succeeded: true };
}

async function startNext(client: Client, checks: RefusedCheck[], { entries, now, print }: StartSweep): Promise<StartOutcome> {
  let succeeded = true;
  for (const check of checks.filter((candidate) => !stale(candidate, now))) {
    const entry = entries[check.runId]!;
    if (entry.tries >= maxStartTries) continue;
    try {
      await startAgain(client, check, entry.tries + 1);
      entry.tries += 1;
      print(`${check.name}: started after the machine had refused it for lack of room, try ${entry.tries} of ${maxStartTries}.`);
      return { succeeded, started: check };
    } catch (error) {
      print(`${check.name}: could not start it again: ${(error as Error).message}`);
      succeeded = false;
    }
  }
  return { succeeded };
}

async function alertOverdue(checks: RefusedCheck[], sweep: StartSweep): Promise<boolean> {
  const { entries, disk, env, now, print } = sweep;
  const overdue = checks.filter(({ runId, requestedAt }) => now - Date.parse(requestedAt) >= alertAfterMs && !entries[runId]!.alerted);
  if (!overdue.length) return true;
  const count = overdue.length === 1 ? "1 scheduled check" : `${overdue.length} scheduled checks`;
  const list = overdue.map((check) => `- ${check.name}, planned for ${check.requestedAt}: ${nextStep(check, sweep)}`).join("\n");
  const alerted = await startAlert(`${count} could not start`, `This machine refused to set up the checkout of these one-time scheduled checks, so they did not run:
${list}

${disk.message}

Run no commands and resume nothing. Reply in at most 10 lines: list the checks with their planned time and say why each did not run. Tell your user that Hedge starts a waiting check for 24 hours after its planned time, so they can free space on this machine. They do a check that Hedge no longer starts themselves. After they do a check, they settle its thread, and Hedge leaves it alone.`, env);
  if (alerted) for (const { runId } of overdue) entries[runId]!.alerted = true;
  print(alerted ? `Started an alert thread for ${count} that could not start.` : "Could not start the alert thread; the next sweep tries again.");
  return alerted;
}

function nextStep(check: RefusedCheck, { entries, now }: StartSweep): string {
  if (stale(check, now)) return "Hedge no longer starts it, because its time was more than 24 hours ago.";
  if (entries[check.runId]!.tries >= maxStartTries) return `Hedge stopped after ${maxStartTries} tries, because its setup still exits with 75.`;
  return "Hedge starts it once the machine has room.";
}

async function refusedChecks(client: Client, threads: StoppedThread[]): Promise<RefusedCheck[]> {
  if (!threads.length) return [];
  const tasks = new Map((await listScheduledTasks(client)).filter(lostWithoutNextRun).map((task) => [task.scheduledTaskId, task]));
  const checks: RefusedCheck[] = [];
  for (const thread of threads) {
    const scheduled = scheduledRun(await readThreadRuns(client, thread.id), thread.latestRunId!);
    const task = tasks.get(scheduled?.taskId ?? "");
    if (scheduled && task) checks.push({ title: task.title, name: `${task.title} (${thread.id})`, thread, runId: scheduled.runId, requestedAt: scheduled.requestedAt });
  }
  return checks.sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
}

const lostWithoutNextRun = (task: ScheduledTask) => task.enabled && task.schedule.type === "once" && !task.nextRunAt;

function scheduledRun({ runs, messages }: ThreadRuns, latestRunId: string): { runId: string; requestedAt: string; taskId?: string } | undefined {
  const latest = runs.find(({ id }) => id === latestRunId);
  const resumedRunId = resumeCommand.exec(latest?.userMessageId ?? "")?.[1];
  const run = resumedRunId ? runs.find(({ id }) => id === resumedRunId) : latest;
  return run && { runId: run.id, requestedAt: run.requestedAt, taskId: messages.find(({ id }) => id === run.userMessageId)?.scheduledTaskId };
}

function startAgain(client: Client, { title, thread, runId }: RefusedCheck, tries: number): Promise<void> {
  const start = { threadId: thread.id, runId, commandId: `hedge-start-resume:${runId}:${tries}` };
  if (thread.lastErrorCode === preparationFailedCode) return retryPreparation(client, start);
  const text = `Your scheduled run "${title}" did not start at its time, because this machine had no room for its checkout. There is room now. Do what its prompt asks: it is the last scheduled message above.`;
  return sendContinue(client, { ...start, continuesRun: false, text });
}

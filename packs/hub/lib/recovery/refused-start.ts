import { listScheduledTasks, preparationFailedCode, readThreadRuns, retryPreparation, sendContinue, type ScheduledTask, type StoppedThread, type T3HttpClient, type ThreadRuns } from "../../../base/lib/t3/index.ts";
import type { DiskStatus } from "../../../base/lib/disk.ts";
import { startAlert } from "./outage.ts";
import { readTries, saveTries, type Tries } from "./tries.ts";

export type StartContext = { home: string; env: Record<string, string | undefined>; now: number; room: () => DiskStatus; stillRefused: () => Promise<StoppedThread[]>; print: (line: string) => void };
type Client = Pick<T3HttpClient, "call" | "get">;
type StartSweep = StartContext & { entries: Record<string, Tries>; disk: DiskStatus };
type RefusedRun = { thread: StoppedThread; runId: string; requestedAt: string; taskId?: string };
type RefusedCheck = RefusedRun & { title: string; name: string; plannedAt: string };
type StartOutcome = { succeeded: boolean; started?: RefusedCheck };

const refusedSetup = /^(?:Workspace preparation failed during run setup script: )?Setup script exited with 75\b/;
const resumeCommand = /^hedge-start-resume:(.+):\d+$/;
const maxStartTries = 4;
const alertAfterMs = 60 * 60_000;
const staleAfterMs = 24 * 60 * 60_000;
const stateFile = "refused-starts.json";

const stale = ({ plannedAt }: RefusedCheck, now: number) => now - Date.parse(plannedAt) >= staleAfterMs;

export function startRefused(thread: StoppedThread): boolean {
  return thread.status === "failed" && Boolean(thread.latestRunId) && !thread.latestRunStartedAt && !thread.latestRunStopRequested
    && refusedSetup.test(thread.lastError ?? "");
}

export async function sweepRefusedStarts(client: Client, threads: StoppedThread[], context: StartContext): Promise<boolean> {
  const runs = await refusedRuns(client, threads, context);
  const readAll = runs.length === threads.length;
  const checks = runs.length ? await lostChecks(client, runs, context) : [];
  if (!checks.length) return readAll;
  const entries = readTries(context.home, stateFile);
  for (const { runId } of checks) entries[runId] ??= { tries: 0 };
  const sweep = { ...context, entries, disk: context.room() };
  const { succeeded, started } = sweep.disk.critical ? reportWaiting(checks, sweep) : await startNext(client, checks, sweep);
  try {
    const alerted = await alertOverdue(client, checks.filter((check) => check !== started), sweep);
    return succeeded && alerted && readAll;
  } finally {
    await saveTries(context.home, stateFile, entries);
  }
}

async function refusedRuns(client: Client, threads: StoppedThread[], { print }: StartContext): Promise<RefusedRun[]> {
  const found: RefusedRun[] = [];
  for (const thread of threads) {
    try {
      found.push({ thread, ...scheduledRun(await readThreadRuns(client, thread.id), thread.latestRunId!) });
    } catch (error) {
      print(`${thread.title} (${thread.id}): could not read its runs: ${(error as Error).message}`);
    }
  }
  return found;
}

async function lostChecks(client: Client, runs: RefusedRun[], { stillRefused }: StartContext): Promise<RefusedCheck[]> {
  const tasks = await listScheduledTasks(client);
  const latestRuns = new Map((await stillRefused()).map(({ id, latestRunId }) => [id, latestRunId]));
  return runs.filter(({ thread }) => latestRuns.get(thread.id) === thread.latestRunId).flatMap((run) => {
    const task = tasks.find(({ id }) => id === run.taskId);
    if (!task || !lostItsRun(task, run.requestedAt)) return [];
    return { ...run, title: task.title, name: `${task.title} (${run.thread.id})`, plannedAt: task.schedule.runAt! };
  }).sort((a, b) => Date.parse(a.plannedAt) - Date.parse(b.plannedAt));
}

function lostItsRun({ enabled, schedule, nextRunAt, lastRunAt }: ScheduledTask, requestedAt: string): boolean {
  return enabled && schedule.type === "once" && !nextRunAt && Date.parse(lastRunAt ?? "") <= Date.parse(requestedAt);
}

function reportWaiting(checks: RefusedCheck[], { disk, now, print }: StartSweep): StartOutcome {
  for (const { name } of checks.filter((check) => !stale(check, now))) print(`${name}: waits for room. ${disk.message.split("\n")[0]}`);
  return { succeeded: true };
}

async function startNext(client: Client, checks: RefusedCheck[], sweep: StartSweep): Promise<StartOutcome> {
  const { entries, now, print } = sweep;
  let succeeded = true;
  for (const check of checks.filter((candidate) => !stale(candidate, now))) {
    const entry = entries[check.runId]!;
    if (entry.tries >= maxStartTries) continue;
    try {
      if (!(await lostChecks(client, [check], sweep)).length) continue;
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

async function alertOverdue(client: Client, checks: RefusedCheck[], sweep: StartSweep): Promise<boolean> {
  const { entries, disk, env, now, print } = sweep;
  const late = checks.filter(({ runId, plannedAt }) => now - Date.parse(plannedAt) >= alertAfterMs && !entries[runId]!.alerted);
  const overdue = late.length ? await lostChecks(client, late, sweep) : [];
  if (!overdue.length) return true;
  const count = overdue.length === 1 ? "1 scheduled check" : `${overdue.length} scheduled checks`;
  const list = overdue.map((check) => `- ${check.name}, planned for ${check.plannedAt}: ${nextStep(check, sweep)}`).join("\n");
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

function scheduledRun({ runs, messages }: ThreadRuns, latestRunId: string): Omit<RefusedRun, "thread"> {
  const latest = runs.find(({ id }) => id === latestRunId)!;
  const resumedRunId = resumeCommand.exec(latest.userMessageId)?.[1];
  const run = runs.find(({ id }) => id === resumedRunId) ?? latest;
  return { runId: run.id, requestedAt: run.requestedAt, taskId: messages.find(({ id }) => id === run.userMessageId)?.scheduledTaskId };
}

function startAgain(client: Client, { title, thread, runId }: RefusedCheck, tries: number): Promise<void> {
  const start = { threadId: thread.id, runId, commandId: `hedge-start-resume:${runId}:${tries}` };
  if (thread.lastErrorCode === preparationFailedCode) return retryPreparation(client, start);
  const text = `Your scheduled run "${title}" did not start at its time, because this machine had no room for its checkout. There is room now. Do what its prompt asks: it is the last scheduled message above.`;
  return sendContinue(client, { ...start, continuesRun: false, text });
}

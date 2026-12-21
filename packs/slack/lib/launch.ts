import { isNodeName } from "../../../src/hub/names.ts";
import { onHost } from "../../../src/hub/ssh.ts";
import { threadUrl, UnansweredLaunch, type Steered, type SteerRequest, type SteerState } from "../../../src/integrations/t3/index.ts";
import type { Threads } from "../../../src/sdk/index.ts";
import type { DiskStatus } from "../../base/lib/disk.ts";
import { recordedSlackStart, recordSlackStart, slackThreadId } from "../../base/lib/slack-started.ts";
import { spawnText } from "../../hub/lib/hub-job.ts";
import type { Started } from "./trigger.ts";

export type Run = (argv: string[], input?: string, options?: { timeoutMs: number; signal?: AbortSignal }) => Promise<{ code: number; stdout: string; stderr: string }>;
export type Claim = { box: string; environmentId?: string };
/** noRoom: the machine refused before it asked T3, because its disk is below the start floor. */
export type Failed = { failed: string; claim?: Claim; reachedT3?: true; unanswered?: true; noRoom?: true; lost?: true; withdrawn?: true };
export type Timer = (fire: () => void, ms: number) => { cancel(): void };
export type LaunchRequest = { title: string; prompt: string; commandId: string; claim?: Claim; replay?: boolean; pinned?: true; modelRole?: string };
export type SendRequest = SteerRequest & { where: string };
export type SendAnswer = Steered | { failed: string; upgrading?: true; notSent?: true; unknown?: true };
export type Send = (request: SteerRequest) => Promise<SendAnswer>;
export type Launch = ((request: LaunchRequest, beforeDispatch?: () => Promise<boolean>) => Promise<Started | Failed>) & {
  release?: (claim: Claim) => Promise<void>;
  title?: (started: Started) => Promise<string>;
  send?: (request: SendRequest) => Promise<SendAnswer>;
  place?: () => Claim;
  canReply?: true;
};

const withdrawn = { failed: "launch permission was withdrawn", withdrawn: true } as const;

export const thisMachine = "this machine";

export const titleWaitMs = 60_000;

export const realTimer: Timer = (fire, ms) => {
  const id = setTimeout(fire, ms);
  return { cancel: () => clearTimeout(id) };
};

export const timedOutCode = 124;

export function spawnRunner(timer: Timer = realTimer): Run {
  return async (argv, input, options) => {
    try {
      if (options) {
        const result = await spawnText(argv, process.env, { ...options, stdin: input, after: (ms, fire) => timer(fire, ms).cancel });
        if (result.code !== timedOutCode) return result;
        const reason = options.signal?.aborted ? "stopped" : `timed out after ${options.timeoutMs / 1000} s`;
        return { ...result, stderr: `${result.stderr}${reason}\n` };
      }
      const child = Bun.spawn(argv, { env: process.env, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    } catch (error) {
      return { code: 127, stdout: "", stderr: (error as Error).message };
    }
  };
}

export const spawnRun = spawnRunner();

const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";
const why = (result: { code: number; stderr: string; stdout: string }) => lastLine(result.stderr) || lastLine(result.stdout) || `exit ${result.code}`;

export function launchHere(threads: Threads, room: () => DiskStatus, home: string, send?: Send): Launch {
  const launch: Launch = async ({ title, prompt, commandId, replay, claim, pinned, modelRole = "implementation" }, beforeDispatch) => {
    if ((replay || pinned) && claim) return { failed: `${claim.box} is no longer where this hub starts threads`, lost: true };
    const disk = replay ? undefined : room();
    if (disk?.critical) return { failed: disk.message.replaceAll("\n", " "), noRoom: true };
    if (beforeDispatch && !(await beforeDispatch())) return withdrawn;
    const chosen = slackThreadId(commandId);
    let threadId: string | undefined;
    try {
      if (!replay || await recordedSlackStart(home, chosen)) {
        threadId = chosen;
        await recordSlackStart(home, chosen);
      }
    } catch (error) { return { failed: `Hedge could not record the Slack start: ${(error as Error).message}` }; }
    let started: { id: string; url?: string };
    try {
      started = await threads.start({ key: commandId, threadId, title, prompt, modelRole, generateTitle: true, runtimeMode: "auto" });
    } catch (error) {
      return error instanceof UnansweredLaunch ? { failed: error.message, reachedT3: true } : { failed: (error as Error).message };
    }
    try { if (started.id !== threadId) await recordSlackStart(home, started.id); } catch (error) { return { failed: `Hedge could not record the Slack start of thread ${started.id}: ${(error as Error).message}`, reachedT3: true }; }
    return { threadId: started.id, url: started.url, where: thisMachine };
  };
  launch.title = ({ threadId }) => threads.title({ id: threadId, waitMs: titleWaitMs });
  if (send) launch.send = async ({ where, ...request }) => (where === thisMachine ? send(request) : { gone: `${where} is not this machine` });
  launch.canReply = true;
  return launch;
}

const boxSpawnLimitMs = 40 * 60_000;
const boxCommandLimitMs = 5 * 60_000;

export function launchOnBox(hedge: string, run: Run, signal?: AbortSignal): Launch {
  const launch: Launch = async ({ claim: held, pinned: _, ...request }, beforeDispatch) => {
    let claim = held;
    if (!claim) {
      const spawned = await run([hedge, "box", "spawn"], undefined, { timeoutMs: boxSpawnLimitMs, signal });
      if (spawned.code !== 0) return { failed: `hedge box spawn: ${why(spawned)}` };
      const [box, environmentId] = lastLine(spawned.stdout).split(/\s+/);
      if (!box) return { failed: "hedge box spawn printed no box" };
      claim = { box, environmentId };
    }
    if (beforeDispatch && !(await beforeDispatch())) return { ...withdrawn, claim };
    const ran = await run([hedge, "box", "run", claim.box, "--", "hedge", "slack-trigger", "launch"], JSON.stringify(request), { timeoutMs: boxCommandLimitMs, signal });
    const answer = ran.code === timedOutCode ? {} : answerOf(lastLine(ran.stdout));
    if (ran.code === 0 && answer.threadId) return { threadId: answer.threadId, url: claim.environmentId ? threadUrl(claim.environmentId, answer.threadId) : undefined, where: claim.box };
    const failed = `hedge slack-trigger launch on ${claim.box}: ${answer.failed ?? why(ran)}`;
    return answer.reachedT3 ? { failed, claim, reachedT3: true } : answer.failed === undefined ? { failed, claim, unanswered: true } : { failed, claim };
  };
  launch.release = async (claim) => {
    const released = await run([hedge, "box", "release", claim.box], undefined, { timeoutMs: boxCommandLimitMs, signal });
    if (released.code !== 0) throw new Error(`hedge box release ${claim.box}: ${why(released)}`);
  };
  launch.title = async ({ threadId, where }) => titleOf(where, await run([hedge, "box", "run", where, "--", "hedge", "slack-trigger", "title"], JSON.stringify({ threadId }), { timeoutMs: titleWaitMs, signal }));
  return launch;
}

export const nodeLaunchLimitMs = 300_000;
const keepAlive = ["-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3"];
const notConnected = /^ssh: (connect to host \S+ port \d+: |Could not resolve hostname )/m;

/**
 * Starts each thread on the next node in turn; turn() hands out the turns and keeps them across restarts.
 * A failed launch moves on only when it never reached the node, or the node had no room to start, and no earlier try there may have reached T3.
 * Any other failure, such as a dropped connection or a timeout, keeps the launch on that node and replays it, so T3 starts one thread.
 * A claim from another mode, such as a box, does not hold here.
 */
export function launchOnNodes(nodes: string[], run: Run, turn: () => number): Launch {
  const launch: Launch = async ({ claim, pinned, ...request }, beforeDispatch) => {
    const replay = request.replay === true || pinned === true;
    const held = claim && nodes.includes(claim.box) ? claim.box : undefined;
    if (replay && !held) return { failed: claim ? `${claim.box} is no longer one of slack.nodes` : "Hedge saved no node for this launch", lost: true };
    if (beforeDispatch && !(await beforeDispatch())) return withdrawn;
    const node = held ?? nodes[turn() % nodes.length]!;
    const ran = await run(onHost(node, ["slack-trigger", "launch"], keepAlive), JSON.stringify(held ? { ...request, ...(replay ? { replay: true } : {}) } : { ...request, replay: undefined }), { timeoutMs: nodeLaunchLimitMs });
    const answer = answerOf(lastLine(ran.stdout));
    if (ran.code === 0 && answer.threadId) return { threadId: answer.threadId, url: answer.url, where: node };
    const failed = `hedge slack-trigger launch on ${node}: ${answer.failed ?? why(ran)}`;
    const replaying = held !== undefined && replay;
    if (!replaying && (answer.noRoom || (answer.failed === undefined && notConnected.test(ran.stderr)))) return { failed };
    return { failed, claim: { box: node }, ...(answer.reachedT3 || answer.failed === undefined ? { reachedT3: true as const } : {}) };
  };
  launch.place = () => ({ box: nodes[turn() % nodes.length]! });
  launch.send = async ({ where, beforeDispatch, ...request }) => {
    if (!isNodeName(where) || !nodes.includes(where)) return { gone: `${where} is not one of slack.nodes` };
    if (beforeDispatch && !(await beforeDispatch())) return { revoked: "the sender withdrew the message before it was sent" };
    const command = ["slack-trigger", "send", ...(request.openOnly ? [openOnlyFlag] : [])];
    const ran = await run(onHost(where, command, keepAlive), JSON.stringify(request), { timeoutMs: nodeLaunchLimitMs });
    if (ran.code === 2 && `${ran.stdout}\n${ran.stderr}`.includes(usagePrefix)) return { failed: `${where} runs a Hedge without hedge slack-trigger ${command.slice(1).join(" ")}`, upgrading: true, notSent: true };
    const answer = sendAnswerOf(lastLine(ran.stdout));
    if (answer && !("failed" in answer) && ran.code === 0) return answer;
    const failed = `hedge slack-trigger send on ${where}: ${answer && "failed" in answer ? answer.failed : why(ran)}`;
    if (answer && "failed" in answer) return { failed, ...(answer.notSent ? { notSent: true as const } : { unknown: true as const }) };
    return answer ? { failed, unknown: true } : { failed, ...(notConnected.test(ran.stderr) ? { notSent: true as const } : { unknown: true as const }) };
  };
  launch.title = async ({ threadId, where }) => {
    if (!nodes.includes(where)) throw new Error(`${where} is not one of slack.nodes`);
    return titleOf(where, await run(onHost(where, ["slack-trigger", "title"], keepAlive), JSON.stringify({ threadId }), { timeoutMs: titleWaitMs }));
  };
  launch.canReply = true;
  return launch;
}

export const usagePrefix = "Usage: hedge slack-trigger";
export const openOnlyFlag = "--open-only";
const steerStates: SteerState[] = ["accepted", "queued", "held", "reopened", "closed"];
const isSteerState = (value: unknown): value is SteerState => steerStates.includes(value as SteerState);

function sendAnswerOf(line: string): SendAnswer | undefined {
  try {
    const value = JSON.parse(line) as { sent?: unknown; title?: unknown; gone?: unknown; refused?: unknown; retry?: unknown; failed?: unknown; notSent?: unknown };
    if (isSteerState(value.sent)) return { sent: value.sent, ...(typeof value.title === "string" && value.title.trim() ? { title: value.title } : {}) };
    if (typeof value.gone === "string") return { gone: value.gone };
    if (typeof value.refused === "string") return { refused: value.refused };
    if (typeof value.retry === "string") return { retry: value.retry };
    return typeof value.failed === "string" ? { failed: value.failed, ...(value.notSent === true ? { notSent: true as const } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

function titleOf(where: string, ran: { code: number; stdout: string; stderr: string }): string {
  try {
    const { title } = JSON.parse(lastLine(ran.stdout)) as { title?: unknown };
    if (ran.code === 0 && typeof title === "string" && title.trim()) return title;
  } catch {}
  throw new Error(`hedge slack-trigger title on ${where}: ${why(ran)}`);
}

function answerOf(line: string): { threadId?: string; url?: string; failed?: string; reachedT3?: true; noRoom?: true } {
  try {
    const value = JSON.parse(line) as { threadId?: unknown; url?: unknown; failed?: unknown; reachedT3?: unknown; noRoom?: unknown };
    return {
      ...(typeof value.threadId === "string" && value.threadId ? { threadId: value.threadId } : {}),
      ...(typeof value.url === "string" && value.url.startsWith("https://") ? { url: value.url } : {}),
      ...(typeof value.failed === "string" ? { failed: value.failed } : {}),
      ...(value.reachedT3 === true ? { reachedT3: true } : {}),
      ...(value.noRoom === true ? { noRoom: true } : {}),
    };
  } catch {
    return {};
  }
}

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export type WaitCall = { tool_name?: string; tool_input?: Record<string, unknown>; transcript_path?: string; agent_id?: unknown };

type Block = { type?: string; id?: string; name?: string; tool_use_id?: unknown; content?: unknown };
type Entry = {
  type?: string;
  message?: { content?: unknown };
  origin?: { kind?: unknown };
  attachment?: { prompt?: unknown; origin?: { kind?: unknown } };
  toolUseResult?: { agentId?: unknown; backgroundTaskId?: unknown; taskId?: unknown };
};
type Finished = { status: string; outputFile?: string };
type Seen = { read: boolean; started: Set<string>; subagents: Set<string>; finished: Map<string, Finished> };
type Calls = { starts: Set<string>; stops: Set<string>; agents: Set<string>; started: Map<string, string>; stopped: Map<string, string>; launched: Map<string, string> };

const chunkSize = 64 * 1024;
const subagentShape = /^a[0-9a-f]{16}$/;
const delegatedShape = /^(?:node|thread|run):/;
const printableId = /^[\w:%.-]{1,200}$/;
const notificationStart = "<task-notification>";
const stoppedStart = "Successfully stopped task: ";
const endedStatuses = new Set(["completed", "failed", "killed", "stopped"]);
const startingTools = new Set(["Bash", "Monitor"]);
const marks = [notificationStart, '"agentId":"', '"backgroundTaskId":"', '"taskId":"', stoppedStart, '"TaskStop"', '"Agent"', '"Bash"', '"Monitor"'];

export const isBackgroundWait = (name = "") => /^mcp__t3[-_]code__t3_background_wait$/.test(name);

const fieldReason = 'Hedge blocked this call: `t3_background_wait` takes `taskIds`, a list of IDs, as in `{"taskIds": ["<id>"]}`. '
  + "Pass the ID of a background command or Monitor that this thread started and that still runs.";

function* linesFromEnd(path: string): Generator<string> {
  const file = openSync(path, "r");
  try {
    let position = fstatSync(file).size;
    let tail: Buffer[] = [];
    while (position > 0) {
      const size = Math.min(chunkSize, position);
      position -= size;
      const chunk = Buffer.alloc(size);
      readSync(file, chunk, 0, size, position);
      let end = size;
      for (let newline = chunk.lastIndexOf(10, end - 1); newline >= 0; newline = end > 0 ? chunk.lastIndexOf(10, end - 1) : -1) {
        yield Buffer.concat([chunk.subarray(newline + 1, end), ...tail]).toString("utf8");
        tail = [];
        end = newline;
      }
      tail.unshift(chunk.subarray(0, end));
    }
    yield Buffer.concat(tail).toString("utf8");
  } finally {
    closeSync(file);
  }
}

function parse(line: string): Entry | undefined {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function notificationOf(entry: Entry): string | undefined {
  const content = entry.message?.content;
  if (entry.type === "user" && entry.origin?.kind === "task-notification" && typeof content === "string") return content;
  const { attachment } = entry;
  if (entry.type === "attachment" && attachment?.origin?.kind === "task-notification" && typeof attachment.prompt === "string") return attachment.prompt;
  return undefined;
}

function stoppedTaskOf(block: Block): string | undefined {
  if (typeof block.content !== "string") return undefined;
  try {
    const result = JSON.parse(block.content);
    return typeof result?.task_id === "string" ? result.task_id : undefined;
  } catch {
    return undefined;
  }
}

function startedTaskOf(entry: Entry): string | undefined {
  const result = entry.toolUseResult;
  const id = result?.backgroundTaskId ?? result?.taskId;
  return typeof id === "string" ? id : undefined;
}

function callsIn(entry: Entry, calls: Calls) {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return;
  const results = (content as Block[]).filter((block) => block?.type === "tool_result");
  const agentId = entry.toolUseResult?.agentId;
  const startedTask = startedTaskOf(entry);
  for (const block of content as Block[]) {
    if (block?.type === "tool_use" && block.id && startingTools.has(block.name ?? "")) calls.starts.add(block.id);
    if (block?.type === "tool_use" && block.id && block.name === "TaskStop") calls.stops.add(block.id);
    if (block?.type === "tool_use" && block.id && block.name === "Agent") calls.agents.add(block.id);
    if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    const stopped = stoppedTaskOf(block);
    if (stopped) calls.stopped.set(block.tool_use_id, stopped);
    if (results.length !== 1) continue;
    if (typeof agentId === "string") calls.launched.set(block.tool_use_id, agentId);
    if (startedTask) calls.started.set(block.tool_use_id, startedTask);
  }
}

function seenIn(path: string | undefined): Seen {
  const seen: Seen = { read: false, started: new Set(), subagents: new Set(), finished: new Map() };
  if (!path) return seen;
  const calls: Calls = { starts: new Set(), stops: new Set(), agents: new Set(), started: new Map(), stopped: new Map(), launched: new Map() };
  try {
    for (const line of linesFromEnd(path)) {
      if (!marks.some((mark) => line.includes(mark))) continue;
      const entry = parse(line);
      if (!entry) continue;
      callsIn(entry, calls);
      const text = notificationOf(entry);
      if (!text?.trimStart().startsWith(notificationStart)) continue;
      const id = text.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
      const status = text.match(/<status>([^<]+)<\/status>/)?.[1];
      if (id && status && endedStatuses.has(status)) seen.finished.set(id, { status, outputFile: text.match(/<output-file>([^<]+)<\/output-file>/)?.[1] });
    }
  } catch {
    return { read: false, started: new Set(), subagents: new Set(), finished: new Map() };
  }
  seen.read = true;
  for (const [callId, id] of calls.started) if (calls.starts.has(callId)) seen.started.add(id);
  for (const [callId, id] of calls.launched) if (calls.agents.has(callId)) seen.subagents.add(id);
  for (const [callId, id] of calls.stopped) if (calls.stops.has(callId) && !seen.finished.has(id)) seen.finished.set(id, { status: "stopped" });
  return seen;
}

const named = (id: string) => (printableId.test(id) ? `\`${id}\`` : "An ID with characters that no task ID has");

function problemWith(id: string, seen: Seen, knowsEveryStart: boolean): string | undefined {
  if (delegatedShape.test(id)) {
    return `${named(id)} is a delegated task. T3 wakes this thread when it ends: follow the \`next\` step its \`delegate_task\` answer gave and end the turn, `
      + "or call `t3_thread_wait` on its child thread when this turn needs the result.";
  }
  if (seen.subagents.has(id) || subagentShape.test(id)) {
    return `${named(id)} is a subagent. Claude Code tells this thread when it ends, so keep working or end the turn; `
      + "start a subagent with `run_in_background: false` when this turn needs its result.";
  }
  const done = seen.finished.get(id);
  if (done) return `That task finished: ${named(id)} ended (${done.status}). Read its output now${done.outputFile ? ` in ${done.outputFile}` : ""}; there is nothing to wait for.`;
  if (!knowsEveryStart || seen.started.has(id)) return undefined;
  return `${named(id)} is no task this session started: no Bash or Monitor call here returned that ID. `
    + "Take the ID from the result of the call that started the task, after that call returns. "
    + "A command put in the background with `&` registers no task: start it with `run_in_background: true`, or wait for it in one blocking call.";
}

export function backgroundWaitRisk(call: WaitCall, provider: string): string | undefined {
  const input = call.tool_input ?? {};
  const { taskIds } = input;
  if (!Array.isArray(taskIds) || taskIds.length === 0 || taskIds.some((id) => typeof id !== "string")) return fieldReason;
  if (input.waiting === false) return undefined;
  const seen = seenIn(call.transcript_path);
  const knowsEveryStart = provider === "claude" && seen.read && call.agent_id === undefined;
  const problems = (taskIds as string[]).map((id) => problemWith(id, seen, knowsEveryStart));
  if (problems.some((problem) => problem === undefined)) return undefined;
  return `Hedge blocked this call: ${problems.join(" ")}`;
}

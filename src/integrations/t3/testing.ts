import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LinkedEnvironment } from "./environments.ts";
import type { ShellSnapshot, TurnItem } from "./threads.ts";

export type ToolHandler = (name: string, args: Record<string, unknown>) => unknown;

export type T3Fixture = {
  shell: ShellSnapshot;
  archived?: ShellSnapshot;
  turnItems?: Record<string, TurnItem[]>;
  projections?: Record<string, object>;
  history?: Record<string, TurnItem[][]>;
  resolutions?: Resolution[];
  links?: LinkedEnvironment[];
  tools?: ToolHandler;
  rpc?: (tag: string, payload: unknown) => unknown;
  stream?: (tag: string) => unknown;
  exit?: (tag: string, payload: unknown) => unknown;
  loseAnswer?: (tag: string, payload: unknown) => boolean;
  failRevoke?: true;
  environmentId?: string;
};

export type T3Stub = {
  home: string;
  origin: string;
  cliCalls(): Promise<string[]>;
  rpcTags: string[];
  httpReads: string[];
  rpcCalls: { tag: string; payload: unknown }[];
  threads: LaunchedThread[];
  toolCalls: { name: string; args: Record<string, unknown> }[];
  resolve(resolution: Resolution): void;
  stop(): Promise<void>;
};

const isText = (value: unknown) => typeof value === "string" && value !== "";

function isModelSelection(value: unknown) {
  if (typeof value !== "object" || value === null) return false;
  const { instanceId, model, options, ...rest } = value as Record<string, unknown>;
  const option = (entry: unknown) => typeof entry === "object" && entry !== null && Object.keys(entry).sort().join() === "id,value" && isText((entry as { id: unknown }).id) && isText((entry as { value: unknown }).value);
  return isText(instanceId) && isText(model) && Object.keys(rest).length === 0 && (options === undefined || (Array.isArray(options) && options.every(option)));
}

const runtimeModes = ["approval-required", "auto-accept-edits", "auto", "full-access"];

export type LaunchedThread = { id: string; title: string; prompt: string; modelSelection: unknown; runtimeMode: string };

export const shellToken = "shell-token";
export const mcpToken = "mcp-token";
export const mcpOperateToken = "mcp-operate-token";

const runningLine = "t3-stub-running";

const fakeCli = (failRevoke = false) => `[ $# -eq 0 ] && { echo ${runningLine}; read -r _; exit 0; }
echo "$*" >> "$(dirname "$0")/cli.log"
case "$*" in
  *"auth session issue"*mcp-client*orchestration:operate*) echo '{"sessionId":"mcp-session","token":"${mcpOperateToken}"}' ;;
  *"auth session issue"*mcp-client*) echo '{"sessionId":"mcp-session","token":"${mcpToken}"}' ;;
  *"auth session issue"*) echo 'issued {"sessionId":"shell-session","token":"${shellToken}"}' ;;
  *"auth session revoke"*) ${failRevoke ? "echo 'revoke refused' >&2; exit 1" : ":"} ;;
esac
`;

export type Resolution = { thread: string; request: string; command: string | null; answers?: Record<string, string | string[]>; resolvedAt?: string };

export function writeT3EventStore(path: string, resolutions: Resolution[]) {
  const db = new Database(path);
  db.run(`create table if not exists orchestration_events (sequence integer primary key autoincrement, aggregate_kind text not null, stream_id text not null,
    event_type text not null, command_id text, payload_json text not null)`);
  for (const { thread, request, command, answers = { "0": "yes" }, resolvedAt } of resolutions) {
    db.run("insert into orchestration_events (aggregate_kind, stream_id, event_type, command_id, payload_json) values ('thread', ?, 'runtime-request.updated', null, ?)", [thread, JSON.stringify({ id: request, status: "pending" })]);
    const resolved = { id: request, status: "resolved", ...(resolvedAt === undefined ? {} : { resolvedAt }), answers };
    db.run("insert into orchestration_events (aggregate_kind, stream_id, event_type, command_id, payload_json) values ('thread', ?, 'runtime-request.updated', ?, ?)", [thread, command, JSON.stringify(resolved)]);
  }
  db.close();
  return path;
}

export class ToolRefusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export async function startT3Stub(fixture: T3Fixture): Promise<T3Stub> {
  const home = await mkdtemp(join(tmpdir(), "hedge-t3-"));
  const userdata = join(home, ".t3", "userdata");
  await mkdir(userdata, { recursive: true });
  if (fixture.resolutions) writeT3EventStore(join(userdata, "statev2.sqlite"), fixture.resolutions);
  const rpcTags: string[] = [];
  const httpReads: string[] = [];
  const rpcCalls: T3Stub["rpcCalls"] = [];
  const toolCalls: T3Stub["toolCalls"] = [];
  const launchReceipts = new Map<string, unknown>();
  const threads: LaunchedThread[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      const bearer = request.headers.get("authorization");
      if (url.pathname === "/mcp") {
        const operates = bearer === `Bearer ${mcpOperateToken}`;
        return operates || bearer === `Bearer ${mcpToken}` ? mcp(request, fixture, toolCalls, operates) : new Response(null, { status: 401 });
      }
      if (bearer !== `Bearer ${shellToken}` || request.headers.get("x-t3-orchestration-protocol") !== "2") return new Response(null, { status: 401 });
      if (url.pathname === "/ws") return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      if (url.pathname === "/api/orchestration/shell") return Response.json(fixture.shell);
      if (url.pathname === "/.well-known/t3/environment" && fixture.environmentId) return Response.json({ environmentId: fixture.environmentId });
      const bounded = url.pathname.match(/^\/api\/orchestration\/threads\/([^/]+)\/bounded$/);
      if (bounded) {
        httpReads.push(url.pathname);
        const id = decodeURIComponent(bounded[1]!);
        const projection = fixture.projections?.[id];
        if (projection) return Response.json({ projection, historyCursor: null, hasMoreHistory: false });
        const items = fixture.turnItems?.[id];
        const older = fixture.history?.[id] ?? [];
        return items ? Response.json({ projection: { visibleTurnItems: items }, historyCursor: older.length ? `page-${older.length - 1}` : null, hasMoreHistory: older.length > 0 }) : new Response(null, { status: 404 });
      }
      const history = url.pathname.match(/^\/api\/orchestration\/threads\/([^/]+)\/history$/);
      if (history) {
        httpReads.push(`${url.pathname}${url.search}`);
        const pages = fixture.history?.[decodeURIComponent(history[1]!)] ?? [];
        const index = Number(url.searchParams.get("cursor")?.match(/^page-(\d+)$/)?.[1] ?? Number.NaN);
        const page = pages[index];
        return page ? Response.json({ items: page, hasMoreHistory: index > 0, nextCursor: index > 0 ? `page-${index - 1}` : null }) : new Response(null, { status: 400 });
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(socket, raw) {
        const message = JSON.parse(String(raw));
        if (message._tag !== "Request") return;
        rpcTags.push(message.tag);
        rpcCalls.push({ tag: message.tag, payload: message.payload });
        const recorded = fixture.exit?.(message.tag, message.payload);
        if (recorded && fixture.loseAnswer?.(message.tag, message.payload)) return socket.close();
        if (recorded) return void socket.send(JSON.stringify({ _tag: "Exit", requestId: message.id, exit: recorded }));
        const streamed = fixture.stream?.(message.tag);
        if (streamed) return void socket.send(JSON.stringify({ _tag: "Chunk", requestId: message.id, values: [streamed] }));
        const receipt = message.tag === "orchestration.launchThread" ? launchReceipts.get(message.payload.commandId) : undefined;
        const refused = message.tag === "orchestration.launchThread" && (!isModelSelection(message.payload.modelSelection) || !runtimeModes.includes(message.payload.runtimeMode));
        const value = refused ? undefined : receipt ?? (message.tag === "orchestration.getArchivedShellSnapshot" ? fixture.archived ?? { projects: [], threads: [] }
          : message.tag === "peerLinks.list" ? { links: fixture.links ?? [] } : fixture.rpc?.(message.tag, message.payload));
        if (message.tag === "orchestration.launchThread" && value && !receipt) {
          launchReceipts.set(message.payload.commandId, value);
          threads.push({ id: (value as { threadId: string }).threadId, title: message.payload.title, prompt: message.payload.initialMessage?.text, modelSelection: message.payload.modelSelection, runtimeMode: message.payload.runtimeMode });
        }
        if (fixture.loseAnswer?.(message.tag, message.payload)) return socket.close();
        void Promise.resolve(value).then((answer) => {
          const exit = answer ? { _tag: "Success", value: answer } : { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: "UnknownMethod" } } };
          socket.send(JSON.stringify({ _tag: "Exit", requestId: message.id, exit }));
        });
      },
    },
  });
  const cli = join(home, "t3-server.js");
  await writeFile(cli, fakeCli(fixture.failRevoke));
  const serverProcess = Bun.spawn(["sh", cli], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  await untilRunning(serverProcess.stdout);
  const origin = `http://127.0.0.1:${server.port}`;
  await writeFile(join(userdata, "server-runtime.json"), JSON.stringify({ pid: serverProcess.pid, origin }));
  return {
    home,
    origin,
    rpcTags,
    httpReads,
    rpcCalls,
    threads,
    toolCalls,
    resolve: (resolution) => void writeT3EventStore(join(userdata, "statev2.sqlite"), [resolution]),
    cliCalls: async () => (await readFile(join(home, "cli.log"), "utf8").catch(() => "")).split("\n").filter(Boolean),
    async stop() {
      serverProcess.kill();
      await server.stop(true);
      await rm(home, { recursive: true, force: true });
    },
  };
}

async function untilRunning(stdout: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes(runningLine)) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The T3 stub server ended before it ran");
    seen += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
}

const writingTools = ["t3_thread_send"];

async function mcp(request: Request, fixture: T3Fixture, toolCalls: T3Stub["toolCalls"], operates: boolean): Promise<Response> {
  const body = await request.json() as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
  if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }, { headers: { "mcp-session-id": "mcp-stub-session" } });
  if (request.headers.get("mcp-session-id") !== "mcp-stub-session") return new Response(null, { status: 404 });
  if (body.method !== "tools/call") return new Response(null, { status: 202 });
  const { name, arguments: args } = body.params!;
  toolCalls.push({ name, args });
  try {
    checkToolArguments(name, args);
    if (writingTools.includes(name) && !operates) throw new ToolRefusal("capability_denied", "This tool changes the environment, and this MCP client was approved for read-only access.");
    const value = fixture.tools?.(name, args);
    if (value === undefined) throw new ToolRefusal("invalid_request", `no stub for ${name}`);
    return events({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  } catch (error) {
    const code = error instanceof ToolRefusal ? error.code : "orchestration_error";
    return events({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code, message: (error as Error).message }) }] } });
  }
}

type ArgumentRule = (value: unknown) => boolean;

const isString: ArgumentRule = (value) => typeof value === "string" && value.length > 0;
const isBoolean: ArgumentRule = (value) => typeof value === "boolean";
const nonNegativeInt: ArgumentRule = (value) => Number.isInteger(value) && (value as number) >= 0;
const positiveInt: ArgumentRule = (value) => Number.isInteger(value) && (value as number) >= 1;
const pageLimit: ArgumentRule = (value) => positiveInt(value) && (value as number) <= 100;

const toolContracts: Record<string, { required: string[]; rules: Record<string, ArgumentRule> }> = {
  t3_thread_list: {
    required: [],
    rules: {
      environmentId: isString, projectId: isString, allProjects: isBoolean, statuses: Array.isArray, titleContains: isString,
      settled: isBoolean, snoozed: isBoolean, includeSubagents: isBoolean, cursor: nonNegativeInt, limit: pageLimit,
    },
  },
  t3_thread_read: {
    required: ["threadId"],
    rules: {
      environmentId: isString, threadId: isString, itemId: isString, textOffset: nonNegativeInt,
      view: (value) => value === "messages" || value === "activity", afterPosition: nonNegativeInt,
      limit: positiveInt, runLimit: positiveInt, maxCharsPerItem: positiveInt,
    },
  },
  t3_project_list: { required: [], rules: { environmentId: isString, cursor: nonNegativeInt, limit: pageLimit } },
  t3_thread_send: {
    required: ["threadId", "message"],
    rules: {
      environmentId: isString, threadId: isString, message: isString, freshContext: isBoolean, clientRequestId: isString,
      mode: (value) => ["auto", "queue", "steer", "restart"].includes(value as string),
    },
  },
};

function checkToolArguments(name: string, args: Record<string, unknown>): void {
  const contract = toolContracts[name];
  if (!contract) return;
  const missing = contract.required.find((key) => args[key] === undefined);
  if (missing) throw new ToolRefusal("invalid_request", `Invalid ${name} arguments: ${missing} is required`);
  for (const [key, value] of Object.entries(args)) {
    const rule = contract.rules[key];
    if (!rule) throw new ToolRefusal("invalid_request", `Invalid ${name} arguments: unknown ${key}`);
    if (!rule(value)) throw new ToolRefusal("invalid_request", `Invalid ${name} arguments: ${key} ${JSON.stringify(value)}`);
  }
}

function events(message: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

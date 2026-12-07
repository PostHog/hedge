import { gatewayGroup, type Fetch } from "./client.ts";
import { signInCode } from "./sign-in-lost.ts";

const protocolVersion = "2025-06-18";

export type RouteReach = { gateway: { url: string; credential: string }; fetch: Fetch; signal?: AbortSignal };
export type RouteAnswer = { text: string; structured?: unknown };
export type Route = { call(tool: string, args: Record<string, unknown>): Promise<RouteAnswer>; close(): Promise<void>; session?: string };

export class ToolRefusal extends Error {
  constructor(readonly route: string, readonly tool: string, readonly said: string) {
    super(`${route} ${tool}: ${said.slice(0, 300)}`);
  }
}

export async function openRoute({ gateway, fetch, signal }: RouteReach, route: string, client: string): Promise<Route> {
  const endpoint = `${gateway.url}/mcphub/mcp/${gatewayGroup}`;
  const base = { authorization: `Bearer ${gateway.credential}`, accept: "application/json, text/event-stream" };
  let session: Record<string, string> = {};
  const working = () => AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
  const send = async (method: string, body?: Record<string, unknown>, within = working()) => {
    const init = { method, headers: { ...base, ...session, ...(body && { "content-type": "application/json" }) }, ...(body && { body: JSON.stringify({ jsonrpc: "2.0", ...body }) }), signal: within };
    const response = await fetch(endpoint, init)
      .catch((error: Error) => { throw new Error(`Cannot reach the MCP gateway at ${gateway.url}: ${error.message}. On the hub, run: hedge mcp-gateway doctor`); });
    if (response.status === 401 || response.status === 403) throw new Error("The MCP gateway refused the hub's key. Run hedge apply on the hub.");
    if (!response.ok) throw new Error(`The MCP gateway answered ${body?.method ?? method} with HTTP ${response.status}.`);
    return response;
  };
  const opened = await send("POST", { id: 0, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: client, version: "1" } } });
  const id = opened.headers.get("mcp-session-id");
  session = { ...(id && { "mcp-session-id": id }), "mcp-protocol-version": protocolVersion };
  const close = async () => void (id && (await send("DELETE", undefined, AbortSignal.timeout(5_000)).then((response) => response.text()).catch(() => undefined)));
  await opened.text().then(() => send("POST", { method: "notifications/initialized" })).then((response) => response.text()).catch(async (error) => {
    await close();
    throw error;
  });
  let next = 1;
  return {
    async call(tool, args) {
      const body = (await jsonOf(await send("POST", { id: next++, method: "tools/call", params: { name: `${route}-${tool}`, arguments: args } }))) as {
        result?: { content?: unknown; isError?: boolean; structuredContent?: unknown }; error?: { message?: unknown };
      } | null;
      if (typeof body?.error?.message === "string") throw failure(`${route} ${tool}: ${body.error.message}`, body.error.message);
      const parts = body?.result?.content;
      if (!Array.isArray(parts) || !parts.every((part) => (part as { type?: unknown } | null)?.type === "text" && typeof (part as { text?: unknown }).text === "string")) throw new Error(`The MCP gateway answered ${route} ${tool} in a form Hedge cannot read.`);
      const text = (parts as { text: string }[]).map((part) => part.text).join("");
      if (body!.result!.isError) throw Object.assign(new ToolRefusal(route, tool, text), signedOut([text, body!.result!.structuredContent]));
      return { text, structured: body!.result!.structuredContent };
    },
    close,
    ...(id && { session: id }),
  };
}

function failure(message: string, said: unknown): Error {
  return Object.assign(new Error(message), signedOut(said));
}

function signedOut(said: unknown): { signIn?: string } {
  const signIn = signInCode(said);
  return signIn ? { signIn } : {};
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The MCP gateway answered with invalid gateway JSON.");
  }
}

async function jsonOf(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return parsed(text);
  const events = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => parsed(line.slice("data:".length)) as { id?: unknown } | null);
  const answer = events.find((event) => event?.id !== undefined);
  if (!answer) throw new Error("The MCP gateway ended its answer early.");
  return answer;
}

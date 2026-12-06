import { gatewayGroup, type Fetch } from "./client.ts";
import { signInCode } from "./sign-in-lost.ts";

const protocolVersion = "2025-06-18";

export type RouteReach = { gateway: { url: string; credential: string }; fetch: Fetch; signal?: AbortSignal };
export type RouteAnswer = { text: string; structured?: unknown };
export type Route = { call(tool: string, args: Record<string, unknown>): Promise<RouteAnswer>; close(): Promise<void> };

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
      const body = envelopeOf(await jsonOf(await send("POST", { id: next++, method: "tools/call", params: { name: `${route}-${tool}`, arguments: args } })));
      if (body.error) throw failure(`${route} ${tool}: ${body.error.message}`, body.error.message);
      const text = body.result?.content?.map((part) => part.text ?? "").join("") ?? "";
      if (body.result?.isError) throw failure(`${route} ${tool}: ${text.slice(0, 300)}`, [text, body.result.structuredContent]);
      return { text, structured: body.result?.structuredContent };
    },
    close,
  };
}

const misshapen = "The MCP gateway sent an answer in a shape it does not use.";

type Envelope = { result?: { content?: { text?: string }[]; isError?: boolean; structuredContent?: unknown }; error?: { message: string } };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function envelopeOf(body: unknown): Envelope {
  const fits = isObject(body)
    && (body.error === undefined || (isObject(body.error) && typeof body.error.message === "string"))
    && (body.result === undefined || (isObject(body.result)
      && (body.result.content === undefined || (Array.isArray(body.result.content) && body.result.content.every((part) => isObject(part) && (part.text === undefined || typeof part.text === "string"))))));
  if (!fits) throw new Error(misshapen);
  return body as Envelope;
}

function failure(message: string, said: unknown): Error {
  const signIn = signInCode(said);
  return Object.assign(new Error(message), signIn ? { signIn } : {});
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("The MCP gateway sent an answer that is not JSON.");
  }
};

async function jsonOf(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return parsed(text);
  const events = text.split("\n").filter((line) => line.startsWith("data:")).map((line) => parsed(line.slice("data:".length)));
  if (!events.every(isObject)) throw new Error(misshapen);
  const answer = events.find((event) => event.id !== undefined);
  if (!answer) throw new Error("The MCP gateway ended its answer early.");
  return answer;
}

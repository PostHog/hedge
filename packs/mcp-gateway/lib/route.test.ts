import { afterEach, expect, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";
import { openRoute } from "./route.ts";

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

test("a route stopped while it reads the gateway's first answer still ends its session", async () => {
  const received: Array<{ method: string; session: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      received.push({ method: request.method, session: request.headers.get("mcp-session-id") });
      if (request.method === "DELETE") return new Response(null, { status: 200 });
      const body = new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("{")) });
      return new Response(body, { headers: { "content-type": "application/json", "mcp-session-id": "session-1" } });
    },
  });
  stops.push(() => void server.stop(true));
  const answered = Promise.withResolvers<void>();
  const stop = new AbortController();
  const opening = openRoute({
    gateway: { url: `http://127.0.0.1:${server.port}`, credential: "key" },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === "POST") answered.resolve();
      return response;
    },
    signal: stop.signal,
  }, "slack", "hedge-test");
  await answered.promise;
  stop.abort();
  expect(await opening.then(() => "opened", () => "stopped")).toBe("stopped");
  expect(received).toEqual([{ method: "POST", session: null }, { method: "DELETE", session: "session-1" }]);
});

test("a session close whose answer breaks off still ends quietly", async () => {
  const methods: string[] = [];
  const server = createServer((socket) => {
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString();
      if (!request.includes("\r\n\r\n")) return;
      const [head = "", body = ""] = request.split("\r\n\r\n");
      if (body.length < Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0)) return;
      request = "";
      methods.push(head.split(" ")[0]!);
      if (head.startsWith("DELETE")) return void socket.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial", () => socket.destroy());
      const id = (JSON.parse(body) as { id?: number }).id;
      const answer = id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result: {} });
      socket.write(`HTTP/1.1 ${id === undefined ? 202 : 200} OK\r\ncontent-type: application/json\r\nmcp-session-id: session-1\r\ncontent-length: ${Buffer.byteLength(answer)}\r\n\r\n${answer}`);
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  stops.push(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const route = await openRoute({ gateway: { url: `http://127.0.0.1:${port}`, credential: "key" }, fetch }, "slack", "hedge-test");
  expect(await route.close().then(() => "closed", () => "threw")).toBe("closed");
  expect(methods).toEqual(["POST", "POST", "DELETE"]);
});

function gatewayAnswering(answer: string, contentType = "application/json") {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "DELETE") return new Response(null, { status: 200 });
      const body = (await request.json()) as { id?: number; method: string };
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers: { "mcp-session-id": "session-1" } });
      if (body.method !== "tools/call") return new Response(null, { status: 202 });
      return new Response(answer.replace("ID", String(body.id)), { headers: { "content-type": contentType } });
    },
  });
  stops.push(() => void server.stop(true));
  return openRoute({ gateway: { url: `http://127.0.0.1:${server.port}`, credential: "key" }, fetch }, "slack", "hedge-test");
}

test.each([
  ["text that is not JSON and names a sign-in code", "invalid_auth", "The MCP gateway answered with invalid gateway JSON."],
  ["no result", `{"jsonrpc":"2.0","id":ID}`, "The MCP gateway answered slack slack_search in a form Hedge cannot read."],
  ["content that is not a list", `{"jsonrpc":"2.0","id":ID,"result":{"content":"invalid_auth"}}`, "The MCP gateway answered slack slack_search in a form Hedge cannot read."],
  ["a content part without text", `{"jsonrpc":"2.0","id":ID,"result":{"content":[false,{"type":"text","text":"{\\"results\\":\\"\\"}"}]}}`, "The MCP gateway answered slack slack_search in a form Hedge cannot read."],
  ["a content part that is not of type text", `{"jsonrpc":"2.0","id":ID,"result":{"content":[{"type":"resource","text":"{\\"results\\":\\"\\"}"}]}}`, "The MCP gateway answered slack slack_search in a form Hedge cannot read."],
])("a tool answer with %s fails with a fixed message and no sign-in code", async (_, answer, message) => {
  const route = await gatewayAnswering(answer);
  const failed = await route.call("slack_search", {}).then(() => undefined, (error: Error & { signIn?: string }) => error);
  expect([failed?.message, failed?.signIn]).toEqual([message, undefined]);
  await route.close();
});

test("a tool answer whose content parts all hold text is joined", async () => {
  const route = await gatewayAnswering(`event: message\ndata: {"jsonrpc":"2.0","id":ID,"result":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}\n\n`, "text/event-stream");
  expect(await route.call("slack_search", {})).toEqual({ text: "ab", structured: undefined });
  await route.close();
});

import { afterEach, expect, test } from "bun:test";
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
  const fetch = async (_: unknown, init?: RequestInit) => {
    if (init?.method === "DELETE") return new Response(new ReadableStream({ start: (stream) => stream.error(new Error("connection reset")) }));
    const body = JSON.parse(String(init?.body)) as { id?: number };
    return body.id === undefined ? new Response(null, { status: 202 }) : Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers: { "mcp-session-id": "session-1" } });
  };
  const route = await openRoute({ gateway: { url: "http://gateway.invalid", credential: "key" }, fetch }, "slack", "hedge-test");
  expect(await route.close().then(() => "closed", () => "threw")).toBe("closed");
});

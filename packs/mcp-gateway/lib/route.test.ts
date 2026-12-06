import { expect, test } from "bun:test";
import type { Fetch } from "./client.ts";
import { openRoute } from "./route.ts";

test("a route stopped while it reads the gateway's first answer still ends its session", async () => {
  const sent: Array<{ method: string; session: string | null }> = [];
  const reading = Promise.withResolvers<void>();
  const stop = new AbortController();
  const fetch: Fetch = async (_, init) => {
    sent.push({ method: init!.method!, session: new Headers(init!.headers).get("mcp-session-id") });
    if (init!.method === "DELETE") return new Response(null, { status: 200 });
    const signal = init!.signal!;
    const body = new ReadableStream({
      pull(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason));
        reading.resolve();
        return new Promise(() => {});
      },
    });
    return new Response(body, { headers: { "content-type": "application/json", "mcp-session-id": "session-1" } });
  };
  const opening = openRoute({ gateway: { url: "http://gateway.invalid", credential: "key" }, fetch, signal: stop.signal }, "slack", "hedge-test");
  await reading.promise;
  stop.abort();
  expect(await opening.then(() => "opened", () => "stopped")).toBe("stopped");
  expect(sent).toEqual([{ method: "POST", session: null }, { method: "DELETE", session: "session-1" }]);
});

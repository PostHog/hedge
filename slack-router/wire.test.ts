import { describe, expect, test } from "bun:test";
import { sendFrame, type SendResult } from "./wire.ts";

describe("sending a frame", () => {
  test("a frame the socket drops closes it, and the hub sees close 1013", async () => {
    const results: SendResult[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, bun) => (bun.upgrade(request) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        backpressureLimit: 1024,
        closeOnBackpressureLimit: false,
        message() {},
        open(socket) {
          for (let index = 0; index < 100 && results.at(-1) !== "dropped"; index += 1) {
            results.push(sendFrame(socket, { type: "event", id: `Ev${index}`, team: "T0000000001", event: { text: "x".repeat(64 * 1024) } }));
          }
        },
      },
    });
    const hub = new WebSocket(`ws://127.0.0.1:${server.port}`);
    const code = await new Promise<number>((resolve) => (hub.onclose = (event) => resolve(event.code)));
    server.stop(true);
    expect(results.at(-1)).toBe("dropped");
    expect(code).toBe(1013);
  });
});

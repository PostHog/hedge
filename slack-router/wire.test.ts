import { describe, expect, test } from "bun:test";
import { sendFrame } from "./wire.ts";

describe("sending a frame", () => {
  test("a frame the socket drops closes the socket, so the hub reconnects and gets a replay", () => {
    const closes: [number | undefined, string | undefined][] = [];
    sendFrame({ send: () => 0, close: (code, reason) => void closes.push([code, reason]) }, { type: "ready" });
    expect(closes).toEqual([[1013, "backpressure"]]);
  });

  test("a frame the socket queues under backpressure keeps the socket open", () => {
    const closes: unknown[] = [];
    sendFrame({ send: () => -1, close: () => void closes.push(true) }, { type: "ready" });
    expect(closes).toEqual([]);
  });
});

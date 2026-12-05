import { describe, expect, test } from "bun:test";
import { sendFrame } from "./wire.ts";

describe("sending a frame", () => {
  test("a frame the socket drops closes the socket", () => {
    const closes: [number | undefined, string | undefined][] = [];
    sendFrame({ send: () => 0, close: (code, reason) => void closes.push([code, reason]) }, { type: "ready" });
    expect(closes).toEqual([[1013, "backpressure"]]);
  });
});

import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { couldBeCode, words } from "./words.ts";

test("keeps the 256 words that hubs already running accept, so a new router's codes still pass their check", () => {
  expect([words.length, new Set(words).size, createHash("sha256").update(words.join(" ")).digest("hex")]).toEqual([256, 256, "72a7c372f1890ec9fccb4ce2172a4b1d1d07ed0aa15097ed9f69af41712b9f08"]);
  expect(couldBeCode(words.slice(-6).join(" "))).toBe(true);
});

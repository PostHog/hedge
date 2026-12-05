import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { couldBeCode, words } from "./words.ts";

const releasedWords = "f2ccd3c3cd04889627530c1c748dca8b4c8cf4843f576bef16e66c09663277e8";

test("keeps the 256 words that hubs already running accept, in any order, so a new router's codes still pass their check", () => {
  expect([new Set(words).size, createHash("sha256").update([...words].sort().join(" ")).digest("hex")]).toEqual([256, releasedWords]);
  expect(words.filter((word) => !couldBeCode(Array(6).fill(word).join(" ")))).toEqual([]);
});

import { expect, test } from "bun:test";
import { pool } from "./library.ts";

test("the pool keeps the order of its items and never runs more than its jobs at once", async () => {
  let running = 0;
  let most = 0;
  const out = await pool(3, [5, 4, 3, 2, 1, 0], async (item) => {
    most = Math.max(most, ++running);
    for (let turn = 0; turn < item; turn++) await Promise.resolve();
    running--;
    return item * 10;
  });
  expect(out).toEqual([50, 40, 30, 20, 10, 0]);
  expect(most).toBe(3);
});

test("the pool waits for the calls it started before it fails, and starts no more", async () => {
  const events: string[] = [];
  const slow = Promise.withResolvers<void>();
  const failed = pool(2, ["bad", "slow", "never"], async (item) => {
    events.push(`start ${item}`);
    if (item === "bad") throw new Error("bad");
    await slow.promise;
    events.push(`end ${item}`);
  }).catch((error: Error) => events.push(`failed ${error.message}`));
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  expect(events).toEqual(["start bad", "start slow"]);
  slow.resolve();
  await failed;
  expect(events).toEqual(["start bad", "start slow", "end slow", "failed bad"]);
});

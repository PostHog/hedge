import { afterEach, expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "./testing/git.ts";
import { tryLock, waitLock } from "./lock.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("a lock file that is a symlink is refused, and its target is never created", () => {
  const dir = temp.make("hedge-lock-");
  const target = join(dir, "elsewhere.lock");
  symlinkSync(target, join(dir, "held.lock"));
  expect(() => tryLock(join(dir, "held.lock"))).toThrow(`Will not lock through a symlink: ${join(dir, "held.lock")}`);
  expect(existsSync(target)).toBe(false);
});

test("a lock file replaced after the flock is opened again, so the lock is on the file at the path", () => {
  const dir = temp.make("hedge-lock-");
  const path = join(dir, "held.lock");
  let replaced = 0;
  const held = tryLock(path, () => {
    if (replaced++ > 0) return;
    writeFileSync(join(dir, "replacement"), "");
    renameSync(join(dir, "replacement"), path);
  })!;
  expect(held).toBeDefined();
  expect(replaced).toBe(2);
  expect(tryLock(path)).toBeUndefined();
  held.release();
  const next = tryLock(path)!;
  expect(next).toBeDefined();
  next.release();
});

test("a lock file that keeps moving under each flock is not held", () => {
  const dir = temp.make("hedge-lock-");
  const path = join(dir, "held.lock");
  let moves = 0;
  const held = tryLock(path, () => {
    moves++;
    writeFileSync(join(dir, "replacement"), "");
    renameSync(join(dir, "replacement"), path);
  });
  expect(held).toBeUndefined();
  expect(moves).toBe(5);
  tryLock(path)!.release();
});

test("waitLock takes the lock once its holder releases it, and gives up after its limit", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  const holder = tryLock(path)!;
  const pauses: number[] = [];
  const taken = await waitLock(path, async (ms) => { pauses.push(ms); if (pauses.length === 3) holder.release(); }, 1_000, 25);
  expect(taken).toBeDefined();
  expect(pauses).toEqual([25, 25, 25]);

  const waits: number[] = [];
  expect(await waitLock(path, async (ms) => { waits.push(ms); }, 100, 25)).toBeUndefined();
  expect(waits).toEqual([25, 25, 25, 25]);
  taken!.release();
});

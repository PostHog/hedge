import { afterEach, expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "./testing/git.ts";
import { tryLock, waitLock, type Held } from "./lock.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("a lock file that is a symlink is refused, and its target is never created", () => {
  const dir = temp.make("hedge-lock-");
  const target = join(dir, "elsewhere.lock");
  symlinkSync(target, join(dir, "held.lock"));
  expect(() => tryLock(join(dir, "held.lock"))).toThrow(`Will not lock through a symlink: ${join(dir, "held.lock")}`);
  expect(existsSync(target)).toBe(false);
});

test("a lock file replaced while held leaves its holder off the path, and the next caller locks the file now there", () => {
  const dir = temp.make("hedge-lock-");
  const path = join(dir, "held.lock");
  const first = tryLock(path)!;
  expect(first.atPath()).toBe(true);
  expect(tryLock(path)).toBeUndefined();

  writeFileSync(join(dir, "replacement"), "");
  renameSync(join(dir, "replacement"), path);
  expect(first.atPath()).toBe(false);
  const second = tryLock(path)!;
  expect(second.atPath()).toBe(true);
  expect(tryLock(path)).toBeUndefined();
  first.release();
  second.release();
  tryLock(path)!.release();
});

test("a lock file replaced between its open and its flock is opened again, and the lock taken is the file now at the path", () => {
  const dir = temp.make("hedge-lock-");
  const path = join(dir, "held.lock");
  let opens = 0;
  const held = tryLock(path, () => {
    if (opens++ > 0) return;
    writeFileSync(join(dir, "replacement"), "");
    renameSync(join(dir, "replacement"), path);
  })!;
  expect(held.atPath()).toBe(true);
  expect(tryLock(path)).toBeUndefined();
  held.release();
  tryLock(path)!.release();
});

function fakeClock(onSleep: (now: number) => void = () => {}) {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => { now += ms; onSleep(now); }, at: () => now };
}

test("waitLock takes the lock once its holder lets go before the limit", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  const holder = tryLock(path)!;
  const clock = fakeClock((now) => { if (now >= 60) holder.release(); });
  const taken = await waitLock(path, clock.sleep, 1_000, 25, clock.now);
  expect(taken).toBeDefined();
  expect(clock.at()).toBeLessThan(1_000);
  taken!.release();
});

test("waitLock shortens its last pause to the limit, so a lock let go just before it is still taken", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  let holder: Held | undefined = tryLock(path)!;
  let at = 0;
  const now = () => {
    if (at >= 4_990) { holder?.release(); holder = undefined; }
    return at;
  };
  const taken = await waitLock(path, async (ms) => { at += ms; }, 5_000, 30, now);
  expect(taken).toBeDefined();
  expect(at).toBeLessThanOrEqual(5_000);
  taken!.release();
});

test("waitLock gives up at its limit while the lock stays held, and leaves the lock to its holder", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  const holder = tryLock(path)!;
  const clock = fakeClock();
  expect(await waitLock(path, clock.sleep, 100, 25, clock.now)).toBeUndefined();
  expect(clock.at()).toBeGreaterThanOrEqual(100);
  expect(tryLock(path)).toBeUndefined();
  holder.release();
});

test("waitLock that wakes past its limit gives up even when the holder let go meanwhile", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  let holder: Held | undefined = tryLock(path)!;
  let now = 0;
  const late = async () => { now += 7_000; holder?.release(); holder = undefined; };
  expect(await waitLock(path, late, 5_000, 25, () => now)).toBeUndefined();
  tryLock(path)!.release();
});

test("waitLock that takes the lock only after its limit lets it go and gives up", async () => {
  const path = join(temp.make("hedge-lock-"), "held.lock");
  let holder: Held | undefined = tryLock(path)!;
  let at = 0;
  const now = () => {
    if (holder) return at;
    const probe = tryLock(path);
    probe?.release();
    return probe ? at : 5_010;
  };
  const freed = async () => { at = 4_990; holder?.release(); holder = undefined; };
  expect(await waitLock(path, freed, 5_000, 25, now)).toBeUndefined();
  tryLock(path)!.release();
});

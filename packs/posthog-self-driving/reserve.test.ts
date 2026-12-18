import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holdLock } from "../../src/lock.ts";
import { takeSlot } from "./skills/posthog-self-driving/reserve.ts";
import { tempDirs } from "../../src/testing/git.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const reserve = async (home: string, input: string, limit = 1) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "skills/posthog-self-driving/reserve.ts"), "example/app", "12", String(limit)], {
    env: { HOME: home, T3CODE_THREAD_ID: "thread:example" }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
  });
  const result = await child.exited;
  if (result) throw new Error(await new Response(child.stderr).text());
  return (await new Response(child.stdout).text()).trim();
};

const state = (home: string) => join(home, ".local/state/hedge/posthog-self-driving/example/app/12");

test("five investigations can fill three slots across batches, then one close admits one replacement", async () => {
  const home = temp.make("inbox-");
  const run = (input: string) => takeSlot(home, "example/app", "12", 3, input, new Date(0), "thread:example");
  const investigate = () => {
    const id = crypto.randomUUID();
    const branch = run(`triage\n${id}`);
    expect(branch).toStartWith("hedge/inbox-");
    const record = () => readFileSync(join(state(home), "claims", branch.slice(-12)), "utf8").trim();
    const snapshot = record();
    expect(run(`promote\n${snapshot}`)).toBe("busy");
    expect(run(`bind ${crypto.randomUUID()}\n${snapshot}`)).toBe("bound");
    expect(run(`clear\n${snapshot}`)).toBe("busy");
    return { id, branch, record, promote: `promote\n${record()}` };
  };
  const first = investigate();
  const second = investigate();
  const others = Array.from({ length: 3 }, investigate);
  expect(run(`triage\n${crypto.randomUUID()}`)).toBe("full");
  expect(run(first.id)).toBe("busy");
  expect(run(first.promote)).toBe(first.branch);
  expect(run(first.promote)).toBe("busy");
  expect(run(second.promote)).toBe(second.branch);
  for (const other of others) expect(run(`clear\n${other.record()}`)).toBe("cleared");
  expect(run("capacity")).toBe("available");
  const pair = [investigate(), investigate()];
  const results = await Promise.all(pair.map((item) => reserve(home, item.promote, 3)));
  expect(results.filter((r) => r.startsWith("hedge/"))).toHaveLength(1);
  expect(run("capacity")).toBe("full");
  expect(run(`triage\n${crypto.randomUUID()}`)).toBe("full");
  const waiting = pair.find((item, i) => results[i] !== item.branch)!;
  expect(run(waiting.promote)).toBe("full");
  const closed = first.record();
  expect(run(`clear\n${closed}`)).toBe("cleared");
  expect(run(waiting.promote)).toBe(waiting.branch);
  expect(run(`clear\n${closed}`)).toBe("busy");
  expect(run("capacity")).toBe("full");
});

test("a different coordinator cannot join a batch, replace a claim or promote a stale reservation", () => {
  const home = temp.make("inbox-");
  const run = (input: string, owner = "a") => takeSlot(home, "example/app", "12", 3, input, new Date(0), owner);
  const id = crypto.randomUUID();
  const branch = run(`triage\n${id}`);
  const read = () => readFileSync(join(state(home), "claims", branch.slice(-12)), "utf8").trim();
  const initial = read();
  expect(run(`triage\n${crypto.randomUUID()}`, "b")).toBe("busy");
  expect(run(`bind ${crypto.randomUUID()}\n${initial}`, "b")).toBe("busy");
  const bind = `bind ${crypto.randomUUID()}\n${initial}`;
  const lock = holdLock(join(state(home), "reserve.lock"));
  try {
    expect(run(bind)).toBe("locked");
  } finally {
    lock.release();
  }
  expect(run(bind)).toBe("bound");
  const bound = read();
  expect(run(`bind ${crypto.randomUUID()}\n${bound}`)).toBe("busy");
  expect(run(`promote\n${bound}`, "b")).toBe("busy");
  expect(run(`promote\n${bound}`)).toBe(branch);
  expect(run(`clear\n${bound}`)).toBe("busy");
  expect(run(`triage\n${crypto.randomUUID()}`, "b")).toStartWith("hedge/inbox-");
});

test("a held lock blocks competing admissions and one report wins the last slot", async () => {
  const home = temp.make("inbox-");
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const lock = holdLock(join(state(home), "reserve.lock"));
  try {
    expect(await reserve(home, ids[0]!)).toBe("busy");
  } finally {
    lock.release();
  }
  const results = await Promise.all(ids.map((id) => reserve(home, id)));
  const branches = results.filter((result) => result.startsWith("hedge/inbox-"));
  expect(branches).toHaveLength(1);
  const record = readFileSync(join(state(home), "claims", branches[0]!.slice(-12)), "utf8");
  expect(record).toContain(ids[results.indexOf(branches[0]!)]!);
  expect(record).toContain("thread:example");
});

test("two overlapping runs can reserve a report only once, even with a second slot free", async () => {
  const home = temp.make("inbox-");
  const id = crypto.randomUUID();
  const winners = await Promise.all([reserve(home, id, 2), reserve(home, id, 2)]);
  expect(winners.filter((line) => line.startsWith("hedge/inbox-"))).toHaveLength(1);
  expect(winners).toContain("busy");
  expect(await reserve(home, crypto.randomUUID(), 2)).toStartWith("hedge/inbox-");
  expect(await reserve(home, crypto.randomUUID(), 2)).toBe("full");
});

test("recovering a stopped run frees its slot without clearing a newer attempt", () => {
  const home = temp.make("inbox-");
  const id = crypto.randomUUID();
  const run = (input: string, owner: string) => takeSlot(home, "example/app", "12", 1, input, new Date(0), owner);
  const first = run(id, "thread:first")!;
  const file = join(state(home), "claims", first.slice(-12));
  const record = readFileSync(file, "utf8").trim();
  expect(record).toBe(`${id}\nthread:first 1970-01-01T00:00:00.000Z`);
  expect(run("capacity", "thread:next")).toBe("full");
  expect(run(`clear\n${record}`, "thread:next")).toBe("cleared");
  expect(run("capacity", "thread:next")).toBe("available");
  expect(run(id, "thread:next")).toBe(first);
  expect(run(`clear\n${record}`, "thread:first")).toBe("busy");
  expect(run("capacity", "thread:first")).toBe("full");
});

test("the default slot survives a restart and the weekly scan has its own turn", async () => {
  const home = temp.make("inbox-");
  expect(await reserve(home, crypto.randomUUID())).toStartWith("hedge/inbox-");
  expect(await reserve(home, crypto.randomUUID())).toBe("full");
  const scan = (date: string, input = "scan", owner = "thread:first") => takeSlot(home, "example/app", "12", 1, input, new Date(date), owner);
  expect(scan("2026-12-07")).toBe("scan 2026-12-07");
  expect(scan("2026-12-13")).toBe("busy");
  expect(scan("2026-12-13", "retry 2026-12-07", "thread:other")).toBe("busy");
  expect(scan("2026-12-13", "retry 2026-12-07")).toBe("retry");
  expect(scan("2026-12-13")).toBe("scan 2026-12-07");
  expect(scan("2026-12-14", "complete 2026-12-07")).toBe("complete");
  expect(scan("2026-12-13")).toBe("busy");
  expect(scan("2026-12-14")).toBe("scan 2026-12-14");
});

test("only the first recovery of a stopped scan can reopen its week", () => {
  const home = temp.make("inbox-");
  const run = (input: string, time: number) => takeSlot(home, "example/app", "12", 1, input, new Date(time), "thread:reused");
  expect(run("scan", 0)).toBe("scan 1969-12-29");
  const record = readFileSync(join(state(home), "scans/1969-12-29.running"), "utf8");
  const recovery = `recover 1969-12-29\n${record}`;
  expect(run(recovery, 1)).toBe("recover");
  expect(run("scan", 2)).toBe("scan 1969-12-29");
  expect(run(recovery, 3)).toBe("busy");
  expect(run("scan", 4)).toBe("busy");
});

test("invalid requests cannot reserve a slot", () => {
  const home = temp.make("inbox-");
  const take = (repo: string, project: string, limit: number, id: string) => takeSlot(home, repo, project, limit, id, new Date(0));
  const id = crypto.randomUUID();
  expect(() => take("../app", "12", 1, id)).toThrow();
  expect(() => take("example/app", "../12", 1, id)).toThrow();
  expect(() => take("example/app", "12", 0.5, id)).toThrow();
  expect(() => take("example/app", "12", 1, "not an id")).toThrow();
  expect(() => take("example/app", "12", 1, `triage\n${id}`)).toThrow("T3 thread");
  expect(take("example/app", "12", 1, id)).toStartWith("hedge/inbox-");
});

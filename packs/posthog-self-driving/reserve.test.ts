import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { takeSlot } from "./skills/posthog-self-driving/reserve.ts";
import { tempDirs } from "../../src/testing/git.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const reserve = async (home: string, input: string, limit = 1) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "skills/posthog-self-driving/reserve.ts"), "example/app", "12", String(limit)], {
    env: { HOME: home }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
  });
  const result = await child.exited;
  if (result) throw new Error(await new Response(child.stderr).text());
  return (await new Response(child.stdout).text()).trim();
};

test("two overlapping runs can reserve a report only once, even with a second slot free", async () => {
  const home = temp.make("inbox-");
  const id = crypto.randomUUID();
  const winners = await Promise.all([reserve(home, id, 2), reserve(home, id, 2)]);
  expect(winners.filter((line) => line.startsWith("hedge/inbox-"))).toHaveLength(1);
  expect(winners).toContain("busy");
  expect(await reserve(home, crypto.randomUUID(), 2)).toStartWith("hedge/inbox-");
  expect(await reserve(home, crypto.randomUUID(), 2)).toBe("full");
});

test("the default slot survives a restart and the weekly scan has its own turn", async () => {
  const home = temp.make("inbox-");
  expect(await reserve(home, crypto.randomUUID())).toStartWith("hedge/inbox-");
  expect(await reserve(home, crypto.randomUUID())).toBe("full");
  const scan = (date: string) => takeSlot(home, "example/app", "12", 1, "scan", new Date(date));
  expect(scan("2026-12-07")).toBe("scan");
  expect(scan("2026-12-13")).toBe("busy");
  expect(scan("2026-12-14")).toBe("scan");
});

test("invalid requests cannot reserve a slot", () => {
  const home = temp.make("inbox-");
  const take = (repo: string, project: string, limit: number, id: string) => takeSlot(home, repo, project, limit, id, new Date(0));
  const id = crypto.randomUUID();
  expect(() => take("../app", "12", 1, id)).toThrow();
  expect(() => take("example/app", "../12", 1, id)).toThrow();
  expect(() => take("example/app", "12", 0.5, id)).toThrow();
  expect(() => take("example/app", "12", 1, "not an id")).toThrow();
  expect(take("example/app", "12", 1, id)).toStartWith("hedge/inbox-");
});

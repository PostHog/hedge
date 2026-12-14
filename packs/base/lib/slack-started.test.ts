import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { isSlackStart, recordSlackStart, slackThreadId, threadKey } from "./slack-started.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("a machine without Slack starts has none, and names no thread", async () => {
  const home = temp.make("home-");
  expect(await isSlackStart(home, "thread-1")).toBe(false);
  expect(await isSlackStart(home, "env:" + slackThreadId("command"))).toBe(true);
});

test("a recorded start names its thread, with or without the environment prefix, and no other", async () => {
  const home = temp.make("home-");
  await recordSlackStart(home, "env-here:thread-1");
  expect(await isSlackStart(home, "thread-1")).toBe(true);
  expect(await isSlackStart(home, "env-here:thread-1")).toBe(true);
  expect(await isSlackStart(home, "thread-2")).toBe(false);
});

test("the thread id of a launch comes from its command id alone, so a replay asks T3 for the same thread", () => {
  const id = slackThreadId("command-1");
  expect(threadKey("env:" + id)).toBe(id);
  expect(threadKey("other:" + id.split(":").at(-1))).not.toBe(threadKey(id));
  expect(slackThreadId("command-1")).not.toBe(slackThreadId("command-2"));
});

test("the records are private to the user and hold no thread id", async () => {
  const home = temp.make("home-");
  await recordSlackStart(home, "thread-1");
  const folder = join(home, ".local/state/hedge/slack-started");
  const names = readdirSync(folder);
  expect([statSync(folder).mode & 0o777, ...names.map((name) => statSync(join(folder, name)).mode & 0o777)]).toEqual([0o700, 0o600]);
  expect(names.some((name) => name.includes("thread-1"))).toBe(false);
});

test("an unreadable records folder fails the read instead of reading as no Slack starts", async () => {
  const home = temp.make("home-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/slack-started"), "");
  await expect(isSlackStart(home, "thread-1")).rejects.toThrow();
});

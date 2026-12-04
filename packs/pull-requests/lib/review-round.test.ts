import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { localLedger } from "./decision-ledger.ts";
import { reviewRound } from "./review-bot.ts";
import type { Gh } from "./gh.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const fixture = readFileSync(join(import.meta.dir, "fixtures/review-bot-result.json"), "utf8");
const reviewed = (JSON.parse(fixture) as { head: string }).head;
const newer = "bbbbbbbbbbbb2222222222222222222222222222";
const request = { action: "review" as const, repo: "acme/widgets", pr: 12, minutes: 15, deep: false, request: false };

function bot(script: string) {
  const root = temp.make("hedge-review-round-");
  const handler = join(root, "review-bot.ts");
  const seen = join(root, "seen.json");
  writeFileSync(handler, `const path = Bun.env.HEDGE_REVIEW_RESULT;\nawait Bun.write(${JSON.stringify(seen)}, JSON.stringify({ path, existed: path ? await Bun.file(path).exists() : null }));\n${script}\n`);
  const env = { HEDGE_HANDLERS: JSON.stringify({ "review-bot": handler }), HEDGE_SETTINGS: "{}", PATH: process.env.PATH };
  const asked: string[][] = [];
  const pull = (head: unknown) => async (args: string[]) => {
    asked.push(args);
    if (args.join(" ") !== "api --hostname github.com repos/acme/widgets/pulls/12") throw new Error(`gh: the fake serves acme/widgets#12 only, not ${args.join(" ")}`);
    return JSON.stringify({ body: "", head: { sha: head } });
  };
  const seenBy = () => (existsSync(seen) ? JSON.parse(readFileSync(seen, "utf8")) as { path: string; existed: boolean } : undefined);
  const home = join(root, "home");
  return { env, pull, asked, seenBy, home };
}

const writes = (text: string, exitCode: number) => `await Bun.write(Bun.env.HEDGE_REVIEW_RESULT!, ${JSON.stringify(text)});\nprocess.exit(${exitCode});`;

const ask = (env: Record<string, string | undefined>, gh: Gh, home = temp.make("hedge-review-home-")) => reviewRound(request, env, gh, { home, ledger: () => localLedger(home), now: () => new Date("2026-12-04T12:00:00Z") });

async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; printed: string[] }> {
  const printed: string[] = [];
  const print = spyOn(console, "log").mockImplementation((...line: unknown[]) => void printed.push(line.join(" ")));
  try { return { value: await run(), printed }; }
  finally { print.mockRestore(); }
}

test("a review at the head it asked for reports that head as reviewed, and the next round cannot reuse its result", async () => {
  const once = join(temp.make("hedge-review-once-"), "answered");
  const box = bot(`if (!(await Bun.file(${JSON.stringify(once)}).exists())) {\n  await Bun.write(Bun.env.HEDGE_REVIEW_RESULT!, ${JSON.stringify(fixture)});\n  await Bun.write(${JSON.stringify(once)}, "");\n}\nprocess.exit(1);`);
  const first = await quietly(() => ask(box.env, box.pull(reviewed), box.home));
  expect(first.value).toEqual({ outcome: "reviewed", asked: reviewed, reviewed, exitCode: 1 });
  const second = await quietly(() => ask(box.env, box.pull(reviewed), box.home));
  expect(second.value).toEqual({ outcome: "crashed", asked: reviewed, exitCode: 1 });
});

test("a review of another commit than the head it asked for is not a review of that head", async () => {
  const box = bot(writes(fixture, 0));
  const { value, printed } = await quietly(() => ask(box.env, box.pull(newer)));
  expect(value).toEqual({ outcome: "other-head", asked: newer, reviewed, exitCode: 1 });
  expect(printed).toEqual([`The review bot reviewed ${reviewed}, not the head ${newer} it was asked about.`]);
});

test("a failed request reports that no review ran, and why", async () => {
  const box = bot(writes(JSON.stringify({ outcome: "failed", reason: "Resolve is running" }), 1));
  expect((await quietly(() => ask(box.env, box.pull(reviewed)))).value).toEqual({ outcome: "failed", asked: reviewed, reason: "Resolve is running", exitCode: 1 });
});

test("a request no answer came for reports that no review ran", async () => {
  const box = bot(writes(JSON.stringify({ outcome: "no-answer" }), 1));
  expect((await quietly(() => ask(box.env, box.pull(reviewed)))).value).toEqual({ outcome: "no-answer", asked: reviewed, exitCode: 1 });
});

test.each([
  ["exits without a result", "process.exit(3);", 3],
  ["throws", "throw new Error(\"boom\");", 1],
  ["writes no result and exits 0, as a handler from before the result did", "process.exit(0);", 0],
  ["writes a result that is not JSON", writes("{\"outcome\":", 0), 0],
  ["writes a result of an unknown shape", writes(JSON.stringify({ outcome: "reviewed", head: "abc" }), 0), 0],
])("a handler that %s crashed, so no review is counted", async (_, script, exitCode) => {
  const box = bot(script);
  const { value, printed } = await quietly(() => ask(box.env, box.pull(reviewed)));
  expect(value).toEqual({ outcome: "crashed", asked: reviewed, exitCode });
  expect(printed.at(-1)).toBe(`The review bot handler exited ${exitCode} without a result, so no review of ${reviewed} is known.`);
});

test.each([
  ["GitHub fails", async () => { throw new Error("gh api failed: offline"); }],
  ["GitHub names no head", async () => JSON.stringify({ body: "" })],
  ["GitHub names a head that is no commit", async () => JSON.stringify({ body: "", head: { sha: "main" } })],
])("when %s, review asks the bot nothing and no review ran", async (_, gh) => {
  const box = bot(writes(fixture, 0));
  const { value, printed } = await quietly(() => ask(box.env, gh));
  expect(value.outcome).toBe("failed");
  expect(value.exitCode).toBe(1);
  expect(printed[0]).toStartWith("GitHub did not name the head commit of acme/widgets#12, so this asks the review bot nothing");
  expect(box.seenBy()).toBeUndefined();
});

test("without a review bot, no review ran and GitHub is not asked", async () => {
  const asked: string[][] = [];
  const { value } = await quietly(() => ask({ HEDGE_SETTINGS: "{}" }, async (args) => (asked.push(args), "{}")));
  expect(value).toEqual({ outcome: "failed", reason: "No review bot is on for this machine.", exitCode: 2 });
  expect(asked).toEqual([]);
});

import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hubLedger } from "./decision-ledger.ts";
import { readsOf } from "./proof.ts";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";
import { reviewRound, type ReviewRound } from "./review-bot.ts";

afterEach(cleanFixtures);

const major = "FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n";
const newer = "bbbbbbbbbbbb2222222222222222222222222222";
const knownIssues = `list it in a "## Known issues" section of the PR body`;

async function pullRequestAt(grade: string, body = graded("non-critical", grade)) {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major) };
}

function reviewBot(pr: Checkout) {
  const answer = join(pr.home, "bot-answer.json");
  const ran = join(pr.home, "bot-ran");
  const handler = join(pr.home, "review-bot.ts");
  writeFileSync(handler, `await Bun.write(${JSON.stringify(ran)}, "");\nconst answer = Bun.file(${JSON.stringify(answer)});\nif (await answer.exists()) await Bun.write(Bun.env.HEDGE_REVIEW_RESULT!, await answer.text());\nprocess.exit(1);\n`);
  const env = { ...pr.env, HEDGE_HANDLERS: JSON.stringify({ "review-bot": handler }) };
  const answers = (result: object | undefined) => result ? writeFileSync(answer, JSON.stringify(result)) : rmSync(answer, { force: true });
  const ask = async (result: object | "reviewed" | undefined, repository = "example/product") => {
    const head = await pr.git("rev-parse", "HEAD");
    answers(result === "reviewed" ? { outcome: "reviewed", head } : result);
    rmSync(ran, { force: true });
    const printed: string[] = [];
    const print = spyOn(console, "log").mockImplementation((...line: unknown[]) => void printed.push(line.join(" ")));
    try {
      const gh = async (args: string[]) => {
        if (args.join(" ") !== `api --hostname github.com repos/${repository}/pulls/42`) throw new Error(`gh: the fake serves ${repository}#42 only, not ${args.join(" ")}`);
        return JSON.stringify({ body: pr.githubBody(), head: { sha: head } });
      };
      const round = await reviewRound({ action: "review", repo: repository, pr: 42, minutes: 15, deep: false, request: false }, env, gh, { home: pr.home, ledger: () => hubLedger(pr.home, pr.env), now: () => pr.clock.now });
      return { round, printed, ran: existsSync(ran) };
    } finally { print.mockRestore(); }
  };
  return ask;
}

const reads = async (pr: Checkout, repository = "example/product") => readsOf(pr.home, { repository, pr: 42, commit: await pr.git("rev-parse", "HEAD") });

async function panel(pr: Checkout) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const numbers = [...(await pr.hedge("show", "--round", "1")).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

const refusalOf = (round: ReviewRound) => "reason" in round ? round.reason : "";
const lastRead = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} has one read left, and the review bot never takes it: hedge proof review needs it to read HEAD.`;

test.each([
  ["a failed request", { outcome: "failed", reason: "Resolve is running" }],
  ["a request no answer came for", { outcome: "no-answer" }],
  ["a handler that crashed", undefined],
  ["a review of another commit than the head", { outcome: "reviewed", head: newer }],
] as const)("%s uses no read, and a review of a newer head after it uses one", async (_, result) => {
  const { pr } = await pullRequestAt("high", graded("critical (b)", "high"));
  const bot = reviewBot(pr);
  expect((await bot(result)).round.outcome).not.toBe("reviewed");
  expect(await reads(pr)).toBe(0);
  await pr.commit("feature.ts", "greet by name\n");
  expect((await bot("reviewed")).round.outcome).toBe("reviewed");
  expect(await reads(pr)).toBe(1);
});

test("a review of a head uses one read, a second review of the same head none, and a review of a newer head one more", async () => {
  const { pr } = await pullRequestAt("high", graded("critical (b)", "high"));
  const bot = reviewBot(pr);
  await bot("reviewed");
  await bot("reviewed");
  expect(await reads(pr)).toBe(1);
  await pr.commit("feature.ts", "greet by name\n");
  await bot("reviewed");
  expect(await reads(pr)).toBe(2);
});

test("a review asked under another case of the repository name counts in the same budget as hedge proof review", async () => {
  const { pr } = await pullRequestAt("low");
  mkdirSync(join(pr.home, ".local/state/hedge/proof/Example/Product/42"), { recursive: true });
  mkdirSync(pr.pullRequest, { recursive: true });
  const bot = reviewBot(pr);
  expect((await bot("reviewed", "Example/Product")).round.outcome).toBe("reviewed");
  const base = await panel(pr);
  expect(await reads(pr, "EXAMPLE/product")).toBe(2);
  const again = await bot("reviewed");
  expect([again.round.outcome, again.ran]).toEqual(["reviewed", true]);
  const markers = (store: string) => existsSync(join(store, "review-bot")) ? readdirSync(join(store, "review-bot")) : [];
  expect([...markers(pr.pullRequest), ...markers(join(pr.home, ".local/state/hedge/proof/Example/Product/42"))]).toHaveLength(1);
  await pr.commit("feature.ts", "greet by name\n");
  const refused = await pr.hedge("review", "--scope", "final", "--base", base).then(() => "ran", (error: Error) => error.message);
  expect(refused).toStartWith("The review budget of 2 reads at review level low is spent, and no read checks the production changes since");
});

test("past the cap a review of a new head asks the bot nothing and is refused with the panel's revert and Known issues wording, while the head it counted still runs", async () => {
  const { pr } = await pullRequestAt("low");
  const bot = reviewBot(pr);
  await bot("reviewed");
  await panel(pr);
  const again = await bot("reviewed");
  expect([again.round.outcome, again.ran]).toEqual(["reviewed", true]);
  await pr.commit("feature.ts", "greet by name\n");
  const { round, printed, ran } = await bot("reviewed");
  expect(ran).toBe(false);
  expect(round.outcome).toBe("failed");
  const reason = refusalOf(round);
  expect(reason).toStartWith("The review budget of 2 reads at review level low is spent. At review level low no further read runs, --agent and --override alike. Revert each production fix no read checked yet: the gate carries a revert of a PR commit, and no Known issues item stands in for a read.");
  expect(reason).toContain(knownIssues);
  expect(printed).toEqual([reason]);
  expect(await reads(pr)).toBe(2);
});

test("the review bot never takes the last read, so the first panel still runs after it", async () => {
  const { pr } = await pullRequestAt("medium");
  const bot = reviewBot(pr);
  await bot("reviewed");
  await pr.commit("feature.ts", "greet by name\n");
  await bot("reviewed");
  await pr.commit("feature.ts", "greet the member\n");
  const { round, ran } = await bot("reviewed");
  expect([ran, refusalOf(round)]).toEqual([false, lastRead(3, "medium")]);
  expect(await panel(pr)).toBe(await pr.git("rev-parse", "HEAD"));
  expect(await reads(pr)).toBe(3);
});

test("after the panel at level low, the review bot leaves the final read to hedge proof review", async () => {
  const { pr, reviewer } = await pullRequestAt("low");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet by name\n");
  const { round, ran } = await bot(pr);
  expect([ran, refusalOf(round)]).toEqual([false, lastRead(2, "low")]);
  reviewer.answer("FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  async function bot(pr: Checkout) { return reviewBot(pr)("reviewed"); }
});

test("the first review of a graded PR pins its level, so a regrade before the panel changes neither the cap nor the lenses", async () => {
  const { pr } = await pullRequestAt("high", graded("critical (b)", "high"));
  const bot = reviewBot(pr);
  await bot("reviewed");
  await pr.commit("feature.ts", "greet by name\n");
  await bot("reviewed");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  expect((await pr.hedge("level")).output).toStartWith("Review level: high (derived: merge-risk grade high, Tier critical, pinned at the PR's first read)");
  await pr.commit("feature.ts", "greet the member\n");
  expect((await bot("reviewed")).round.outcome).toBe("reviewed");
  expect(await reads(pr)).toBe(3);
});

test("an ungraded PR gets one review", async () => {
  const { pr } = await pullRequestAt("medium", "Adds the greeting.");
  const bot = reviewBot(pr);
  expect((await bot("reviewed")).round.outcome).toBe("reviewed");
  await pr.commit("feature.ts", "greet by name\n");
  const { round, ran } = await bot("reviewed");
  expect(ran).toBe(false);
  expect(refusalOf(round)).toStartWith("Review level: ungraded: ");
  expect(refusalOf(round)).toEndWith("An ungraded PR gets one review bot round: add the merge-risk callout with its grade and Tier line, then run this command again");
});

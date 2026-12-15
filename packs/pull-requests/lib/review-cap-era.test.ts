import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewBudget } from "./proof.ts";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} is spent`;
const override = `2026-10-25 "Run one more round"`;
const refusal = (run: Promise<unknown>) => run.then(() => "ran", (error: Error) => error.message);

async function lowPullRequest(mode: "auto" | "supervised") {
  const pr = await checkout();
  inMode(pr, mode);
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major("greet")) };
}

async function answer(pr: Checkout, round: string) {
  const numbers = [...(await pr.hedge("show", "--round", round)).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  if (!numbers.length) return;
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function panel(pr: Checkout) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answer(pr, "1");
  return pr.git("rev-parse", "HEAD");
}

async function finalRead(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, base: string, read: number, findings: string, ...extra: string[]) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  reviewer.answer(findings);
  expect((await pr.hedge("review", "--scope", "final", "--base", base, ...extra)).code).toBe(0);
  await answer(pr, `final-${read}`);
  return pr.git("rev-parse", "HEAD");
}

const roundFiles = (pr: Checkout) => {
  const reviews = join(pr.pullRequest, "reviews");
  return readdirSync(reviews).filter((name) => /^(\d+|final-\d+)$/.test(name)).map((name) => join(reviews, name, "round.json"));
};
const editRound = (file: string, edit: (round: Record<string, unknown>) => Record<string, unknown>) => writeFileSync(file, JSON.stringify(edit(JSON.parse(readFileSync(file, "utf8")))) + "\n");
const withoutMark = ({ capped: _, ...round }: Record<string, unknown>) => round;
const grant = (pr: Checkout) => join(pr.pullRequest, "cap-era.json");

function asOlderEngine(pr: Checkout) {
  for (const file of roundFiles(pr)) editRound(file, withoutMark);
  rmSync(grant(pr), { force: true });
}

const budgetOf = async (pr: Checkout, repository = "example/product") => reviewBudget(pr.home, { repository, pr: 42, commit: await pr.git("rev-parse", "HEAD") });

async function olderEnginePastCap() {
  const { pr, reviewer } = await lowPullRequest("supervised");
  let base = await panel(pr);
  base = await finalRead(pr, reviewer, base, 1, major("greet 1"));
  pr.choose("Run one more round");
  base = await finalRead(pr, reviewer, base, 2, clean, "--override", override);
  asOlderEngine(pr);
  return { pr, reviewer, base };
}

test("an old PR past the cap gets its level's budget once, fresh, counting only the reads made under the cap", async () => {
  const { pr, reviewer, base: old } = await olderEnginePastCap();
  expect(await budgetOf(pr)).toMatchObject({ level: "low", cap: 2, spent: 0 });

  let base = await finalRead(pr, reviewer, old, 3, major("greet 3"));
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 1 });
  base = await finalRead(pr, reviewer, base, 4, clean);
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 2 });

  await pr.commit("feature.ts", "greet 5\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain(spent(2, "low"));
});

test("a new PR is capped as before: every read it reserves counts", async () => {
  const { pr, reviewer } = await lowPullRequest("auto");
  const base = await finalRead(pr, reviewer, await panel(pr), 1, clean);
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 2 });
  await pr.commit("feature.ts", "greet 2\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain(spent(2, "low"));
});

test("after the fresh budget, a read with its cap mark removed or forged still counts, so no edit of the marks frees a read again", async () => {
  const { pr, reviewer, base: old } = await olderEnginePastCap();
  const base = await finalRead(pr, reviewer, old, 3, clean);
  const files = roundFiles(pr);
  for (const file of files) editRound(file, withoutMark);
  editRound(files[0]!, (round) => ({ ...round, capped: false }));
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 1 });

  await finalRead(pr, reviewer, base, 4, clean);
  for (const file of roundFiles(pr)) editRound(file, withoutMark);
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 2 });
  await pr.commit("feature.ts", "greet 5\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1")))).toContain(spent(2, "low"));
});

test("without the grant, one read with a cap mark of any value makes every read count, and no second fresh budget is granted", async () => {
  const { pr, reviewer, base: old } = await olderEnginePastCap();
  editRound(roundFiles(pr)[0]!, (round) => ({ ...round, capped: "no" }));
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 3 });
  editRound(roundFiles(pr)[0]!, withoutMark);

  await finalRead(pr, reviewer, old, 3, clean);
  rmSync(grant(pr));
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 4 });
  await pr.commit("feature.ts", "greet 4\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1")))).toContain(spent(2, "low"));
  expect(existsSync(grant(pr))).toBe(false);
});

test("the help of review and review-start says an older engine's reads count for nothing, once", async () => {
  const pr = await checkout();
  for (const command of ["review", "review-start"]) {
    const help = (await pr.hedge(command, "--help")).output.replace(/\s+/g, " ");
    expect(help).toContain("Reads that a Hedge engine without the cap left on a PR count for nothing: the PR's first read under the cap frees them once, and every read after it counts.");
  }
});

test("every spelling of the repository reads the one grant, so the older engine's reads stay free whichever spelling a command names", async () => {
  const { pr, reviewer, base: old } = await olderEnginePastCap();
  await finalRead(pr, reviewer, old, 3, clean);
  mkdirSync(join(pr.pullRequest, "../../../Example/Product/42/reviews"), { recursive: true });
  expect(await budgetOf(pr)).toMatchObject({ cap: 2, spent: 1 });
  expect(await budgetOf(pr, "Example/Product")).toMatchObject({ cap: 2, spent: 1 });
});

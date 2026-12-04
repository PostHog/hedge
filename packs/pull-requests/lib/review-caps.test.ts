import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} is spent`;
const noFurther = "no further read runs, --agent and --override alike";
const knownIssues = `list it in a "## Known issues" section of the PR body`;
const levelCard = "Which review level does example/product#42 get?";

async function pullRequestAt(grade: string, tier = "non-critical", mode: "auto" | "supervised" | "full" = "auto") {
  const pr = await checkout();
  inMode(pr, mode);
  pr.pullRequestState({ body: graded(tier, grade) });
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

async function finalRead(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, base: string, read: number, findings: string) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  reviewer.answer(findings);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  await answer(pr, `final-${read}`);
  return pr.git("rev-parse", "HEAD");
}

async function spendTo(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, reads: number) {
  let base = await panel(pr);
  for (let read = 1; read < reads; read++) base = await finalRead(pr, reviewer, base, read, read % 2 ? major(`greet ${read}`) : clean);
  await pr.commit("feature.ts", "greet past the cap\n");
  return ["review", "--scope", "final", "--base", base];
}

test.each([["low", 2, "non-critical"], ["medium", 3, "non-critical"], ["high", 4, "critical (b)"]] as const)("level %s stops after %d reads, whatever pull-requests.reviewCeiling says", async (level, cap, tier) => {
  const { pr, reviewer } = await pullRequestAt(level, tier);
  expect((await pr.hedge("level")).output).toStartWith(`Review level: ${level} (`);
  const next = await spendTo(pr, reviewer, cap);
  await expect(pr.hedge(...next)).rejects.toThrow(spent(cap, level));
  await expect(pr.hedge(...next)).rejects.toThrow(knownIssues);
});

test.each([["medium", "auto", "non-critical", 3], ["high", "full", "critical (b)", 4], ["medium", "supervised", "non-critical", 3]] as const)("past the cap of level %s in mode %s, --agent and --override are refused, and the refusal names the revert and Known issues", async (level, mode, tier, cap) => {
  const { pr, reviewer } = await pullRequestAt(level, tier, mode);
  const next = await spendTo(pr, reviewer, cap);
  const refusal = async (...more: string[]) => (await pr.hedge(...next, ...more).then(() => "ran", (error: Error) => error.message));
  if (mode !== "supervised") expect(await refusal("--agent", "one more read")).toContain(`${spent(cap, level)}, and no read checks the production changes since`);
  if (mode !== "full") pr.choose("Run one more round");
  const flags = mode === "supervised" ? ["--override", `2026-10-25 "Run one more round"`] : ["--agent", "another read"];
  const refused = await refusal(...flags);
  for (const part of [noFurther, knownIssues]) expect(refused).toContain(part);
  expect(refused).toMatch(/Revert each commit of the PR since [0-9a-f]{7} that changes production code/);
});

test("a level the user set on the level card allows no read past its cap either", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  pr.choose("medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👤");
  const next = await spendTo(pr, reviewer, 3);
  await expect(pr.hedge(...next)).rejects.toThrow(spent(3, "medium"));
  await expect(pr.hedge(...next)).rejects.toThrow(noFurther);
});

test("a review bot round counts once per head in the same budget as the panel and final reads, and is refused past it", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  expect(await pr.reviewBot(1)).toMatchObject({ code: 1, ran: true });
  expect(await pr.reviewBot(0)).toMatchObject({ code: 0, ran: true });
  const base = await panel(pr);
  const last = await finalRead(pr, reviewer, base, 1, major("greet 1"));
  await pr.commit("feature.ts", "greet 2\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", last)).rejects.toThrow(spent(3, "medium"));
  const refused = await pr.reviewBot(1).catch((error: Error) => error);
  expect(refused).toBeInstanceOf(Error);
  expect((refused as Error).message).toContain(`${spent(3, "medium")}, so the review bot reads this PR no more.`);
  expect((refused as Error).message).toContain(knownIssues);
  expect(pr.botRuns()).toBe(2);
  await pr.git("revert", "--no-edit", "HEAD");
  expect((await pr.hedge("gate")).output).toContain("Review level medium · reads 3 ·");
});

test("the first panel runs after review bot rounds spent the budget, and no read runs after it", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  for (const step of [1, 2, 3]) {
    expect((await pr.reviewBot(0)).ran).toBe(true);
    await pr.commit("feature.ts", `greet early ${step}\n`);
  }
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet after\n");
  reviewer.answer(clean);
  await expect(pr.hedge("review", "--scope", "final", "--base", base)).rejects.toThrow(spent(3, "medium"));
});

test("the review bot under another spelling of the repository counts the PR's proof reads, and is refused past the cap", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  const base = await panel(pr);
  const last = await finalRead(pr, reviewer, base, 1, major("greet 1"));
  await finalRead(pr, reviewer, last, 2, clean);
  await expect(pr.reviewBot(1, "Example/Product")).rejects.toThrow(`${spent(3, "medium")}, so the review bot reads this PR no more.`);
  expect(pr.botRuns()).toBe(0);
});

test("a review bot run that fails counts for nothing", async () => {
  const { pr } = await pullRequestAt("low");
  expect(await pr.reviewBot(5)).toMatchObject({ code: 5, ran: true });
  for (const step of [1, 2]) {
    await pr.commit("feature.ts", `greet ${step}\n`);
    expect(await pr.reviewBot(1)).toMatchObject({ code: 1, ran: true });
  }
  await pr.commit("feature.ts", "greet 3\n");
  await expect(pr.reviewBot(1)).rejects.toThrow(`${spent(2, "low")}, so the review bot reads this PR no more.`);
  expect(pr.botRuns()).toBe(3);
});

async function heldBot(pr: Checkout) {
  const socket = join(pr.home, "bot.sock");
  const started = Promise.withResolvers<void>();
  let client: { end(): void } | undefined;
  const server = Bun.listen({ unix: socket, socket: { open(connection) { client = connection; }, data() { started.resolve(); } } });
  const bot = pr.reviewBot(1, "example/product", `await new Promise((resolve) => Bun.connect({ unix: ${JSON.stringify(socket)}, socket: { open(connection) { connection.write("started"); }, data: resolve, close: resolve, error: resolve } }));`);
  const ended = bot.then(() => { throw new Error("the review bot ended before it started"); });
  return { bot, started: Promise.race([started.promise, ended]), release: () => { client?.end(); server.stop(true); } };
}

test("while a review bot round holds the last read of the budget, a proof read and a second bot request for its head are refused", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  const base = await panel(pr);
  const last = await finalRead(pr, reviewer, base, 1, major("greet 1"));
  await pr.commit("feature.ts", "greet 2\n");
  const held = await heldBot(pr);
  try {
    await held.started;
    await expect(pr.hedge("review", "--scope", "final", "--base", last)).rejects.toThrow(spent(3, "medium"));
    await expect(pr.reviewBot(1)).rejects.toThrow("is still running. Run this command again once it ends");
  } finally { held.release(); }
  expect((await held.bot).code).toBe(1);
  expect(pr.botRuns()).toBe(1);
});

test("the PR's first panel runs past the budget once, under any spelling of the repository", async () => {
  const { pr } = await pullRequestAt("low");
  expect((await pr.reviewBot(1)).ran).toBe(true);
  await pr.commit("feature.ts", "greet 1\n");
  expect((await pr.reviewBot(1)).ran).toBe(true);
  fakeModel(pr, "REVIEWER", clean);
  await panel(pr);
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow(spent(2, "low"));
});

test("past the budget only a full panel runs as the PR's first panel, never a panel of the fixes", async () => {
  const { pr } = await pullRequestAt("medium");
  const read = await pr.git("rev-parse", "HEAD");
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "- major | the greeting drops the name | anchor: greet\n");
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await answer(pr, "1");
  for (const step of [1, 2]) {
    await pr.commit("feature.ts", `greet ${step}\n`);
    expect((await pr.reviewBot(1)).ran).toBe(true);
  }
  fakeModel(pr, "REVIEWER", clean);
  await expect(pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", read)).rejects.toThrow(spent(3, "medium"));
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("a PR that spent its budget keeps its pinned level for the review bot after its body loses the merge-risk grade", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  const base = await panel(pr);
  const last = await finalRead(pr, reviewer, base, 1, major("greet 1"));
  await finalRead(pr, reviewer, last, 2, clean);
  await pr.commit("feature.ts", "greet 3\n");
  pr.pullRequestState({ body: "Greets new members." });
  await expect(pr.reviewBot(1)).rejects.toThrow(`${spent(3, "medium")}, so the review bot reads this PR no more.`);
  expect(pr.botRuns()).toBe(0);
});

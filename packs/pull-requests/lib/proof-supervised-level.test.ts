import { afterEach, expect, test } from "bun:test";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, settings, type Checkout } from "./proof-testing.ts";
import type { DecisionState } from "./decision-ledger.ts";
import { reviewLevel } from "./review-level.ts";

afterEach(cleanFixtures);

const major = "FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n";
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const levelCard = "Which review level does example/product#42 get?";
const roundCard = "Ask the user with your question tool. Question: \"Run one more review round? example/product#42:";

async function supervisedAt(grade: string) {
  const pr = await checkout();
  inMode(pr, "supervised");
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.reviewCeiling": 1 });
  pr.pullRequestState({ body: graded("non-critical", grade) });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major) };
}

async function panel(pr: Checkout) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answerFixed(pr, "1", 3);
  return pr.git("rev-parse", "HEAD");
}

async function cleanRead(pr: Checkout, base: string, step: number) {
  await pr.commit("feature.ts", `greet ${step}\n`);
  return pr.hedge("review", "--scope", "final", "--base", base);
}

const setLine = (level: string) => new RegExp(`^Review level: ${level} \\(set by 👤 on \\d{4}-\\d{2}-\\d{2}: ${levelCard.replace(/[?#]/g, "\\$&")}\\)$`, "m");

test("in mode supervised level set records the user's answer to the level card as the plain question and level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", levelCard);
  const set = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(set.output).toMatch(setLine("medium"));
  expect(set.output).toContain("voids its gate pass");
  expect((await pr.hedge("level")).output).toMatch(setLine("medium"));
});

test("in mode supervised level set accepts a level card that names the PR as a Markdown link", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", "Which review level does [example/product#42](https://github.com/example/product/pull/42) get?");
  expect((await pr.hedge("level", "set", "high", "--message", "request-1:0")).output).toMatch(setLine("high"));
});

test("in mode supervised level set refuses a reason of the agent's own and names the card to ask", async () => {
  const { pr } = await supervisedAt("low");
  await expect(pr.hedge("level", "set", "medium", "--reason", "the change is small")).rejects.toThrow(`the thread runs in mode supervised (hedge mode show), where the user sets the level. Ask "${levelCard}"`);
});

test("in mode supervised level set refuses a card answered with another level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", levelCard);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow(`The user chose "High", not "medium"`);
});

test("in mode supervised level set refuses another PR's card", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", "Which review level does example/product#7 get?");
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
});

test("a level card with words after the question is refused before its answer is used, and the level stays derived", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", `${levelCard} It touches the gate.`);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
});

test("a second level set with the same answer finishes the run instead of refusing the used answer", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  const again = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(again.code).toBe(0);
  expect(again.output).toContain("voids its gate pass");
});

test("a level the user set with 👍 counts as the user's, and one the agent set does not", () => {
  const body = graded("non-critical", "medium");
  const ref = { repository: "example/product", pr: 42 };
  const set = (mark: string) => ({ id: "d-1", at: "2026-10-25T12:00:00Z", class: "review", mark, question: levelCard, answer: '2026-10-25 "medium"', scope: { prs: ["example/product#42"] }, where: { thread: "t", machine: "m" } }) as unknown as DecisionState;
  expect(reviewLevel(body, [set("👍")], ref)).toMatchObject({ level: "medium", user: true });
  expect(reviewLevel(body, [set("🤖")], ref)).not.toHaveProperty("user");
});

test("in mode supervised a level the user set runs the reads it allows with no card, and the read past them asks for one", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 4)).rejects.toThrow(roundCard);
});

test("in mode supervised a derived level asks for a card at the first read past the ceiling, as before", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  const base = await panel(pr);
  reviewer.answer(clean);
  await expect(cleanRead(pr, base, 1)).rejects.toThrow(roundCard);
});

test("reads the agent ran on its own reasons in mode auto leave the user's covered reads whole", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  inMode(pr, "auto");
  for (const step of [1, 2]) {
    await pr.commit("feature.ts", `greet ${step}\n`);
    expect((await pr.hedge("review", "--scope", "final", "--base", base, "--agent", "one more look")).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  inMode(pr, "supervised");
  for (const step of [3, 4, 5]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 6)).rejects.toThrow(roundCard);
});

test("a level card whose link opens another PR is refused, whatever its label says", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", "Which review level does [example/product#42](https://github.com/example/product/pull/7) get?");
  await expect(pr.hedge("level", "set", "high", "--message", "request-1:0")).rejects.toThrow("not the level card");
});

test("a retry of an answer that a newer level answer replaced is refused", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  pr.choose("High", levelCard);
  await pr.hedge("level", "set", "high", "--message", "request-2:0");
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("already recorded");
  expect((await pr.hedge("level")).output).toMatch(setLine("high"));
});

test("a retry of the recorded answer after the first read pinned it still voids the gate passes", async () => {
  const { pr } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  await panel(pr);
  const again = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(again.output).toContain("voids its gate pass");
  expect(again.output).toContain("pinned at the PR's first read");
});

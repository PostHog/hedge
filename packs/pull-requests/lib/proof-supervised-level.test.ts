import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localLedger } from "./decision-ledger.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = "FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n";
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const levelCard = "Which review level does example/product#42 get?";
const capReached = "The review budget of 3 reads at review level medium is spent, and no read checks the production changes since";
const roundCard = "Ask the user with your question tool. Question: \"Run one more review round? example/product#42:";

async function supervisedAt(grade: string) {
  const pr = await checkout();
  inMode(pr, "supervised");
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
  expect((await pr.decide("list", "--class", "review")).output).toContain("example/product#42");
});

test("a level set run again with the same answer, after its decision landed, voids the gate passes again and records nothing twice", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", levelCard);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).code).toBe(0);
  const head = await pr.git("rev-parse", "HEAD");
  const voids = async () => (await localLedger(pr.home).read()).filter((event) => event.type === "gate" && event.commit === head && !event.passed).length;
  const before = await voids();
  const again = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(again.output).toMatch(setLine("medium"));
  expect(await voids()).toBeGreaterThan(before);
  expect((await pr.decide("list", "--class", "review")).output.match(/Which review level does example\/product#42 get\?/g)).toHaveLength(1);
});

test("the user's answer to the level card is recorded even when an agent set that level before", async () => {
  const { pr } = await supervisedAt("low");
  inMode(pr, "auto");
  expect((await pr.hedge("level", "set", "medium", "--reason", "the change is small")).code).toBe(0);
  inMode(pr, "supervised");
  pr.choose("Medium (Recommended)", levelCard);
  const set = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(set.output).toMatch(setLine("medium"));
});

test("a level card answer whose time T3 gives in another form still sets the level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", levelCard);
  const words = pr.reader.words!;
  pr.reader.words = async (thread) => (await words(thread)).map((word) => ({ ...word, at: "2026-12-3 08:00:00 GMT" }));
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).output).toMatch(setLine("medium"));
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

test("in mode supervised level set refuses a choice that joins the level and its recommended mark", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium(Recommended)", levelCard);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow(`The user chose "Medium(Recommended)", which names no level`);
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
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("example/product#42");
});

test("a level the user picked with 👍 through decision record sets the level, and its budget ends the reads", async () => {
  const { pr, reviewer } = await supervisedAt("low");
  pr.choose("medium", levelCard);
  expect((await pr.decide("record", "--mark", "👍", "--class", "review", "--pr", "example/product#42", "--message", "request-1:0")).code).toBe(0);
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👍");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 3)).rejects.toThrow(capReached);
});

test("in mode supervised a level the user set runs the reads of its budget with no card, and the read past it is refused, not asked", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  const refused = await cleanRead(pr, base, 3).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(capReached);
  expect(refused).not.toContain(roundCard);
});

test("a read under another spelling of the repository counts in the same budget", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await pr.commit("feature.ts", "greet 3\n");
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow("The review budget of 3 reads at review level medium is spent. At review level medium no further read runs");
});

async function unreadableUnderAnotherSpelling(pr: Checkout) {
  const respelled = join(pr.pullRequest, "../../../Example/Product/42/reviews/1");
  mkdirSync(respelled, { recursive: true });
  writeFileSync(join(respelled, "round.json"), "{}");
  writeFileSync(join(respelled, "findings.md"), "FINDINGS:\n(none)\n");
  chmodSync(join(respelled, "findings.md"), 0);
}

test("at a high level the user set, reads under another spelling count from their reservations alone, so an unreadable findings file there blocks nothing", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", levelCard);
  await pr.hedge("level", "set", "high", "--message", "request-1:0");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("at a medium level the user set, reads under another spelling count from their reservations alone, so an unreadable findings file there blocks nothing", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("at a derived level, reads under another spelling count from their reservations alone, so an unreadable findings file there blocks nothing", async () => {
  const { pr } = await supervisedAt("high");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("a level card that names the PR as a Markdown link is refused before its answer is used", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", "Which review level does [example/product#42](https://github.com/example/product/pull/42) get?");
  await expect(pr.hedge("level", "set", "high", "--message", "request-1:0")).rejects.toThrow("not a Markdown link");
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("example/product#42");
});

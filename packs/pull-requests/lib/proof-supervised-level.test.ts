import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localLedger } from "./decision-ledger.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, settings, type Checkout } from "./proof-testing.ts";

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

test("a level card counts by its structure: a reworded one that asks the level of this PR, at its head when it names one, sets the level at the PR's GitHub head, and one that names another PR, a second PR in any form, another head, words around the question, or no level is refused", async () => {
  const { pr } = await supervisedAt("low");
  const head = await pr.git("rev-parse", "HEAD");
  const refused = [
    "Which review level does example/product#7 get?",
    "Which review level do example/product#42 and example/product#7 get?",
    `Which review level does example/product#42 at ${"c".repeat(40)} get?`,
    `Which review level does example/product#42 at ${head} get, after ${"c".repeat(40)}?`,
    "Which merge-risk grade does example/product#42 get?",
    "Which merge-risk level does example/product#42 get?",
    "Which review level does example/product#42 get, together with #43?",
    "Which review level does [example/product#43](https://github.com/example/product/pull/42) get?",
    "Which review level does example/product#42 get once CI is green?",
    "The review level of example/product#42 stays low. Should I merge it?",
    "What review level did example/product#42 get last time?",
    "Only if CI passes: which review level does example/product#42 get?",
    "Which review level does [example/product#42](https://github.com/example/product/pull/42/../43) get?",
    "It touches the gate. Which review level does example/product#42 get?",
    "Which review [level](https://github.com/example/product/pull/42) does example/product#42 get?",
    `Which review level does example/product#42 get? ${"x".repeat(1000)}`.slice(0, 1000),
  ];
  for (const [index, question] of refused.entries()) {
    pr.choose("Medium", question);
    await expect(pr.hedge("level", "set", "medium", "--message", `request-${index + 1}:0`)).rejects.toThrow("not the level card");
  }
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("example/product#42");
  const reworded = `What review level should [example/product#42](https://github.com/example/product/pull/42) at ${head} get?`;
  pr.githubHead("d".repeat(40));
  pr.choose("Medium", reworded);
  await expect(pr.hedge("level", "set", "medium", "--message", `request-${refused.length + 1}:0`)).rejects.toThrow(`no head but ${"d".repeat(40)}`);
  pr.githubHead(undefined);
  pr.choose("Medium", reworded);
  expect((await pr.hedge("level", "set", "medium", "--message", `request-${refused.length + 2}:0`)).output).toMatch(setLine("medium"));
});

test("decision record files a reworded level card at the PR's GitHub head as level set does, and refuses one at another head, or with words after its question, or for two PRs, without using up the answer", async () => {
  const { pr } = await supervisedAt("low");
  const head = await pr.git("rev-parse", "HEAD");
  for (const [index, question] of ["Which review level does example/product#42 get? CI is still running.", "Which review [level](https://github.com/example/product/pull/42) does example/product#42 get?", "What risk level did we derive? Which review level does example/product#42 get?", "Review choice:Which review level does example/product#42 get?", "What should the review level be for example/product#42?"].entries()) {
    pr.choose("High", question);
    await expect(pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", `request-${index + 1}:0`)).rejects.toThrow("not the level card");
  }
  pr.choose("High", "Which review level do example/product#42 and example/product#7 get?");
  await expect(pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--pr", "example/product#7", "--message", "request-6:0")).rejects.toThrow("A level card sets the review level of one PR");
  pr.choose("High", "What risk level should we report for example/product#42?");
  expect((await pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", "request-7:0")).code).toBe(0);
  pr.choose("High", "What risk level should we report for example/product#42, given the review level already chosen?");
  expect((await pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", "request-8:0")).code).toBe(0);
  pr.choose("High", "What risk level should we report for example/product#42, regardless of which review level it gets?");
  expect((await pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", "request-9:0")).code).toBe(0);
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
  const card = `What review\nlevel should example/product#42 at ${head} get?`;
  pr.githubHead("d".repeat(40));
  pr.choose("High", card);
  await expect(pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", "request-10:0")).rejects.toThrow(`no head but ${"d".repeat(40)}`);
  pr.githubHead(undefined);
  expect((await pr.decide("record", "--mark", "👤", "--class", "review", "--pr", "example/product#42", "--message", "request-10:0")).code).toBe(0);
  expect((await pr.hedge("level")).output).toMatch(setLine("high"));
});

test("a level the user picked with 👍 on a reworded card through decision record sets the level under the plain question and covers the reads it allows", async () => {
  const { pr, reviewer } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", "What review level should [example/product#42](https://github.com/example/product/pull/42) get?");
  expect((await pr.decide("record", "--mark", "👍", "--class", "review", "--pr", "example/product#42", "--message", "request-1:0")).code).toBe(0);
  expect((await pr.hedge("level")).output).toContain(`Review level: medium (set by 👍 on 2026-10-25: ${levelCard})`);
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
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

test("a pin an earlier engine wrote for the user's level, without the user flag, still covers the reads it allows", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  const round = join(pr.pullRequest, "reviews/1/round.json");
  const { pin: { level, source }, ...reservation } = JSON.parse(readFileSync(round, "utf8"));
  writeFileSync(round, JSON.stringify({ ...reservation, pin: { level, source } }));
  reviewer.answer(clean);
  for (const step of [1, 2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 4)).rejects.toThrow(roundCard);
});

test("a numbered round past the ceiling is a covered read, and counts toward the 3", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  const reviewed = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "fixes", "--base", reviewed)).code).toBe(0);
  let base = await pr.git("rev-parse", "HEAD");
  for (const step of [2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 4)).rejects.toThrow(roundCard);
});

test("covered reads under another spelling of the repository count toward the same 3", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  reviewer.answer(major);
  await pr.commit("feature.ts", "greet 4\n");
  await pr.hedge("review", ...respelled);
  expect((await pr.hedge("review", "--wait", ...respelled)).code).toBe(0);
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: the change keeps the case\n2. fixed: the change keeps the case\n3. fixed: the change keeps the case\n");
  expect((await pr.hedge("respond", "--round", "1", "responses.md", ...respelled)).code).toBe(0);
  const respelledBase = await pr.git("rev-parse", "HEAD");
  reviewer.answer(clean);
  await pr.commit("feature.ts", "greet 5\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", respelledBase, ...respelled)).rejects.toThrow(roundCard.replace("example/product", "Example/Product"));
});

async function unreadableUnderAnotherSpelling(pr: Checkout) {
  const respelled = join(pr.pullRequest, "../../../Example/Product/42/reviews/1");
  mkdirSync(respelled, { recursive: true });
  writeFileSync(join(respelled, "round.json"), "{}");
  writeFileSync(join(respelled, "findings.md"), "FINDINGS:\n(none)\n");
  chmodSync(join(respelled, "findings.md"), 0);
}

test("a high level the user set never reads the reviews under another spelling of the repository", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", levelCard);
  await pr.hedge("level", "set", "high", "--message", "request-1:0");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("covered reads under another spelling count from their reservations alone, so an unreadable findings file there blocks nothing", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("a review the user's level does not cover never reads the reviews under another spelling of the repository", async () => {
  const { pr } = await supervisedAt("high");
  await unreadableUnderAnotherSpelling(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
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

test("reads the user's level covered leave the agent its own 3 reads past the budget after a switch to mode auto", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2, 3]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  inMode(pr, "auto");
  for (const step of [4, 5, 6]) {
    await pr.commit("feature.ts", `greet ${step}\n`);
    expect((await pr.hedge("review", "--scope", "final", "--base", base, "--agent", "one more look")).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await pr.commit("feature.ts", "greet 7\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "one more look")).rejects.toThrow("3 reads past the budget ran on the agent's reasons");
});

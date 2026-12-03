import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, settings, type Checkout } from "./proof-testing.ts";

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
  writeFileSync(join(pr.repository, "responses.md"), [1, 2, 3].map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

async function cleanRead(pr: Checkout, base: string, step: number) {
  await pr.commit("feature.ts", `greet ${step}\n`);
  return pr.hedge("review", "--scope", "final", "--base", base);
}

test("in mode supervised level set records the user's answer to the level card, and refuses another level, another question or a reason of the agent's own", async () => {
  const { pr } = await supervisedAt("low");
  await expect(pr.hedge("level", "set", "medium", "--reason", "the change is small")).rejects.toThrow("the thread runs in mode supervised");
  pr.choose("High", levelCard);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow(`The user chose "High", not "medium"`);
  pr.choose("Medium", "Which review level does example/product#7 get?");
  await expect(pr.hedge("level", "set", "medium", "--message", "request-2:0")).rejects.toThrow("answers another question");
  pr.choose("Medium (Recommended)", levelCard);
  const set = await pr.hedge("level", "set", "medium", "--message", "request-3:0");
  expect(set.output).toMatch(new RegExp(`^Review level: medium \\(set by 👤 on \\d{4}-\\d{2}-\\d{2}: ${levelCard.replace(/[?#]/g, "\\$&")}\\)$`, "m"));
  expect(set.output).toContain("voids its gate pass");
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

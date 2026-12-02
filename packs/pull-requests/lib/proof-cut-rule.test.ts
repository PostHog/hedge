import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, graded, inMode, productionMajor, reviewHeadFixed, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const cutRule = "Final reads final-1, final-2 and final-3 each found a blocker or major the PR introduced";

async function readWithBlocker(pr: Checkout, read: number, base: string, response = "fixed: the change keeps the case") {
  await pr.commit("feature.ts", `greet ${read}\n`);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", `read ${read} checks the fix`)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), productionMajor("feature.ts:1", `greet ${read}`));
  expect((await pr.hedge("review-finish", "--round", `final-${read}`, "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  writeFileSync(join(pr.repository, "responses.md"), `1. ${response}\n`);
  expect((await pr.hedge("respond", "--round", `final-${read}`, "responses.md")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

async function threeFailingReads() {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await reviewHeadFixed(pr, "feature.ts:1", "greet");
  for (const read of [1, 2, 3]) base = await readWithBlocker(pr, read, base);
  await pr.commit("feature.ts", "greet 4\n");
  return { pr, base };
}

const readCommit = (pr: Checkout, read: string) => JSON.parse(readFileSync(join(pr.pullRequest, "reviews", read, "round.json"), "utf8")).commit as string;
const cut = (pr: Checkout, read: string, ...more: string[]) => cutNaming(pr, read, readCommit(pr, read), ...more);
const cutNaming = (pr: Checkout, read: string, commit: string, ...more: string[]) => pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", `Cut the greeting parser after ${read} at ${commit}?`, "--answer", "Cut it to the plain name", "--rejected", "Fix the parser again", "--reason", "Three reads each found a new case", ...more);
const fourthRead = (pr: Checkout, base: string) => pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "read 4 checks the fix");

test("after three final reads in a row that each find a production blocker or major, the agent's fourth read waits for a scope decision that names the third read and its commit", async () => {
  const { pr, base } = await threeFailingReads();
  await expect(fourthRead(pr, base)).rejects.toThrow(`${cutRule}. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: hedge decision record --mark 🤖 --class scope --pr example/product#42`);

  expect((await cut(pr, "final-3", "--link", "t3-thread://side-fix")).code).toBe(0);
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);

  expect((await cut(pr, "final-3")).code).toBe(0);
  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("a cut that names an earlier read, or the last read with another commit, lifts nothing", async () => {
  const { pr, base } = await threeFailingReads();
  const last = readCommit(pr, "final-3");
  expect((await cut(pr, "final-2")).code).toBe(0);
  expect((await cutNaming(pr, "final-2", last)).code).toBe(0);
  expect((await cutNaming(pr, "final-3", `${last.slice(0, 7)}${"0".repeat(33)}`)).code).toBe(0);
  expect((await cutNaming(pr, "final-3", last.slice(0, 12))).code).toBe(0);

  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
});

test("a read whose finding the author rejects breaks the run of reads", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await reviewHeadFixed(pr, "feature.ts:1", "greet");
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base, "rejected: the name is kept on line 2");
  base = await readWithBlocker(pr, 3, base);
  await pr.commit("feature.ts", "greet 4\n");

  expect((await fourthRead(pr, base)).code).toBe(0);
});

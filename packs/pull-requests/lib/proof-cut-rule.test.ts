import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, graded, inMode, productionMajor, reviewHeadFixed, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const cutRule = "Final reads final-1, final-2 and final-3 each found a blocker or major the PR introduced";

async function readWithBlocker(pr: Checkout, read: number, base: string, response = "fixed: the change keeps the case", extra: string[] = []) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", base, ...extra)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), productionMajor("feature.ts:1", `greet ${read}`));
  expect((await pr.hedge("review-finish", "--round", `final-${read}`, "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  writeFileSync(join(pr.repository, "responses.md"), `1. ${response}\n`);
  expect((await pr.hedge("respond", "--round", `final-${read}`, "responses.md")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

async function threeFailingReads(grade = "high", tier = "non-critical") {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded(tier, grade) });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await reviewHeadFixed(pr, "feature.ts:1", "greet");
  const extraFor = (read: number) => grade === "low" && read >= 3 ? ["--agent", `read ${read} checks the fix`] : [];
  for (const read of [1, 2, 3]) base = await readWithBlocker(pr, read, base, "fixed: the change keeps the case", extraFor(read));
  await pr.commit("feature.ts", "greet 4\n");
  return { pr, base };
}

const cut = (pr: Checkout, question: string, ...more: string[]) => pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", question, "--answer", "Cut it to the plain name", "--rejected", "Fix the parser again", "--reason", "Three reads each found a new case", ...more);
const fourthRead = (pr: Checkout, base: string, ...more: string[]) => pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "read 4 checks the fix", ...more);
const refusal = (pr: Checkout, base: string) => fourthRead(pr, base).then(() => "", (error: Error) => error.message);
const suffixIn = (refused: string) => refused.match(/ after final-\d+ \(findings [0-9a-f]{12}\)\?/)![0];

test("after three final reads in a row that each find a production blocker or major, the agent's fourth read waits for a scope decision that ends with the third read and a digest of its findings", async () => {
  const { pr, base } = await threeFailingReads("high");
  const refused = await refusal(pr, base);
  expect(refused).toContain(`${cutRule}. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: hedge decision record --mark 🤖 --class scope --pr example/product#42 --question 'Cut <what> after final-3 (findings `);
  const suffix = suffixIn(refused);
  const reviewed = await pr.git("rev-parse", "HEAD~1");
  expect(suffix).toBe(` after final-3 (findings ${createHash("sha256").update(`${reviewed}\n${productionMajor("feature.ts:1", "greet 3")}`).digest("hex").slice(0, 12)})?`);

  expect((await cut(pr, `Cut the greeting parser${suffix}`, "--link", "t3-thread://side-fix")).code).toBe(0);
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);

  expect((await cut(pr, `Cut the greeting parser${suffix}`)).code).toBe(0);
  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("at review level low, the cut brake also stops the second post-stage delta read when final-1, final-2, and final-3 all found introduced bugs", async () => {
  const { pr, base } = await threeFailingReads("low");
  const refused = await refusal(pr, base);
  expect(refused).toContain(cutRule);
  const suffix = suffixIn(refused);
  expect((await cut(pr, `Cut the greeting parser${suffix}`)).code).toBe(0);
  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("a cut recorded before the third read's findings exist, or that names another read or puts its digest elsewhere, lifts nothing", async () => {
  const { pr, base } = await threeFailingReads("high");
  const suffix = suffixIn(await refusal(pr, base));
  const digest = suffix.match(/[0-9a-f]{12}/)![0];
  for (const question of [
    "Cut the parser after final-3 (findings 000000000000)?",
    `Cut the parser${suffix.replace("final-3", "final-2")}`,
    `Cut the parser${suffix} Keep the rest.`,
    `Cut the parser after final-3? Its findings are ${digest}.`,
  ]) expect((await cut(pr, question)).code).toBe(0);

  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
});

test("a read whose finding the author rejects breaks the run of reads", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("non-critical", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await reviewHeadFixed(pr, "feature.ts:1", "greet");
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base, "rejected: the name is kept on line 2");
  base = await readWithBlocker(pr, 3, base);
  await pr.commit("feature.ts", "greet 4\n");

  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("in mode supervised the cut is the user's card answer, a No cut answer keeps the next read held, and an explicit --override runs anyway", async () => {
  const { pr, base } = await threeFailingReads("high");
  inMode(pr, "supervised");
  const read = () => pr.hedge("review-start", "--scope", "final", "--base", base);
  const refused = await read().then(() => "", (error: Error) => error.message);
  expect(refused).toContain(`${cutRule}. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: ask the user with your question tool, in a question that names example/product#42 and ends with 'after final-3 (findings `);
  expect(refused).toContain("with each cut as an option that starts with Cut and No cut as another");
  const question = `Cut the greeting parser of example/product#42 ${refused.match(/after final-3 \(findings [0-9a-f]{12}\)\?/)![0]}`;

  for (const answer of ["No cut", "No cut (Recommended)", "Keep the scope as it is.", "No cut to the parser. Remove the fallback branch."]) {
    pr.choose(answer, question);
    expect((await pr.decide("record", "--mark", "👤", "--class", "scope", "--pr", "example/product#42")).code).toBe(0);
    await expect(read()).rejects.toThrow(cutRule);
  }

  pr.choose("Cut the fallback branch (Recommended)", question);
  expect((await pr.decide("record", "--mark", "👤", "--class", "scope", "--pr", "example/product#42")).code).toBe(0);
  expect((await read()).code).toBe(0);
});

test("in mode supervised an agent's cut recorded in mode auto keeps the next read held", async () => {
  const { pr, base } = await threeFailingReads("high");
  const suffix = suffixIn(await refusal(pr, base));
  expect((await cut(pr, `Cut the greeting parser${suffix}`)).code).toBe(0);
  inMode(pr, "supervised");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", base)).rejects.toThrow(cutRule);
});

test("an agent's No cut scope decision keeps the next read held until an affirmative Cut decision is recorded", async () => {
  const { pr, base } = await threeFailingReads("high");
  const suffix = suffixIn(await refusal(pr, base));
  expect((await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", `Cut the greeting parser${suffix}`, "--answer", "No cut", "--rejected", "Cut the parser", "--reason", "Keep the current scope")).code).toBe(0);
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
  expect((await cut(pr, `Cut the greeting parser${suffix}`)).code).toBe(0);
  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("answering a final-read production major known once the base budget is spent does not clear the three-failing-reads cut brake", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: `${graded("non-critical", "low")}\n\n## Known issues\n\n- major: feature.ts:1 greet 3\n` });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await reviewHeadFixed(pr, "feature.ts:1", "greet");
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base);
  base = await readWithBlocker(pr, 3, base, "known: listed under Known issues", ["--agent", "read 3 checks the fix"]);
  await pr.commit("feature.ts", "greet 4\n");
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
});

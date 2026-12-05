import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { levelLockDirectory, startReview, type LockBudget } from "./proof.ts";
import { roundLock, withRoundLock } from "./proof-panel.ts";
import { checkout, cleanFixtures, fakeModel, graded, inMode, productionMajor, type Checkout } from "./proof-testing.ts";
import { spawnAsync } from "../../../src/testing/spawn.ts";

afterEach(cleanFixtures);

const cutRule = "Final reads final-1, final-2 and final-3 each found a blocker or major the PR introduced";
const cleanPanel = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";

async function runPanel(pr: Checkout) {
  fakeModel(pr, "REVIEWER", cleanPanel);
  expect((await pr.hedge("review")).code).toBe(0);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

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
  let base = await runPanel(pr);
  const extraFor = (read: number) => grade === "low" && read >= 3 ? ["--agent", `read ${read} checks the fix`] : [];
  for (const read of [1, 2, 3]) base = await readWithBlocker(pr, read, base, "fixed: the change keeps the case", extraFor(read));
  await pr.commit("feature.ts", "greet 4\n");
  return { pr, base };
}

const cut = (pr: Checkout, question: string, ...more: string[]) => pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", question, "--answer", "Cut", "--rejected", "No cut", "--reason", "Three reads each found a new case", ...more);
const fourthRead = (pr: Checkout, base: string, ...more: string[]) => pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "read 4 checks the fix", ...more);
const refusal = (pr: Checkout, base: string) => fourthRead(pr, base).then(() => "", (error: Error) => error.message);
const suffixIn = (refused: string) => refused.match(/ after final-\d+ \(findings [0-9a-f]{12}\)\?/)![0];

test("after three final reads in a row that each find a production blocker or major, the agent's fourth read waits for a scope decision tied to the third read's printed token", async () => {
  const { pr, base } = await threeFailingReads("high");
  const refused = await refusal(pr, base);
  expect(refused).toContain(`${cutRule}. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: hedge decision record --mark 🤖 --class scope --pr example/product#42 --question 'Cut <what> after final-3 (findings `);
  const suffix = suffixIn(refused);

  const other = await checkout();
  inMode(other, "auto");
  await other.commit("feature.ts", "other start\n");
  other.pullRequestState({ body: graded("non-critical", "high") });
  await other.hedge("require", "--none", "--reason", "docs only");
  let otherBase = await runPanel(other);
  for (const read of [1, 2, 3]) otherBase = await readWithBlocker(other, read, otherBase);
  await other.commit("feature.ts", "greet other\n");
  const otherSuffix = suffixIn(await refusal(other, otherBase));
  expect(otherSuffix).not.toBe(suffix);

  expect((await cut(pr, `Cut the greeting parser${otherSuffix}`)).code).toBe(0);
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);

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
  let base = await runPanel(pr);
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base, "rejected: the name is kept on line 2");
  base = await readWithBlocker(pr, 3, base);
  await pr.commit("feature.ts", "greet 4\n");

  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("in mode supervised the cut is the user's exact Cut card choice, refusals and Cut nothing keep the read held, and --override still runs", async () => {
  const { pr, base } = await threeFailingReads("high");
  inMode(pr, "supervised");
  const read = () => pr.hedge("review-start", "--scope", "final", "--base", base);
  const refused = await read().then(() => "", (error: Error) => error.message);
  expect(refused).toContain(`${cutRule}. Cut the mechanism that keeps drawing them, never a rebuild of it, and record the cut first: ask the user with your question tool, in a question that names example/product#42, names the concrete cut, and ends with 'after final-3 (findings `);
  expect(refused).toContain('with options "Cut" and "No cut"');
  const question = `Cut the fallback branch of example/product#42 ${refused.match(/after final-3 \(findings [0-9a-f]{12}\)\?/)![0]}`;

  for (const answer of ["No cut", "No cut (Recommended)", "Cut nothing. Keep the parser.", "Keep the scope as it is.", "No cut to the parser. Remove the fallback branch."]) {
    pr.choose(answer, question);
    expect((await pr.decide("record", "--mark", "👤", "--class", "scope", "--pr", "example/product#42")).code).toBe(0);
    await expect(read()).rejects.toThrow(cutRule);
  }

  pr.choose("Cut (Recommended)", question);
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

test("an agent's No cut, Cut: nothing, or free-text cut decision keeps the next read held until an exact Cut decision is recorded", async () => {
  const { pr, base } = await threeFailingReads("high");
  const suffix = suffixIn(await refusal(pr, base));
  for (const answer of ["No cut", "Cut: nothing", "Cut nothing", "Cut noneOf() fallback"]) {
    expect((await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", `Cut the greeting parser${suffix}`, "--answer", answer, "--rejected", "No cut", "--reason", "Keep the current scope")).code).toBe(0);
    await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
  }
  expect((await cut(pr, `Cut noneOf() fallback${suffix}`)).code).toBe(0);
  expect((await fourthRead(pr, base)).code).toBe(0);
});

test("answering a final-read production major known once the base budget is spent does not clear the three-failing-reads cut brake", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: `${graded("non-critical", "low")}\n\n## Known issues\n\n- major: feature.ts:1 greet 3\n` });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base);
  base = await readWithBlocker(pr, 3, base, "known: listed under Known issues", ["--agent", "read 3 checks the fix"]);
  await pr.commit("feature.ts", "greet 4\n");
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
});

test("explicit --agent read on a carried test-only commit still hits the cut brake, and a conflict-resolution merge read does not erase the streak", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  for (const read of [1, 2, 3]) base = await readWithBlocker(pr, read, base);

  await pr.commit("feature.test.ts", 'test("greets", () => {});\n');
  await expect(pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "read the test")).rejects.toThrow(cutRule);

  await pr.git("reset", "-q", "--hard", base);
  const merged = await spawnAsync(["sh", "-c", `git checkout -q main && echo "greet base" > feature.ts && git add feature.ts && git commit -qm "Base greeting" && git update-ref refs/remotes/origin/main HEAD && git checkout -q feature && ! git merge -q main && echo "greet 3" > feature.ts && git add feature.ts && git commit -q --no-edit`], { cwd: pr.repository, env: pr.env });
  expect(merged.exitCode).toBe(0);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", base)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  expect((await pr.hedge("review-finish", "--round", "final-4", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  const afterConflict = await pr.git("rev-parse", "HEAD");

  await pr.commit("feature.ts", "greet 5\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", afterConflict)).rejects.toThrow(cutRule);
});

test("a failing conflict-resolution merge read counts as the third failing read toward the cut brake", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base);

  const merged = await spawnAsync(["sh", "-c", `git checkout -q main && echo "greet base" > feature.ts && git add feature.ts && git commit -qm "Base greeting" && git update-ref refs/remotes/origin/main HEAD && git checkout -q feature && ! git merge -q main && echo "greet 3" > feature.ts && git add feature.ts && git commit -q --no-edit`], { cwd: pr.repository, env: pr.env });
  expect(merged.exitCode).toBe(0);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", base)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), productionMajor("feature.ts:1", "greet 3"));
  expect((await pr.hedge("review-finish", "--round", "final-3", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: handled conflict\n");
  expect((await pr.hedge("respond", "--round", "final-3", "responses.md")).code).toBe(0);
  const afterConflict = await pr.git("rev-parse", "HEAD");

  await pr.commit("feature.ts", "greet 4\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", afterConflict)).rejects.toThrow(cutRule);
});

test("a clean automatic quiet refresh after 31 test-only commits diffs only from --base without resending production fixes and preserves the three-failing-reads cut streak", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  for (const read of [1, 2, 3]) base = await readWithBlocker(pr, read, base);

  const quiet = await spawnAsync(["sh", "-ec", `for i in $(seq 31); do echo "test(\\"greets $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Test $i"; done`], { cwd: pr.repository, env: pr.env });
  expect(quiet.exitCode).toBe(0);
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  const quietPrompt = reviewer.prompts().at(-1)!;
  expect(quietPrompt).toContain(`Review the change ${base}..`);
  expect(quietPrompt).toContain("This is a narrow final read: the diff holds only the changes since the latest reviewed commit.");
  expect(quietPrompt).not.toContain("post-budget");
  expect(quietPrompt).not.toContain("every fix since the panel");
  expect(quietPrompt).not.toContain("+greet 3");
  const afterQuiet = await pr.git("rev-parse", "HEAD");

  await pr.commit("feature.ts", "greet 5\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", afterQuiet, "--agent", "read after quiet refresh")).rejects.toThrow(cutRule);
});

test("an automatic quiet refresh on a branch returned to an earlier reviewed commit cannot bypass the cut brake when --base names a side-branch review", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  const branchPoint = await runPanel(pr);
  let side = branchPoint;
  for (const read of [1, 2, 3]) side = await readWithBlocker(pr, read, side);

  await pr.git("reset", "-q", "--hard", branchPoint);
  const quiet = await spawnAsync(["sh", "-ec", `for i in $(seq 31); do echo "test(\\"greets $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Test $i"; done`], { cwd: pr.repository, env: pr.env });
  expect(quiet.exitCode).toBe(0);

  await expect(pr.hedge("review-start", "--scope", "final", "--base", side)).rejects.toThrow(cutRule);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", branchPoint)).code).toBe(0);
  const round = JSON.parse(readFileSync(join(pr.pullRequest, "reviews/final-4/round.json"), "utf8"));
  expect(round.quietRead).toBe(true);
  expect(round.from).toBe(branchPoint);
});

test("respond takes the budget lock so a concurrent answer change cannot slip past the cut brake while a reservation awaits pin verification", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base);
  base = await readWithBlocker(pr, 3, base, "rejected: not a defect");
  const head = await pr.commit("feature.ts", "greet 4\n");

  const identity = { repository: "example/product", pr: 42, commit: head };
  const fixedFile = join(pr.repository, "responses-fixed.md");
  writeFileSync(fixedFile, "1. fixed: actually a defect\n");
  const lock = await roundLock({ pid: process.pid, now: () => pr.clock.now, startTime: async () => "Sun Oct 25 11:00:00 2026" });
  const levelDir = levelLockDirectory(pr.home, identity);
  mkdirSync(levelDir, { recursive: true });
  const holdBudget: LockBudget = (reviews, step) => withRoundLock(reviews, lock, () => withRoundLock(levelDir, lock, step));

  let respondError = "";
  const reserved = await startReview(pr.home, identity, {
    scope: "final",
    base,
    from: base,
    limits: { level: "high" },
    pin: { level: "high", source: "body" },
    pinNow: async () => {
      respondError = await pr.hedge("respond", "--round", "final-3", "responses-fixed.md").then(() => "", (error: Error) => error.message);
      return { level: "high", source: "body" };
    },
    lockBudget: holdBudget,
    now: () => pr.clock.now,
  });
  expect(reserved.id).toBe("final-4");
  expect(respondError).toContain("holds its lock");
  expect(readFileSync(join(pr.pullRequest, "reviews/final-3/responses.md"), "utf8")).toContain("rejected: not a defect");
});

test("changing an answer to fixed between weighing and reserving rejects the reservation so the cut brake runs anew", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.ts", "greet\n");
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  let base = await runPanel(pr);
  base = await readWithBlocker(pr, 1, base);
  base = await readWithBlocker(pr, 2, base);
  base = await readWithBlocker(pr, 3, base, "rejected: not a defect");
  const head = await pr.commit("feature.ts", "greet 4\n");

  const identity = { repository: "example/product", pr: 42, commit: head };
  const fixedFile = join(pr.repository, "responses-fixed.md");
  writeFileSync(fixedFile, "1. fixed: actually a defect\n");
  const lock = await roundLock({ pid: process.pid, now: () => pr.clock.now, startTime: async () => "Sun Oct 25 11:00:00 2026" });
  const levelDir = levelLockDirectory(pr.home, identity);
  mkdirSync(levelDir, { recursive: true });
  const holdBudget: LockBudget = (reviews, step) => withRoundLock(reviews, lock, () => withRoundLock(levelDir, lock, step));

  let calls = 0;
  await expect(startReview(pr.home, identity, {
    scope: "final",
    base,
    from: base,
    limits: { level: "high" },
    pin: { level: "high", source: "body" },
    lockBudget: async (reviews, step) => {
      if (++calls === 2) expect((await pr.hedge("respond", "--round", "final-3", "responses-fixed.md")).code).toBe(0);
      return holdBudget(reviews, step);
    },
    now: () => pr.clock.now,
  })).rejects.toThrow("The reviews changed while this one weighed the budget");
});

test("legacy final reads stored under two case spellings of the repository count together in the three-failing-reads cut brake", async () => {
  const { pr, base } = await threeFailingReads("high");
  const legacy = join(pr.home, ".local/state/hedge/proof/Example/Product/42/reviews");
  mkdirSync(legacy, { recursive: true });
  renameSync(join(pr.pullRequest, "reviews/final-1"), join(legacy, "final-1"));
  await expect(fourthRead(pr, base)).rejects.toThrow(cutRule);
});

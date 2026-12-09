import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgePrompt, type JudgeInput } from "./proof-judge.ts";
import { gitCommitReader, revertsIn } from "./proof-delta.ts";
import type { Run } from "./pr-ci.ts";
import { acceptGap, checkout, cleanFixtures, fakeModel, graded, reviewHead, settings, verdict, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const installRiskSkill = (pr: Checkout) => {
  mkdirSync(join(pr.home, ".agents/skills/merge-risk"), { recursive: true });
  writeFileSync(join(pr.home, ".agents/skills/merge-risk/SKILL.md"), "# Merge risk\n\nGrade the blast radius of each changed row.\n");
  mkdirSync(join(pr.home, ".agents/skills/pr-description/references"), { recursive: true });
  writeFileSync(join(pr.home, ".agents/skills/pr-description/references/merge-risk-rules.md"), "# Merge-risk rules\n\nA one-way door takes Rollback cost high.\n");
};

const riskOnlyFail = verdict({ risk: { verdict: "fail", reason: "One text file changes: low, two-way", citations: ["feature.txt:1"] } });

async function gradedPullRequest() {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "high") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  installRiskSkill(pr);
  return pr;
}

const judgeRecords = (pr: Checkout) => {
  const directory = join(pr.pullRequest, "judge");
  return readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => join(directory, name));
};

test("a risk verdict is a report on the merge card, so a judge that fails only risk passes the gate", async () => {
  const pr = await gradedPullRequest();
  fakeModel(pr, "JUDGE", riskOnlyFail);

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(0);
  expect(gate.output).toContain("judge risk: report: disagrees: One text file changes: low, two-way (feature.txt:1)");
  expect(gate.output).not.toContain("judge risk: fail");
  expect(gate.output).toMatch(/merge card: .* · risk report: disagrees: One text file changes: low, two-way/);
});

test("a risk verdict that agrees is a report too", async () => {
  const pr = await gradedPullRequest();
  fakeModel(pr, "JUDGE", verdict({ risk: { verdict: "pass", reason: "The block matches the diff", citations: [] } }));

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(0);
  expect(gate.output).toContain("judge risk: report: agrees: The block matches the diff");
});

test("a cached judge record that failed only on risk passes under the new rule, without asking the judge again", async () => {
  const pr = await gradedPullRequest();
  const judge = fakeModel(pr, "JUDGE", riskOnlyFail);
  await pr.hedge("gate");
  for (const path of judgeRecords(pr)) writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), passed: false })}\n`);
  judge.answer(verdict({ proof: { verdict: "fail", reason: "asked again", citations: [] } }));

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(0);
  expect(judge.prompts()).toHaveLength(1);
});

test("a stored judge run that failed only on risk spends no judge budget, so the judge runs again on a new prompt", async () => {
  const pr = await gradedPullRequest();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.reviewCeiling": 1 });
  const judge = fakeModel(pr, "JUDGE", riskOnlyFail);
  await pr.hedge("gate");
  for (const path of judgeRecords(pr)) writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), passed: false })}\n`);
  pr.pullRequestState({ body: `${graded("non-critical", "high")}\nThe greeting names new members.\n` });

  const gate = await pr.hedge("gate");

  expect(gate.output).not.toContain("budget spent");
  expect(judge.prompts()).toHaveLength(2);
});

const input: JudgeInput = { cwd: ".", from: "a", commit: "b", diff: "", crossFamily: true, ci: { state: "green", detail: "" }, owed: { kinds: [] }, ledger: [], evidence: [], reviews: [], rubric: "", references: [] } as unknown as JudgeInput;

test("the judge fails review only on an open blocker, a fixed answer the code does not hold, or findings that read as the author's notes", async () => {
  const { prompt } = await judgePrompt(input);

  expect(prompt).toContain("A finding without a severity, other than a TESTS item, counts as a blocker. Fail when a blocker is open: unanswered, answered known, or rejected for a reason that does not hold.");
  expect(prompt).toContain("Fail when an answer says fixed and the code at HEAD does not hold the fix.");
  expect(prompt).toContain("Read each finding by its newest answer.");
  expect(prompt).toContain("Any other finding fails nothing on its own");
  expect(prompt).not.toContain("Fail when a blocker or major finding, or a finding without a severity, is unanswered");
});

test("the judge rates high only a bug, data loss or security hole that a user's input reaches on a changed line", async () => {
  const { prompt } = await judgePrompt(input);

  expect(prompt).toContain("high: a bug, data loss, or a security hole on a changed line that a normal user's input, or hostile input at a security boundary, reaches.");
});

test("no rule of the judge waits for the review budget: a blocker is never known, and a listed major answered known holds at any read", async () => {
  const plain = (await judgePrompt(input)).prompt;
  const withKnown = (await judgePrompt({ ...input, hasKnown: true })).prompt;

  for (const prompt of [plain, withKnown]) expect(prompt).not.toMatch(/budget/i);
  expect(plain).toContain("A blocker is never known: answered known, it stays open.");
  expect(withKnown).toContain("A blocker is never known: answered known, it stays open.");
  expect(withKnown).toContain(`Do not rate a non-blocking major high when an earlier review already raised it, the author answered it "known", and the PR body accurately lists that specific finding`);
});

test("the judge is told each exact revert of a PR commit as a fact", async () => {
  const reverts = [{ revert: "c".repeat(40), reverted: "d".repeat(40) }];

  const { prompt } = await judgePrompt({ ...input, reverts });

  expect(prompt).toContain(`Hedge checked in code that each commit below exactly reverts an earlier commit of this PR, file for file, and that no later commit reverts that revert. A finding answered fixed in a reverted commit is fixed only when the code at HEAD holds the fix, such as when a later commit applied it again.\n- ${"c".repeat(40)} reverts ${"d".repeat(40)}`);
  expect((await judgePrompt(input)).prompt).not.toContain("exactly reverts an earlier commit");
});

test("the gate tells the judge about a fix the PR reverted", async () => {
  const pr = await gradedPullRequest();
  const judge = fakeModel(pr, "JUDGE", verdict());
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.git("revert", "--no-edit", fix);
  const revert = await pr.git("rev-parse", "HEAD");

  await pr.hedge("gate");

  expect(judge.prompts().at(-1)).toContain(`- ${revert} reverts ${fix}`);
});

test("a revert of a revert brings the fix back, so the judge is told only of the later revert", async () => {
  const pr = await gradedPullRequest();
  const judge = fakeModel(pr, "JUDGE", verdict());
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.git("revert", "--no-edit", fix);
  const revert = await pr.git("rev-parse", "HEAD");
  await pr.git("revert", "--no-edit", revert);
  const again = await pr.git("rev-parse", "HEAD");

  await pr.hedge("gate", "--preview-judge");

  const prompt = judge.prompts().at(-1)!;
  expect(prompt).toContain(`- ${again} reverts ${revert}`);
  expect(prompt).not.toContain(`reverts ${fix}`);
});

async function gitWorkOfRevertWalk(baseCommits: number) {
  const pr = await checkout();
  await pr.git("checkout", "-q", "-b", "trunk");
  for (let index = 0; index < baseCommits; index++) await pr.commit("history.txt", `${index}\n`);
  await pr.commit("base.txt", "one\n");
  await pr.git("checkout", "-q", "-b", "topic");
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.git("checkout", "-q", "trunk");
  const trunk = await pr.commit("base.txt", "two\n");
  await pr.git("checkout", "-q", "topic");
  await pr.git("merge", "--no-edit", "trunk");
  await pr.git("revert", "--no-edit", fix);
  const undo = await pr.git("rev-parse", "HEAD");
  const trace = join(pr.home, "git-trace.json");
  const run: Run = (command) => {
    const result = Bun.spawnSync(command, { cwd: pr.repository, env: { ...process.env, GIT_TRACE2_EVENT: trace }, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const reverts = revertsIn(gitCommitReader(run, () => ["refs/heads/trunk"]), trunk, undo);
  const gitCommands = readFileSync(trace, "utf8").split("\n").filter((line) => line.includes('"event":"start"')).length;
  return { reverts, expected: [{ revert: undo, reverted: fix }], gitCommands };
}

test("the revert walk stops at the merge base, also when the PR merged its base, so a longer base history makes git run no more commands", async () => {
  const short = await gitWorkOfRevertWalk(1);
  const long = await gitWorkOfRevertWalk(12);

  expect(short.reverts).toEqual(short.expected);
  expect(long.reverts).toEqual(long.expected);
  expect(short.gitCommands).toBeGreaterThan(0);
  expect(long.gitCommands).toBe(short.gitCommands);
});

test("respond's help, the review help and the missing-answer error say a known answer works at any read and a blocker is never known", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.txt:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.txt\n");
  await pr.hedge("review", "--lens", "correctness");
  await pr.hedge("review", "--wait");
  writeFileSync(join(pr.repository, "responses.md"), "2. fixed in 1a2b3c4: a later fix.\n");

  const respondHelp = (await pr.hedge("respond", "--help")).output.replace(/\s+/g, " ");
  const reviewHelp = (await pr.hedge("review", "--help")).output.replace(/\s+/g, " ");
  const refused = pr.hedge("respond", "--round", "1", "responses.md");

  expect(respondHelp).toContain(`At any read, "3. known: <why>" answers a finding that the PR body lists by its file:line under Known issues; a blocker is never known`);
  expect(reviewHelp).toContain(`At any read, a non-blocking major may be listed under "## Known issues"`);
  await expect(refused).rejects.toThrow(`or "1. known: <why>" for a non-blocking finding listed under Known issues`);
});

test("a risk report that names an accepted gap's decision breaks no condition, so the judge gap still holds", async () => {
  const pr = await gradedPullRequest();
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.chooseGap("prod-shape", "No production read access");
  const id = /\[(d-[0-9a-f]+)\]/.exec((await acceptGap(pr, "prod-shape", "--condition", "feature.txt reads no stored rows")).output)![1]!;
  fakeModel(pr, "JUDGE", verdict({
    proof: { verdict: "fail", reason: "the evidence misses the greeting", citations: [] },
    risk: { verdict: "fail", reason: `the grade rests on decision ${id}`, citations: [] },
  }));
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge misreads the copy");
  pr.chooseGap("judge", "The judge misreads the copy");
  await acceptGap(pr, "judge");

  const gate = await pr.hedge("gate");

  expect(gate.output).not.toContain("broken");
  expect(gate.code).toBe(0);
});

test("the receipt page scores a stored risk-only fail as a gate pass", async () => {
  const pr = await gradedPullRequest();
  fakeModel(pr, "JUDGE", riskOnlyFail);
  await pr.hedge("gate");
  for (const path of judgeRecords(pr)) writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), passed: false })}\n`);

  expect((await pr.hedge("receipt")).code).toBe(0);

  const page = readFileSync(join(pr.pullRequest, "display", "receipt.md"), "utf8");
  expect(page).toContain("| pass | pass | pass | fail | pass | ✅ |");
  expect(page).not.toContain("❌");
});

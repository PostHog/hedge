import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgePrompt, type JudgeInput } from "./proof-judge.ts";
import { revertsIn, type CommitReader, type FileChange } from "./proof-delta.ts";
import { checkout, cleanFixtures, fakeModel, graded, reviewHead, settings, verdict, type Checkout } from "./proof-testing.ts";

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

  expect(prompt).toContain("A finding without a severity counts as a blocker. Fail when a blocker is open: unanswered, answered known, or rejected for a reason that does not hold.");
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

test("the revert walk stops at the merge base, also when the PR merged its base", () => {
  const change = (path: string, oldBlob: string, newBlob: string): FileChange => ({ status: "M", oldMode: "100644", newMode: "100644", oldBlob, newBlob, path });
  const graph: Record<string, { parents: string[]; message?: string; changes?: FileChange[] }> = {
    base0: { parents: [] }, base1: { parents: ["base0"], message: `This reverts commit ${"0".repeat(40)}.` }, base2: { parents: ["base1"] },
    fix: { parents: ["base0"], changes: [change("feature.txt", "a", "b")] },
    merge: { parents: ["fix", "base2"] },
    undo: { parents: ["merge"], message: `This reverts commit ${"f".repeat(40)}.`, changes: [change("feature.txt", "b", "a")] },
  };
  const ids: Record<string, string> = { fix: "f".repeat(40) };
  const id = (name: string) => ids[name] ?? name;
  const named = (commit: string) => Object.keys(graph).find((name) => id(name) === commit) ?? commit;
  const ancestors = (commit: string): string[] => [commit, ...(graph[commit]?.parents ?? []).flatMap(ancestors)];
  const asked: string[] = [];
  const reader: CommitReader = {
    parents: (commit) => { asked.push(named(commit)); return graph[named(commit)]?.parents.map(id); },
    changes: (_, to) => graph[named(to)]?.changes,
    filesNaming: () => [],
    message: (commit) => graph[named(commit)]?.message,
    inBase: (commit) => ancestors("base2").includes(named(commit)),
    isAncestor: (ancestor, commit) => ancestors(named(commit)).includes(named(ancestor)),
  };

  expect(revertsIn(reader, "base2", "undo")).toEqual([{ revert: "undo", reverted: id("fix") }]);
  expect(asked).not.toContain("base0");
});

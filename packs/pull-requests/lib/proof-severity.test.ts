import { expect, test } from "bun:test";
import { judgePrompt, type JudgeInput } from "./proof-judge.ts";
import { lensBrief, panelLenses, type BriefInput } from "./proof-panel.ts";
import { reviewPrompt, type ReviewInput } from "./proof-review.ts";
import type { ModelRow } from "../../base/lib/models.ts";

const review: ReviewInput = { scope: "full", from: "a", commit: "b", diff: "", diffFile: "diff.patch", crossFamily: true, title: "Greet members", body: "", rubric: "", references: [], reviewRules: "" };
const brief: BriefInput = { title: "Greet members", body: "", base: "main", from: "a", commit: "b", diff: "", diffFile: "diff.patch", changedFiles: [], note: "", settled: "", owed: "none", rubric: "" };
const judged: JudgeInput = { cwd: ".", from: "a", commit: "b", diff: "", crossFamily: true, ci: { state: "green", detail: "" }, owed: { kinds: [] }, ledger: [], evidence: [], reviews: [], rubric: "", references: [] };

const reviewRow: ModelRow = { role: "review", work: "Review", provider: "codex", model: "review-model", effort: "high" };
const lensPrompt = (name: string) => lensBrief({ ...panelLenses.get(name)!, name, row: reviewRow, security: false, knowledge: "" }, brief);

test("a single reviewer grades a missing test minor, so it needs no answer", () => {
  const prompt = reviewPrompt(review);

  expect(prompt).toContain("A major is a broken repo review rule or wrong behavior with a workaround. A missing test, or one that would still pass when the behavior breaks, is a minor.");
  expect(prompt).not.toContain("a missing test for changed behavior, or wrong behavior");
});

test.each(["correctness", "design"])("the %s lens grades a missing test minor and a major only for a bug or a contract break", (name) => {
  const prompt = lensPrompt(name);

  expect(prompt).toContain("A missing test is a **minor**, and so is a test that would still pass when the\nbehavior it names breaks.");
  expect(prompt).not.toMatch(/is `major`/);
});

test("the anti-overengineering lens receives the PR description without its merge-risk callout and grades substantial cuts major", () => {
  const body = "Adds the greeting.\n\n<!-- merge-risk -->\n**Merge risk: low**\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n\nKeeps\n\n\n\nspacing.";
  const prompt = lensBrief({ ...panelLenses.get("anti-overengineering")!, name: "anti-overengineering", row: reviewRow, security: false, knowledge: "" }, { ...brief, body });

  expect(prompt).toContain("Context (every lens except Design):");
  expect(prompt).toContain("PR description: Adds the greeting.\n\nKeeps\n\n\n\nspacing.");
  expect(prompt).not.toContain("Merge risk: low");
  expect(prompt).not.toContain("Tier:");
  expect(prompt).toContain("A missing test is a **minor**, and so is a test that would still pass when the\nbehavior it names breaks.");
  expect(prompt).toContain("Grade a substantial cut `major`:");
  expect(prompt.replace(/\s+/g, " ")).toContain("Grade a smaller cut `minor`, and grade lines alone a `nit`.");
  expect(prompt.replace(/\s+/g, " ")).toContain("or a substantial Anti-Overengineering cut.");
});

test("the judge needs no answer to a TESTS item after round 1, and never rates a missing test or a rubric breach high", async () => {
  const { prompt } = await judgePrompt(judged);

  expect(prompt).toContain("the items of a TESTS block of round 1 need one, and their fix is a test-only rewrite or delete; a TESTS item of a later round or a final read needs no answer.");
  expect(prompt).toContain("A TESTS item answered known needs no item under Known issues.");
  expect(prompt).toContain("high: a bug, data loss, or a security hole on a changed line that a normal user's input, or hostile input at a security boundary, reaches. medium: a missing test for changed behavior, a breach of the rubric, a real design or test weakness, or a bug that no such input reaches. low: a nit. Never rate a missing test or a rubric breach high.");
});

test("the judge reads NOTES items and closed lines of a verify read as needing no answer and no open blocker", async () => {
  const { prompt } = await judgePrompt(judged);

  expect(prompt).toContain("In a verify read, whose findings open with VERIFY:, NOTES items and `closed` lines need no answer and are no open blocker.");
});

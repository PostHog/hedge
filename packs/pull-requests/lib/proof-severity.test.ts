import { expect, test } from "bun:test";
import { lensBrief, panelLenses, type BriefInput } from "./proof-panel.ts";
import type { ModelRow } from "../../base/lib/models.ts";

const brief: BriefInput = { title: "Greet members", body: "", base: "main", from: "a", commit: "b", diff: "", diffFile: "diff.patch", note: "", settled: "", owed: "none", rubric: "" };

const reviewRow: ModelRow = { role: "review", work: "Review", provider: "codex", model: "review-model", effort: "high" };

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

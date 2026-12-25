import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { quizFile } from "./lib/dream/quiz.ts";
import { rulesFile } from "./lib/dream/tune.ts";

const skill = readFileSync(join(import.meta.dir, "skills/dream/SKILL.md"), "utf8");

test("the dream skill finds the memory through memory.subtree, so a memory folder inside a larger repo is read where it is", () => {
  expect(skill).toContain("`memory.subtree`");
  expect(skill).toContain("`<notes>` is `<worktree>/<memory.subtree>`, or `<worktree>` when `memory.subtree` is empty.");
  expect([...skill.matchAll(/([^\s`]*)MEMORY\.md/g)].map((match) => match[1])).toEqual(["<notes>/"]);
  expect([...skill.matchAll(/([^\s`(]*)\/(projects|tech)\//g)].map((match) => match[1])).toEqual(["<notes>", "<notes>"]);
  expect([...skill.matchAll(/`(projects|tech)\//g)]).toEqual([]);
});

test("the dream skill follows the tuned rules of the memory repo when they exist, and checks before a push that no dream changed them", () => {
  const condense = skill.split("## Condense\n")[1]!.split("\n## ")[0]!;
  expect(condense).toContain(`When \`<worktree>/${rulesFile}\` exists, follow its rules in place of the\nlist below.`);
  expect(skill).toContain(`git diff --stat origin/main...HEAD -- ${quizFile} ${rulesFile}`);
});

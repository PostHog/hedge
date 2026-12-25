import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const skillText = (name: string) => readFileSync(join(import.meta.dir, `skills/${name}/SKILL.md`), "utf8");
const skill = skillText("dream");

test("the dream skill finds the memory through memory.subtree, so a memory folder inside a larger repo is read where it is", () => {
  expect(skill).toContain("`memory.subtree`");
  expect(skill).toContain("`<notes>` is `<worktree>/<memory.subtree>`, or `<worktree>` when `memory.subtree` is empty.");
  expect([...skill.matchAll(/([^\s`]*)MEMORY\.md/g)].map((match) => match[1])).toEqual(["<notes>/"]);
  expect([...skill.matchAll(/([^\s`(]*)\/(projects|tech)\//g)].map((match) => match[1])).toEqual(["<notes>", "<notes>"]);
  expect([...skill.matchAll(/`(projects|tech)\//g)]).toEqual([]);
});

test("the deep-dream skill uses the settings and the worktree of the dream skill, opens only draft PRs, and never publishes", () => {
  const deep = skillText("deep-dream");
  expect(deep).toContain("`~/dev/dream/deep-<date>` on the branch `deep/<date>`");
  expect(deep.match(/gh pr create [^`]*/g)).toEqual(['gh pr create --draft --repo <memory.repo> --head deep/<date> --title "Deep dream <date>" --body-file dreams/week-<date>.md']);
  expect(deep).toMatch(/Never run\s+`hedge dream publish`/);
  expect(deep).toMatch(/Every pull request stays a draft/);
  expect(deep).not.toContain(".agents/memory");
});

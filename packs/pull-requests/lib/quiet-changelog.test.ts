import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { carryBreaks, gitCommitReader } from "./proof-delta.ts";
import type { Run } from "./pr-ci.ts";
import { checkout, cleanFixtures, fakeModel, graded, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

async function reviewedPullRequest(before: (pr: Checkout) => Promise<unknown> = async () => undefined) {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await before(pr);
  await pr.hedge("require", "--none", "--reason", "fixture");
  const changed = (await pr.git("diff", "--name-only", "refs/remotes/origin/main...HEAD")).split("\n").filter(Boolean);
  fakeModel(pr, "REVIEWER", `FINDINGS:\n(none)\nCOVERED: ${changed.join(", ")}\n`);
  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  return pr;
}

async function commitFile(pr: Checkout, path: string, text: string) {
  mkdirSync(dirname(join(pr.repository, path)), { recursive: true });
  return pr.commit(path, text);
}

test("a commit that changes only the root CHANGELOG.md carries the review", async () => {
  const pr = await reviewedPullRequest();

  await pr.commit("CHANGELOG.md", "# Changelog\n\n- Greet each member.\n");

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("changelog-only delta");
  expect(gate.code).toBe(0);
});

test("an exact revert of a CHANGELOG.md commit that the review covered carries the review, also under a clean base merge", async () => {
  let entry = "";
  const pr = await reviewedPullRequest(async (pr) => { entry = await pr.commit("CHANGELOG.md", "# Changelog\n\n- Greet each member.\n"); });

  await pr.git("revert", "--no-edit", entry);
  await pr.advanceBase("shared.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "origin/main");

  const gate = await pr.hedge("gate");
  expect(gate.output).not.toContain("HEAD not reviewed");
  expect(gate.code).toBe(0);
});

test("a revert of a code commit that the review covered still holds the gate", async () => {
  let code = "";
  const pr = await reviewedPullRequest(async (pr) => { code = await pr.commit("app.txt", "serve\n"); });

  await pr.git("revert", "--no-edit", code);

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("HEAD not reviewed");
  expect(gate.code).toBe(1);
});

for (const [shape, change] of [
  ["CHANGELOG.md and code together", async (pr: Checkout) => {
    writeFileSync(join(pr.repository, "CHANGELOG.md"), "# Changelog\n\n- Greet each member.\n");
    await pr.git("add", "CHANGELOG.md");
    await pr.commit("feature.txt", "greet each member\n");
  }],
  ["a CHANGELOG.md below the root", (pr: Checkout) => commitFile(pr, "packs/notes/CHANGELOG.md", "# Changelog\n")],
  ["other Markdown, such as a pack skill", (pr: Checkout) => commitFile(pr, "packs/notes/skills/greet/SKILL.md", "# Greet\n")],
] as const) {
  test(`a commit that changes ${shape} still holds the gate`, async () => {
    const pr = await reviewedPullRequest();

    await change(pr);

    const gate = await pr.hedge("gate");
    expect(gate.output).toContain("HEAD not reviewed");
    expect(gate.code).toBe(1);
  });
}

test("the push guard's carry walk passes an exact revert of a covered CHANGELOG.md commit, and breaks on a revert of covered code", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "greet\n");
  const entry = await pr.commit("CHANGELOG.md", "# Changelog\n\n- Greet each member.\n");
  const code = await pr.commit("app.txt", "serve\n");
  const read = await pr.git("rev-parse", "HEAD");
  const run: Run = (command) => {
    const result = Bun.spawnSync(command, { cwd: pr.repository, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const breaksAt = async () => carryBreaks(gitCommitReader(run, () => ["refs/remotes/origin/main"]), await pr.git("rev-parse", "HEAD"), new Set([read]), () => false).breaks;

  await pr.git("revert", "--no-edit", entry);
  expect(await breaksAt()).toEqual([]);

  await pr.git("reset", "-q", "--hard", read);
  await pr.git("revert", "--no-edit", code);
  const revert = await pr.git("rev-parse", "HEAD");
  expect(await breaksAt()).toEqual([{ commit: revert, why: `a revert of ${code.slice(0, 12)}, which the last read already covered, so it brings back code no read checked` }]);
});

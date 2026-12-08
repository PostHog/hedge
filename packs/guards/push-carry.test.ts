import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateGit } from "../../src/testing/git.ts";
import { spawnAsync } from "../../src/testing/spawn.ts";
import { checkout, cleanFixtures, graded, reviewHead, type Checkout } from "../pull-requests/lib/proof-testing.ts";
import { guardCall } from "./hooks/guards.ts";

isolateGit();

const roots: string[] = [];
afterAll(() => { cleanFixtures(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

async function refusal(pr: Checkout, command: string) {
  const root = mkdtempSync(join(tmpdir(), "push-carry-root-"));
  roots.push(root);
  return (await guardCall({ tool_name: "Bash", tool_input: { command }, cwd: pr.repository }, pr.home, root))?.hookSpecificOutput.permissionDecisionReason;
}

const lensAnswer = (findings: string) => `FINDINGS:\n${findings}\nCOVERED: app.ts, feature.txt, limits.test.ts\n`;
const minor = lensAnswer("- feature.txt:1 | minor | Design | a name reads plain | rename it | anchor: greet");

async function finishWith(pr: Checkout, round: string, findings: string) {
  writeFileSync(join(pr.repository, "findings.md"), findings);
  expect((await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
}

async function spentBudget() {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("limits.test.ts", "export const most = 3;\n");
  await pr.commit("app.ts", "import { most } from \"./limits.test.ts\";\nexport const app = most;\n");
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  pr.env.HEDGE_PROOF_REVIEWER = `cat >/dev/null; printf '%s' '${minor}'`;
  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const panel = await pr.git("rev-parse", "HEAD");
  const first = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const read = await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", first);
  await finishWith(pr, "final-2", "No findings.\n");
  return { pr, read };
}

const subjectOf = async (pr: Checkout, commit: string) => `${commit.slice(0, 12)} "${await pr.git("log", "-1", "--format=%s", commit)}"`;

describe("a push to a pull request past its review budget", () => {
  let pr: Checkout;
  let read: string;
  beforeAll(async () => { ({ pr, read } = await spentBudget()); });

  const fresh = () => pr.git("reset", "-q", "--hard", read);

  test("passes when it only adds test commits, which carry the last read", async () => {
    await fresh();
    await pr.commit("feature.test.ts", "test(\"greets every member\", () => {});\n");
    expect(await refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("is refused when a commit changes a non-test file, and names that commit, the read, and the ways out", async () => {
    await fresh();
    await pr.commit("feature.test.ts", "test(\"greets\", () => {});\n");
    const code = await pr.commit("feature.txt", "greet each member\n");
    const denied = await refusal(pr, "git push origin feature");
    expect(denied).toStartWith(`Hedge blocked this push: example/product#42 has spent its review budget of 3 reads at review level low, and pushing ${code.slice(0, 12)} to feature does not carry the last read of ${read.slice(0, 12)}, so hedge proof gate will hold the PR with "HEAD not reviewed".`);
    expect(denied).toContain(`The commits that break the carry:\n- ${await subjectOf(pr, code)}: a change to a non-test file: feature.txt\nDrop each such commit, or revert it exactly with git revert <sha>`);
    expect(denied).toContain("HEDGE_PUSH_UNREAD='<why>' git push <remote> <branch>");
  });

  test("passes once the push names its reason in HEDGE_PUSH_UNREAD, and not with an empty one", async () => {
    await fresh();
    await pr.commit("feature.txt", "greet each member\n");
    expect(await refusal(pr, "HEDGE_PUSH_UNREAD='The judge asked for this fix.' git push origin feature")).toBeUndefined();
    expect(await refusal(pr, "HEDGE_PUSH_UNREAD= git push origin feature")).toContain("Hedge blocked this push");
  });

  test("is refused for a docs hunk, which is no test either", async () => {
    await fresh();
    const docs = await pr.commit("README.md", "Greets each member.\n");
    expect(await refusal(pr, "git push origin HEAD:feature")).toContain(`- ${await subjectOf(pr, docs)}: a change to a non-test file: README.md`);
  });

  test("is refused when a test it changes is imported by code, and names the importer", async () => {
    await fresh();
    const test = await pr.commit("limits.test.ts", "export const most = 4;\n");
    expect(await refusal(pr, "git push origin feature")).toContain(`- ${await subjectOf(pr, test)}: a change to a test that code imports: limits.test.ts, imported by app.ts`);
  });

  test("passes an exact revert of a commit since the read, and refuses one that is not exact", async () => {
    await fresh();
    const code = await pr.commit("feature.txt", "greet each member\n");
    await pr.git("revert", "--no-edit", code);
    expect(await refusal(pr, "git push origin feature")).toBeUndefined();
    await fresh();
    await pr.commit("feature.txt", "greet each member\n");
    writeFileSync(join(pr.repository, "feature.txt"), "greet all members\n");
    await pr.git("commit", "-q", "-am", `Revert "Change feature.txt"\n\nThis reverts commit ${await pr.git("rev-parse", "HEAD")}.`);
    const loose = await pr.git("rev-parse", "HEAD");
    expect(await refusal(pr, "git push origin feature")).toContain(`- ${await subjectOf(pr, loose)}: a revert of ${(await pr.git("rev-parse", "HEAD~1")).slice(0, 12)} that is not exact: it does not undo that commit file for file`);
  });

  test("passes a clean merge of the base, and refuses one that resolves a conflict, with the read that carries it", async () => {
    await fresh();
    await pr.advanceBase("shared.txt", "base\n");
    await pr.git("merge", "-q", "--no-edit", "origin/main");
    expect(await refusal(pr, "git push origin feature")).toBeUndefined();
    await fresh();
    const merged = await spawnAsync(["sh", "-c", "git checkout -q main && echo 'greet base' > feature.txt && git add feature.txt && git commit -qm 'Base greeting' && git update-ref refs/remotes/origin/main HEAD && git checkout -q feature && ! git merge -q main && echo 'greet every member' > feature.txt && git add feature.txt && git commit -q --no-edit"], { cwd: pr.repository, env: pr.env });
    expect(merged.exitCode).toBe(0);
    const denied = await refusal(pr, "git push origin feature");
    expect(denied).toContain(`- ${await subjectOf(pr, await pr.git("rev-parse", "HEAD"))}: a merge of the base with a conflict resolution`);
    expect(denied).toContain("hedge proof review --repo example/product --pr 42 --scope final --base <the last reviewed commit>");
  });
});

test("a push to a pull request within its review budget passes, whatever it changes", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await reviewHead(pr);
  await pr.commit("feature.txt", "greet the member\n");
  expect(await refusal(pr, "git push origin feature")).toBeUndefined();
});

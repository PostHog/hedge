import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const lines = (count: number, changed: Record<number, string> = {}) => Array.from({ length: count }, (_, index) => changed[index + 1] ?? `line ${index + 1}`).join("\n") + "\n";
const notReviewed = (commit: string) => `review: HEAD not reviewed, last review covered ${commit.slice(0, 7)}`;
const rebaseCarry = (commit: string) => `review: review carried from ${commit.slice(0, 7)}: rebase with an unchanged PR diff`;

async function stackedReview(feature: string, base = lines(30)) {
  const pr = await checkout();
  inMode(pr, "full");
  await pr.commit("feature.ts", base);
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  pr.pullRequestState({ body: graded("non-critical", "low"), base: "stack", baseSha: stack });
  await pr.commit("feature.ts", feature);
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const reviewed = await pr.git("rev-parse", "HEAD");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD reviewed");
  return { pr, stack, reviewed };
}

async function squashAndRebase(pr: Checkout, stack: string, mainChanges: Record<string, string>) {
  await pr.git("checkout", "-q", "-b", "main-next", "refs/remotes/origin/main");
  await pr.commit("stack.ts", "stacked change\n");
  for (const [file, content] of Object.entries(mainChanges)) await pr.commit(file, content);
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await pr.git("checkout", "-q", "feature");
  await pr.git("rebase", "-q", "--onto", "refs/remotes/origin/main", stack);
  pr.pullRequestState({ base: "main", baseSha: await pr.git("rev-parse", "refs/remotes/origin/main") });
  return pr.git("rev-parse", "HEAD");
}

test("a rebase after the stacked base was squash-merged carries the review when the PR's own diff is unchanged", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain(rebaseCarry(reviewed));
  expect(gate).not.toContain("HEAD not reviewed");
  await expect(pr.hedge("review", "--scope", "final", "--base", reviewed)).rejects.toThrow(`final read carried from ${reviewed.slice(0, 7)}: rebase with an unchanged PR diff`);
});

test("a rebase that changes one line of the PR's own diff still needs a read", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  await pr.commit("feature.ts", lines(30, { 15: "greet by name" }));
  await pr.git("reset", "-q", "--soft", "HEAD~2");
  await pr.git("commit", "-q", "-m", "Change feature.ts");
  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain(notReviewed(reviewed));
  expect(gate).not.toContain("rebase with an unchanged PR diff");
});

test("a rebase onto a base that changed a file the PR touches carries only when the PR's own hunks are byte-equal", async () => {
  const far = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(far.pr, far.stack, { "feature.ts": lines(30, { 2: "moved by main" }) });
  expect((await far.pr.git("diff", "HEAD~1", "HEAD"))).toContain("+greet");
  expect((await far.pr.hedge("gate")).output).toContain(rebaseCarry(far.reviewed));

  const near = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(near.pr, near.stack, { "feature.ts": lines(30, { 12: "moved by main" }) });
  expect(await near.pr.git("diff", "HEAD~1", "HEAD")).toContain(" moved by main\n");
  expect((await near.pr.hedge("gate")).output).toContain(notReviewed(near.reviewed));

  const whitespace = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(whitespace.pr, whitespace.stack, { "hub.ts": "unrelated\n" });
  await whitespace.pr.commit("feature.ts", lines(30, { 15: "greet " }));
  await whitespace.pr.git("reset", "-q", "--soft", "HEAD~2");
  await whitespace.pr.git("commit", "-q", "-m", "Change feature.ts");
  expect((await whitespace.pr.hedge("gate")).output).toContain(notReviewed(whitespace.reviewed));
});

test("a final read records the PR's fork base, so a later rebase carries from it", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  const round = JSON.parse(readFileSync(join(pr.pullRequest, "reviews", "final-1", "round.json"), "utf8")) as { forkBase?: string };
  expect(round.forkBase).toBe(stack);
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(rebaseCarry(read));
});

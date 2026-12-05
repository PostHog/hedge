import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const lines = (count: number, changed: Record<number, string> = {}) => Array.from({ length: count }, (_, index) => changed[index + 1] ?? `line ${index + 1}`).join("\n") + "\n";
const notReviewed = (commit: string) => `review: HEAD not reviewed, last review covered ${commit.slice(0, 7)}`;
const rebaseCarry = (commit: string) => `review: review carried from ${commit.slice(0, 7)}: rebase with an unchanged PR diff`;

async function commitFile(pr: Checkout, file: string, content: string | Buffer) {
  writeFileSync(join(pr.repository, file), content);
  await pr.git("add", file);
  await pr.git("commit", "-q", "-m", `Change ${file}`);
  return pr.git("rev-parse", "HEAD");
}

async function stackedReview(feature: string | Buffer, base: string | Buffer = lines(30), attributes?: string) {
  const pr = await checkout();
  inMode(pr, "full");
  if (attributes) writeFileSync(join(pr.repository, ".git", "info", "attributes"), attributes);
  await commitFile(pr, "feature.ts", base);
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  pr.pullRequestState({ body: graded("non-critical", "low"), base: "stack", baseSha: stack });
  await commitFile(pr, "feature.ts", feature);
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const reviewed = await pr.git("rev-parse", "HEAD");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD reviewed");
  return { pr, stack, reviewed };
}

async function squashAndRebase(pr: Checkout, stack: string, mainChanges: Record<string, string | Buffer>, squashed = "stacked change\n", onMain = async () => {}) {
  await pr.git("checkout", "-q", "-b", "main-next", "refs/remotes/origin/main");
  await pr.commit("stack.ts", squashed);
  for (const [file, content] of Object.entries(mainChanges)) await commitFile(pr, file, content);
  await onMain();
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await pr.git("checkout", "-q", "feature");
  await pr.git("rebase", "-q", "--onto", "refs/remotes/origin/main", stack);
  pr.pullRequestState({ base: "main", baseSha: await pr.git("rev-parse", "refs/remotes/origin/main") });
  return pr.git("rev-parse", "HEAD");
}

async function amendPullRequest(pr: Checkout, file: string, content: string | Buffer) {
  writeFileSync(join(pr.repository, file), content);
  await pr.git("add", file);
  await pr.git("commit", "-q", "--amend", "--no-edit");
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

test("a rebase carries only when the PR diff matches against the base SHA that GitHub reports, not a local tracking ref", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  const rebased = await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  await pr.git("checkout", "-q", "-B", "feature", "refs/remotes/origin/main");
  await pr.commit("unread.ts", "never read\n");
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await pr.git("cherry-pick", rebased);
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a rebase carries only when replaying the reviewed changes gives HEAD's tree byte for byte", async () => {
  const bytes = await stackedReview(lines(30, { 15: "greet" }));
  await amendPullRequest(bytes.pr, "latin.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  const read = await bytes.pr.git("rev-parse", "HEAD");
  bytes.pr.pullRequestState({ baseSha: bytes.stack });
  await bytes.pr.hedge("review", "--scope", "final", "--base", bytes.reviewed);
  await squashAndRebase(bytes.pr, bytes.stack, { "hub.ts": "unrelated\n" });
  expect((await bytes.pr.hedge("gate")).output).toContain(rebaseCarry(read));
  await amendPullRequest(bytes.pr, "latin.txt", Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a]));
  expect((await bytes.pr.hedge("gate")).output).toContain(notReviewed(read));

  const block = ["k1", "k2", "k3", "same", "k4", "k5", "k6"];
  const twice = (change: number) => [...block.map((line, index) => change === 1 && index === 3 ? "changed" : line), ...Array.from({ length: 10 }, (_, index) => `gap ${index}`), ...block.map((line, index) => change === 2 && index === 3 ? "changed" : line)].join("\n") + "\n";
  const moved = await stackedReview(twice(2), twice(0));
  await squashAndRebase(moved.pr, moved.stack, { "hub.ts": "unrelated\n" });
  expect((await moved.pr.hedge("gate")).output).toContain(rebaseCarry(moved.reviewed));
  await amendPullRequest(moved.pr, "feature.ts", twice(1));
  expect((await moved.pr.hedge("gate")).output).toContain(notReviewed(moved.reviewed));
});

test("a full round whose saved diff left out a file of its range carries nothing", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  await commitFile(pr, "feature.ts", lines(30));
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  pr.pullRequestState({ body: graded("non-critical", "low"), base: "stack", baseSha: stack });
  await commitFile(pr, "feature.ts", lines(30, { 15: "greet" }));
  await commitFile(pr, "other.ts", "never read\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts, other.ts\n");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const reviewed = await pr.git("rev-parse", "HEAD");
  const saved = join(pr.pullRequest, "reviews", "1", "diff.patch");
  expect(readFileSync(saved, "utf8")).toContain("other.ts");
  writeFileSync(saved, await pr.git("diff", stack, reviewed, "--", "feature.ts") + "\n");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a final read extends the reviewed diff only from a commit that an earlier read covered in full", async () => {
  const straight = await stackedReview(lines(30, { 15: "greet" }));
  await straight.pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
  expect((await straight.pr.hedge("review", "--scope", "final", "--base", straight.reviewed)).code).toBe(0);
  const read = await straight.pr.git("rev-parse", "HEAD");
  await squashAndRebase(straight.pr, straight.stack, { "hub.ts": "unrelated\n" });
  expect((await straight.pr.hedge("gate")).output).toContain(rebaseCarry(read));

  const bent = await stackedReview(lines(30, { 15: "greet" }));
  await bent.pr.git("rebase", "-q", "--onto", "refs/remotes/origin/main", bent.stack);
  await bent.pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
  bent.pr.pullRequestState({ base: "main", baseSha: await bent.pr.git("rev-parse", "refs/remotes/origin/main") });
  expect((await bent.pr.hedge("review", "--scope", "final", "--base", bent.reviewed)).code).toBe(0);
  const bentRead = await bent.pr.git("rev-parse", "HEAD");
  await bent.pr.git("checkout", "-q", "-b", "main-next", "refs/remotes/origin/main");
  await bent.pr.commit("hub.ts", "unrelated\n");
  await bent.pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await bent.pr.git("checkout", "-q", "feature");
  await bent.pr.git("rebase", "-q", "refs/remotes/origin/main");
  bent.pr.pullRequestState({ baseSha: await bent.pr.git("rev-parse", "refs/remotes/origin/main") });
  expect((await bent.pr.hedge("gate")).output).toContain(notReviewed(bentRead));
});

test("a base change to whitespace at the end of the PR diff, or to the function a hunk header names, still needs a read", async () => {
  const trailing = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(trailing.pr, trailing.stack, { "feature.ts": lines(30, { 18: "line 18 " }) });
  expect((await trailing.pr.hedge("gate")).output).toContain(notReviewed(trailing.reviewed));

  const renamed = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(renamed.pr, renamed.stack, { "feature.ts": lines(30, { 11: "renamed" }) });
  expect(await renamed.pr.git("diff", "HEAD~1", "HEAD")).toContain("@@ renamed\n");
  expect((await renamed.pr.hedge("gate")).output).toContain(notReviewed(renamed.reviewed));
});

test("a Git without merge-tree --merge-base names the upgrade on the review line", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  const shims = join(pr.home, "old-git");
  mkdirSync(shims);
  writeFileSync(join(shims, "git"), `#!/bin/sh\ncase "$*" in *merge-tree*--merge-base=*) echo "error: unknown option \\\`merge-base=..." >&2; exit 129;; esac\nexec ${Bun.which("git")} "$@"\n`);
  chmodSync(join(shims, "git"), 0o755);
  pr.env.PATH = `${shims}:${pr.env.PATH}`;
  expect((await pr.hedge("gate")).output).toContain(`${notReviewed(reviewed)}; a rebase carry needs Git 2.40 or later for git merge-tree --merge-base`);
});

test("a read whose start no earlier read covered links nothing to the reviewed chain", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  const unread = await pr.commit("feature.ts", lines(30, { 5: "never read", 15: "greet" }));
  await pr.commit("feature.ts", lines(30, { 5: "never read", 15: "greet", 16: "wave" }));
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  const directory = join(pr.pullRequest, "reviews", "final-1");
  writeFileSync(join(directory, "round.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(directory, "round.json"), "utf8")), from: unread }));
  writeFileSync(join(directory, "diff.patch"), await pr.git("diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--no-relative", unread, read) + "\n");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(notReviewed(read));
});

test("a final read that left out what a merge of the moved stacked base brought in breaks the reviewed chain, so a rebase carries nothing", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await pr.git("checkout", "-q", "-b", "stack-next", stack);
  const moved = await pr.commit("stack-only.ts", "never read in this PR\n");
  await pr.git("checkout", "-q", "feature");
  await pr.git("merge", "-q", "--no-edit", moved);
  await pr.git("update-ref", "refs/remotes/origin/stack", moved);
  pr.pullRequestState({ baseSha: moved });
  await pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  expect(readFileSync(join(pr.pullRequest, "reviews", "final-1", "diff.patch"), "utf8")).not.toContain("stack-only.ts");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect(await pr.git("diff", "--name-only", "refs/remotes/origin/main", "HEAD")).toContain("stack-only.ts");
  expect((await pr.hedge("gate")).output).toContain(notReviewed(read));
});

test("after a retarget to main, a rebase carries the PR's own reviewed diff but nothing the retarget brought into the diff", async () => {
  const retargeted = async () => {
    const stacked = await stackedReview(lines(30, { 15: "greet" }));
    stacked.pr.pullRequestState({ base: "main", baseSha: await stacked.pr.git("rev-parse", "refs/remotes/origin/main") });
    await stacked.pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
    expect((await stacked.pr.hedge("review", "--scope", "final", "--base", stacked.reviewed)).code).toBe(0);
    return { ...stacked, read: await stacked.pr.git("rev-parse", "HEAD") };
  };
  const merged = await retargeted();
  await squashAndRebase(merged.pr, merged.stack, { "hub.ts": "unrelated\n" });
  expect((await merged.pr.hedge("gate")).output).toContain(rebaseCarry(merged.read));

  const kept = await retargeted();
  await kept.pr.git("checkout", "-q", "-b", "main-next", "refs/remotes/origin/main");
  await kept.pr.commit("hub.ts", "unrelated\n");
  await kept.pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await kept.pr.git("checkout", "-q", "feature");
  await kept.pr.git("rebase", "-q", "refs/remotes/origin/main");
  kept.pr.pullRequestState({ baseSha: await kept.pr.git("rev-parse", "refs/remotes/origin/main") });
  expect(await kept.pr.git("diff", "--name-only", "refs/remotes/origin/main", "HEAD")).toContain("stack.ts");
  expect((await kept.pr.hedge("gate")).output).toContain(notReviewed(kept.read));
});

test("a base that moves while the gate runs voids the rebase carry", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  pr.whileGithubReadsPull(`printf '"%s"' "${stack}" > "$(dirname "$0")/base-sha"`);
  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain("review: the PR's base moved while the gate ran, so the rebase carry does not hold; run the gate again");
  expect(gate).not.toContain(rebaseCarry(reviewed));
});

test("a base that moves while the judge runs fails the gate on a rebase carry", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  pr.env.HEDGE_PROOF_JUDGE = `printf '"%s"' "${stack}" > "${join(dirname(pr.home), "github", "base-sha")}"; ${pr.env.HEDGE_PROOF_JUDGE}`;
  const gate = await pr.hedge("gate");
  expect(gate.output).toContain(rebaseCarry(reviewed));
  expect(gate.output).toContain("review: the PR's base moved while the judge ran, so the rebase carry does not hold; run the gate again");
  expect(gate.code).toBe(1);
});

test("the replay and the diffs read no attribute of the checkout and run no merge driver, a merge.default in the user config declines the carry, and a base change to a file's mode still needs a read", async () => {
  const driven = await stackedReview(lines(30, { 15: "greet" }));
  const marker = join(driven.pr.home, "driver-ran");
  await squashAndRebase(driven.pr, driven.stack, { ".gitattributes": "feature.ts merge=evil\n", "feature.ts": lines(30, { 2: "moved by main" }) });
  writeFileSync(join(driven.pr.repository, ".git", "info", "attributes"), "* merge=local\n");
  for (const driver of ["evil", "local", "text"]) await driven.pr.git("config", `merge.${driver}.driver`, `touch ${marker}; false`);
  await driven.pr.git("config", "merge.default", "local");
  expect((await driven.pr.hedge("gate")).output).toContain(rebaseCarry(driven.reviewed));
  expect(existsSync(marker)).toBe(false);
  const userConfig = join(driven.pr.home, "gitconfig");
  writeFileSync(userConfig, `${readFileSync(driven.pr.env.GIT_CONFIG_GLOBAL ?? "/dev/null", "utf8")}[merge]\n\tdefault = local\n[merge "local"]\n\tdriver = touch ${marker}; false\n`);
  driven.pr.env.GIT_CONFIG_GLOBAL = userConfig;
  expect((await driven.pr.hedge("gate")).output).toContain(notReviewed(driven.reviewed));
  expect(existsSync(marker)).toBe(false);

  const unread = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(unread.pr, unread.stack, { ".gitattributes": "feature.ts -diff\n", "feature.ts": lines(30, { 12: "moved by main" }) });
  expect(await unread.pr.git("diff", "HEAD~1", "HEAD")).toContain("Binary files");
  expect((await unread.pr.hedge("gate")).output).toContain(notReviewed(unread.reviewed));

  const binary = await stackedReview(lines(30, { 15: "greet" }), lines(30), "feature.ts -diff\n");
  expect(readFileSync(join(binary.pr.pullRequest, "reviews", "1", "diff.patch"), "utf8")).toContain("Binary files");
  await squashAndRebase(binary.pr, binary.stack, { "feature.ts": lines(30, { 12: "moved by main" }) });
  expect((await binary.pr.hedge("gate")).output).toContain(notReviewed(binary.reviewed));

  const executable = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(executable.pr, executable.stack, {}, "stacked change\n", async () => {
    chmodSync(join(executable.pr.repository, "feature.ts"), 0o755);
    await executable.pr.git("add", "feature.ts");
    await executable.pr.git("commit", "-q", "-m", "Make feature.ts executable");
  });
  expect((await executable.pr.hedge("gate")).output).toContain(notReviewed(executable.reviewed));
});

test("a base change of one non-UTF-8 byte in a context line still needs a read", async () => {
  const latin = (changed: Record<number, string>) => Buffer.from(lines(30, { 12: "caf\u00e9", ...changed }), "latin1");
  const { pr, stack, reviewed } = await stackedReview(latin({ 15: "greet" }), latin({}));
  await squashAndRebase(pr, stack, { "feature.ts": latin({ 12: "caf\u00e8" }) });
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, inRepoMode, productionMajor, type Checkout } from "./proof-testing.ts";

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

test("a rebase onto a base that changed a file the PR touches needs a read, even far from the PR's hunks, and so does a whitespace change", async () => {
  const far = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(far.pr, far.stack, { "feature.ts": lines(30, { 2: "moved by main" }) });
  expect((await far.pr.git("diff", "HEAD~1", "HEAD"))).toContain("+greet");
  expect((await far.pr.hedge("gate")).output).toContain(notReviewed(far.reviewed));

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

test("a rebase carries only when the PR changes the reviewed bytes, byte for byte", async () => {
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

test("a full round whose base moved into HEAD before its diff was made left a file out, so a rebase carries nothing", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  await commitFile(pr, "feature.ts", lines(30));
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  pr.pullRequestState({ body: graded("non-critical", "low"), base: "stack", baseSha: stack });
  const other = await commitFile(pr, "other.ts", "never read\n");
  await commitFile(pr, "feature.ts", lines(30, { 15: "greet" }));
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  const github = join(dirname(pr.home), "github");
  const round = join(pr.pullRequest, "reviews", "1");
  pr.whileGithubReadsPull(`if [ -f "${round}/round.json" ]; then git -C "${pr.repository}" update-ref refs/remotes/origin/stack ${other}; else cp "$0" "${github}/while-reading"; fi`);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const reviewed = await pr.git("rev-parse", "HEAD");
  const [prompt] = reviewer.prompts();
  expect(prompt).toContain("+greet");
  expect(prompt).not.toContain("other.ts");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect(await pr.git("diff", "--name-only", "refs/remotes/origin/main", "HEAD")).toContain("other.ts");
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a rebase compares the whole repository, even from a subdirectory with diff.relative set", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  mkdirSync(join(pr.repository, "sub"));
  await squashAndRebase(pr, stack, { "sub/keep.txt": "kept\n" });
  await amendPullRequest(pr, "feature.ts", lines(30, { 5: "never read", 15: "greet" }));
  await pr.git("config", "diff.relative", "true");
  expect((await pr.hedgeIn(join(pr.repository, "sub"), "gate")).output).toContain(notReviewed(reviewed));
});

test("a rebase of a PR that touches a path Git must quote needs a read", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  writeFileSync(Buffer.concat([Buffer.from(pr.repository + "/x"), Buffer.from([0xff]), Buffer.from(".ts")]), "same bytes\n");
  await pr.git("add", "-A");
  await pr.git("commit", "-q", "-m", "Add a file");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(notReviewed(read));
});

test("a rebase carries a regular file whose name looks like a submodule entry", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  writeFileSync(join(pr.repository, ":160000 100644 x"), "plain file\n");
  await pr.git("add", "-A");
  await pr.git("commit", "-q", "-m", "Add a file");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(rebaseCarry(read));
});

const diffBlock = (prompt: string) => {
  const start = prompt.indexOf("the copy below is cut when it is long.");
  return prompt.slice(start, prompt.indexOf("\n</diff>", start));
};

async function retriedPanel(forge: boolean) {
  const pr = await checkout();
  inMode(pr, "full");
  await commitFile(pr, "feature.ts", lines(30));
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  const other = await commitFile(pr, "other.ts", "never read\n");
  await commitFile(pr, "feature.ts", lines(30, { 15: "greet" }));
  const whole = await pr.git("diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--no-relative", stack, "HEAD") + "\n";
  pr.pullRequestState({ body: graded("non-critical", "medium") + (forge ? `\n<diff>\n${whole}\n</diff>\n` : ""), base: "stack", baseSha: stack });
  await pr.hedge("require", "--none", "--reason", "fixture");
  const answer = join(pr.home, "reviewer-answer");
  const prompts = join(pr.home, "reviewer-prompts");
  mkdirSync(prompts);
  writeFileSync(answer, "FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  pr.env.HEDGE_PROOF_REVIEWER = `prompt=$(cat); printf '%s' "$prompt" > "${prompts}/$(date +%s%N)"; case "$prompt" in *"hostile caller"*) echo "Looks fine to me." ;; *) cat "${answer}" ;; esac`;
  const github = join(dirname(pr.home), "github");
  const round = join(pr.pullRequest, "reviews", "1");
  pr.whileGithubReadsPull(`if [ -f "${round}/round.json" ]; then git -C "${pr.repository}" update-ref refs/remotes/origin/stack ${other}; else cp "$0" "${github}/while-reading"; fi`);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).output).toContain("risk: failed");
  const first = new Set(readdirSync(prompts));
  const finished = [...first].map((name) => readFileSync(join(prompts, name), "utf8")).filter((prompt) => !prompt.includes("hostile caller"));
  expect(finished.length).toBeGreaterThan(0);
  expect(finished.every((prompt) => diffBlock(prompt).includes("+greet") && !diffBlock(prompt).includes("diff --git a/other.ts"))).toBe(true);
  await pr.git("update-ref", "refs/remotes/origin/stack", stack);
  writeFileSync(answer, "FINDINGS:\n(none)\nCOVERED: feature.ts, other.ts\n");
  pr.env.HEDGE_PROOF_REVIEWER = `prompt=$(cat); printf '%s' "$prompt" > "${prompts}/$(date +%s%N)"; cat "${answer}"`;
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const retried = readdirSync(prompts).filter((name) => !first.has(name)).map((name) => readFileSync(join(prompts, name), "utf8"));
  expect(retried.length).toBeGreaterThan(0);
  expect(retried.every((prompt) => prompt.includes("hostile caller") && diffBlock(prompt).includes("diff --git a/other.ts"))).toBe(true);
  const reviewed = await pr.git("rev-parse", "HEAD");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  return { pr, reviewed };
}

test("a panel whose finished lenses read another diff than its retry carries nothing across a rebase", async () => {
  const { pr, reviewed } = await retriedPanel(false);
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a PR body that quotes the whole diff does not stand in for the diff a finished lens read", async () => {
  const { pr, reviewed } = await retriedPanel(true);
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a panel lens without its prompt carries nothing across a rebase", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  const lenses = join(pr.pullRequest, "reviews", "1", "lenses");
  const prompts = readdirSync(lenses).filter((name) => name.endsWith(".prompt.md"));
  expect(prompts.length).toBeGreaterThan(0);
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(rebaseCarry(reviewed));
  rmSync(join(lenses, prompts[0]!));
  expect((await pr.hedge("gate")).output).toContain(notReviewed(reviewed));
});

test("a panel round that lost its plan and every lens prompt carries nothing across a rebase, though an earlier panel is intact", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  await commitFile(pr, "feature.ts", lines(30));
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stack = await pr.commit("stack.ts", "stacked change\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", "HEAD");
  pr.pullRequestState({ body: graded("non-critical", "low"), base: "stack", baseSha: stack });
  await commitFile(pr, "feature.ts", lines(30, { 15: "greet" }));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", `FINDINGS:\n${productionMajor("feature.ts:15", "greet")}COVERED: feature.ts\n`);
  await pr.hedge("review");
  await pr.hedge("review", "--wait");
  await answerFixed(pr, "1", readFileSync(join(pr.pullRequest, "reviews", "1", "findings.md"), "utf8").split("\n").filter((line) => line.startsWith("- ")).length);
  await amendPullRequest(pr, "feature.ts", lines(30, { 15: "greet", 20: "wave" }));
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  await pr.hedge("review", "--scope", "full", "--agent", "second panel of the fixture");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const reviewed = await pr.git("rev-parse", "HEAD");
  const round = join(pr.pullRequest, "reviews", "2");
  expect(JSON.parse(readFileSync(join(round, "round.json"), "utf8")).panel).toBe(true);
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect((await pr.hedge("gate")).output).toContain(rebaseCarry(reviewed));
  rmSync(join(round, "panel.json"));
  rmSync(join(round, "lenses"), { recursive: true });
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

test("a read whose start no earlier read covered links nothing to the reviewed chain", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  await pr.git("checkout", "-q", "-b", "stack-next", stack);
  const moved = await pr.commit("stack-only.ts", "never read in this PR\n");
  await pr.git("checkout", "-q", "feature");
  await pr.git("merge", "-q", "--no-edit", moved);
  const merge = await pr.git("rev-parse", "HEAD");
  await pr.git("update-ref", "refs/remotes/origin/stack", moved);
  pr.pullRequestState({ baseSha: moved });
  await pr.commit("feature.ts", lines(30, { 15: "greet", 16: "wave" }));
  expect((await pr.hedge("review", "--scope", "final", "--base", merge, "--phase", "babysit")).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  expect(await pr.git("diff", "--name-only", "refs/remotes/origin/main", "HEAD")).toContain("stack-only.ts");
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

test("a gate pass that rests on a rebase carry holds only while the PR keeps the base it checked", async () => {
  const { pr, stack } = await stackedReview(lines(30, { 15: "greet" }));
  const head = await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  const main = await pr.git("rev-parse", "refs/remotes/origin/main");
  expect((await pr.hedge("gate")).code).toBe(0);
  const gates = readFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.commit === head && event.passed === true);
  expect(gates).toEqual([expect.objectContaining({ type: "carried-gate", base: main })]);
  inRepoMode(pr.home, "full");
  const mergeOn = (baseSha: string) => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" },
    { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github: { pull: async () => ({ head, base: "main", baseSha, defaultBranch: "main", open: true }), pullFor: async () => undefined } });
  expect(await mergeOn(main)).toBeUndefined();
  expect(JSON.stringify(await mergeOn(stack) ?? "allowed")).toContain("has not passed at the head of example/product#42");
  const ledger = join(pr.home, ".local/state/hedge/decisions.jsonl");
  writeFileSync(ledger, readFileSync(ledger, "utf8").replaceAll('"type":"carried-gate"', '"type":"gate"'));
  expect(await mergeOn(main)).toBeUndefined();
  expect(JSON.stringify(await mergeOn(stack) ?? "allowed")).toContain("has not passed at the head of example/product#42");
});

test("when main moves on while a carried PR waits to merge, the merge hook waits for a new gate, and that gate carries the review again", async () => {
  const { pr, stack, reviewed } = await stackedReview(lines(30, { 15: "greet" }));
  const head = await squashAndRebase(pr, stack, { "hub.ts": "unrelated\n" });
  const checked = await pr.git("rev-parse", "refs/remotes/origin/main");
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.git("checkout", "-q", "main-next");
  await pr.commit("later.ts", "merged while the PR waited\n");
  const moved = await pr.git("rev-parse", "HEAD");
  await pr.git("update-ref", "refs/remotes/origin/main", moved);
  await pr.git("checkout", "-q", "feature");
  pr.pullRequestState({ baseSha: moved });
  inRepoMode(pr.home, "full");
  const mergeOn = (baseSha: string) => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" },
    { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github: { pull: async () => ({ head, base: "main", baseSha, defaultBranch: "main", open: true }), pullFor: async () => undefined } });
  expect(await mergeOn(checked)).toBeUndefined();
  expect(JSON.stringify(await mergeOn(moved) ?? "allowed")).toContain("has not passed at the head of example/product#42");
  expect((await pr.hedge("gate")).output).toContain(rebaseCarry(reviewed));
  expect(await mergeOn(moved)).toBeUndefined();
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
  const moved = "review: the PR's base moved while the judge ran, so the rebase carry does not hold; run the gate again";
  const gate = await pr.hedge("gate", "--json");
  expect(gate.code).toBe(1);
  expect(gate.output).not.toContain(rebaseCarry(reviewed));
  expect((JSON.parse(gate.output) as { review: unknown }).review).toMatchObject({ state: "missing", line: moved });
});

test("a rebase needs a read when the base changed the bytes of a file the PR renames", async () => {
  const renamed = await stackedReview(lines(30, { 15: "greet" }));
  await renamed.pr.git("mv", "feature.ts", "renamed.ts");
  await renamed.pr.git("commit", "-q", "--amend", "--no-edit");
  renamed.pr.pullRequestState({ baseSha: renamed.stack });
  expect((await renamed.pr.hedge("review", "--scope", "final", "--base", renamed.reviewed)).code).toBe(0);
  const read = await renamed.pr.git("rev-parse", "HEAD");
  await squashAndRebase(renamed.pr, renamed.stack, { "feature.ts": lines(30, { 2: "moved by main" }) });
  expect(await renamed.pr.git("show", "HEAD:renamed.ts")).toContain("moved by main");
  expect((await renamed.pr.hedge("gate")).output).toContain(notReviewed(read));
});

test("a rebase needs a read when the base changed the mode of a file the PR touches", async () => {
  const executable = await stackedReview(lines(30, { 15: "greet" }));
  await squashAndRebase(executable.pr, executable.stack, {}, "stacked change\n", async () => {
    chmodSync(join(executable.pr.repository, "feature.ts"), 0o755);
    await executable.pr.git("add", "feature.ts");
    await executable.pr.git("commit", "-q", "-m", "Make feature.ts executable");
  });
  expect((await executable.pr.hedge("gate")).output).toContain(notReviewed(executable.reviewed));
});

test("a rebase needs a read when the PR moves a submodule", async () => {
  const linked = await stackedReview(lines(30, { 15: "greet" }));
  await linked.pr.git("update-index", "--add", "--cacheinfo", `160000,${linked.stack},vendored`);
  await linked.pr.git("commit", "-q", "--amend", "--no-edit");
  linked.pr.pullRequestState({ baseSha: linked.stack });
  expect((await linked.pr.hedge("review", "--scope", "final", "--base", linked.reviewed)).code).toBe(0);
  const linkedRead = await linked.pr.git("rev-parse", "HEAD");
  await squashAndRebase(linked.pr, linked.stack, { "hub.ts": "unrelated\n" });
  expect((await linked.pr.hedge("gate")).output).toContain(notReviewed(linkedRead));
});

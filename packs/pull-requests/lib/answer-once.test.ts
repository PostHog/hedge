import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { mergeCardGate, mergeGate } from "../../guards/hooks/merge-gate.ts";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const ref = "example/product#42";
const link = "[example/product#42](https://github.com/example/product/pull/42)";

async function reviewed(kinds?: string) {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", ...kinds ? ["--kinds", kinds] : ["--none", "--reason", "docs only"]);
  return { pr, head: await pr.git("rev-parse", "HEAD") };
}

async function gated() {
  const at = await reviewed();
  expect((await at.pr.hedge("gate")).code).toBe(0);
  return at;
}

function hooks(pr: Checkout, head: string) {
  const where = {
    home: pr.home, env: { HEDGE_SETTINGS: pr.env.HEDGE_SETTINGS!, T3CODE_THREAD_ID: "thread-1" }, threads: () => pr.t3.threads(),
    github: { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined },
    intent: { readText: () => undefined, checkoutRepo: () => "example/product", aliases: () => ({}) },
  };
  const asks = async (...questions: string[]) => (await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: questions.map((question) => ({ question, header: "Merge", options: [{ label: "Merge" }, { label: "Keep it open" }], multiSelect: false })) } }, where))?.hookSpecificOutput.permissionDecisionReason;
  const refusal = async () => (await mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, where))?.hookSpecificOutput.permissionDecisionReason;
  return { asks, refusal, merges: async () => await refusal() === undefined };
}

const recordMerge = (pr: Checkout, ...extra: string[]) => pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", ref, ...extra);

test("a merge card that names the PR as a bare owner/repo#n, answered Merge and recorded without --condition, lets the merge through (2026-12-17)", async () => {
  const { pr, head } = await gated();
  const { asks, refusal, merges } = hooks(pr, head);
  const bare = `Merge ${ref} at ${head}?`;
  expect(await asks(bare)).toBeUndefined();
  pr.choose("Merge", bare);
  expect(await refusal()).toContain(`already answered a merge card that names ${ref} and ${head} in this thread, record that answer with`);
  const recorded = await recordMerge(pr);
  expect(recorded.output).toContain(`This is the user's merge word for ${ref} at ${head.slice(0, 12)}`);
  expect(await merges()).toBe(true);
});

test("a Merge an older engine recorded without the merge-card condition counts at its head, and only there", async () => {
  const { pr, head } = await gated();
  const legacy = (id: string, question: string, message: string): LedgerEvent => ({ type: "decide", decision: { id, at: "2026-10-25T12:00:00.000Z", class: "merge", mark: "👤", question, answer: `2026-10-25 "Merge"`, scope: { prs: [ref] }, where: { thread: "thread-1", message, machine: "box" } } });
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(legacy("d-37c68807", `Merge ${ref} at ${"c".repeat(40)}?`, "request-9:0"))}\n`);
  expect(await hooks(pr, head).merges()).toBe(false);
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(legacy("d-37c68808", `Merge ${ref} at ${head}?`, "request-10:0"))}\n`);
  expect(await hooks(pr, head).merges()).toBe(true);
});

test("a merge card with a Markdown link and a sentence of context counts, and one that names two PRs or another head is refused before the user sees it", async () => {
  const { pr, head } = await gated();
  const { asks, merges } = hooks(pr, head);
  const card = `Merge ${link} at ${head}? CI is green and the review is done.`;
  expect(await asks(card)).toBeUndefined();
  expect(await asks(`Merge ${ref} and example/product#43 at ${head}?`)).toContain("names more than one PR");
  expect(await asks(`Merge ${ref} at ${"c".repeat(40)}?`)).toContain(`names ${ref} and its head ${head}`);
  pr.choose("Merge (Recommended)", card);
  await recordMerge(pr, "--condition", `${head}: merge card`);
  expect(await merges()).toBe(true);
});

test("the user's typed merge it, right after the agent asked the merge card in prose, counts as the merge word; a typed refusal does not", async () => {
  const { pr, head } = await gated();
  pr.say("don't merge it yet", `Both checks are green. Merge ${link} at ${head}?`);
  await expect(recordMerge(pr, "--words", `2026-10-25 "don't merge it yet"`)).rejects.toThrow("not \"Merge\" or \"Keep it open\"");
  pr.say("Merge it.", `Both checks are green. Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge it."`);
  expect(await hooks(pr, head).merges()).toBe(true);
});

test("a typed merge it after a message that names no head is refused", async () => {
  const { pr, head } = await gated();
  pr.say("merge it", `Both checks are green. Merge ${link}?`);
  await expect(recordMerge(pr, "--words", `2026-10-25 "merge it"`)).rejects.toThrow("not the merge card");
  expect(await hooks(pr, head).merges()).toBe(false);
});

test("the user's typed run one more round counts as the round override when the agent's message before it named the PR", async () => {
  const pr = await checkout();
  const reviewedAt = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.txt:1 | major | Correctness | the greeting names no member | name the member | anchor: greet\nCOVERED: feature.txt\n");
  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answerFixed(pr, "1", 3);
  reviewer.answer("FINDINGS:\n(none)\nCOVERED: feature.txt\n");
  await pr.commit("feature.txt", "greet the member\n");
  const fixes = ["review", "--lens", "correctness", "--scope", "fixes", "--base", reviewedAt];
  pr.say("run one more round");
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "run one more round"`)).rejects.toThrow("does not name example/product#42");
  pr.say("don't run one more round", `Run one more review round? ${link}: the budget is spent.`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "don't run one more round"`)).rejects.toThrow("not \"Run one more round\"");
  pr.say("Run one more round.", `The budget is spent. Run one more review round? ${link}: the fixes need a read.`);
  await pr.hedge(...fixes, "--override", `2026-10-25 "Run one more round."`);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("the level card counts with a Markdown link and context after it, and so does a typed level after the agent asked it", async () => {
  const pr = await checkout();
  inMode(pr, "supervised");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  pr.choose("medium", `What review level should ${link} get? It touches the merge gate.`);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).output).toContain("Review level: medium (set by 👤");
  pr.say("High please", `It touches the merge gate. Which review level does ${link} get?`);
  expect((await pr.hedge("level", "set", "high", "--message", "message-2")).output).toContain("Review level: high (set by 👤");
});

test("a typed accept the gap after the agent asked the gap card in prose accepts it; a typed refusal leaves it open", async () => {
  const { pr } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.say("no, keep the gap open", `Accept the prod-shape gap? ${link}: No production read access`);
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--words", `2026-10-25 "no, keep the gap open"`)).rejects.toThrow("does not accept the gap");
  pr.say("Accept the gap", `Accept the prod-shape gap? ${link}: No production read access`);
  await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--words", `2026-10-25 "Accept the gap"`);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("when the user's gaps are all that hold the gate, it prints one card whose Merge accepts the gaps and gives the merge word", async () => {
  const { pr, head } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const held = await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }));
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap: No production read access.`;
  expect(held.output).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const { asks, merges, refusal } = hooks(pr, head);
  expect(await asks(card)).toBeUndefined();
  pr.choose("Merge", card);
  const recorded = await recordMerge(pr);
  expect(recorded.output).toContain("accepts the prod-shape gap");
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await refusal()).toBeUndefined();
  expect(await merges()).toBe(true);
});

test("Keep it open on the card with the gaps accepts no gap", async () => {
  const { pr, head } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.choose("Keep it open", `Merge ${link} at ${head}? It accepts the prod-shape gap: No production read access.`);
  await recordMerge(pr);
  const gate = await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }));
  expect(gate.code).not.toBe(0);
});

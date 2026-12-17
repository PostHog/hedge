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
  expect(await refusal()).toContain(`already answered the merge card for ${ref} at ${head} in this thread, record that answer with`);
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

test("the merge card counts with the PR as a Markdown link or its URL, and a card with more in its question is refused before the user sees it", async () => {
  const { pr, head } = await gated();
  const { asks, merges } = hooks(pr, head);
  const url = `Merge https://github.com/example/product/pull/42 at ${head}`;
  expect(await asks(`Merge ${link} at ${head}?`)).toBeUndefined();
  expect(await asks(url)).toBeUndefined();
  expect(await asks(`Merge ${link} at ${head}? CI is green and the review is done.`)).toContain(`its question is not the merge question for ${ref} at its head ${head}`);
  expect(await asks(`Merge ${ref} at ${head}? But only if CI stays green.`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} at https://github.com/example/product/commit/${head}?`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} at ${"c".repeat(40)}?`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} and example/product#43 at ${head}?`)).toContain("names more than one PR");
  pr.choose("Merge (Recommended)", url);
  await recordMerge(pr, "--condition", `${head}: merge card`);
  expect(await merges()).toBe(true);
});

test("a typed Merge or yes counts only right after a message whose last line is the merge question", async () => {
  const { pr, head } = await gated();
  const words = (text: string) => ["--words", `2026-10-25 "${text}"`];
  pr.say("ok", `Both checks are green.\nMerge ${link} at ${head}?`);
  await expect(recordMerge(pr, ...words("ok"))).rejects.toThrow("The user chose \"ok\", not \"Merge\" or \"Keep it open\"");
  pr.say("yes", `Merge ${link} at ${head}? Both checks are green.`);
  await expect(recordMerge(pr, ...words("yes"))).rejects.toThrow("is a message the user typed");
  pr.say("yes", `Merge ${link}?`);
  await expect(recordMerge(pr, ...words("yes"))).rejects.toThrow("is a message the user typed");
  expect(await hooks(pr, head).merges()).toBe(false);
  pr.say("Merge", `Both checks are green.\n\nMerge ${link} at ${head}?`);
  await recordMerge(pr, ...words("Merge"));
  expect(await hooks(pr, head).merges()).toBe(true);
});

test("a typed run one more round counts only after the round question; a yes to another question is refused", async () => {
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
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "run one more round"`)).rejects.toThrow("answers another question");
  pr.say("yes", `Should we stop the review round on ${ref}?`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "yes"`)).rejects.toThrow("answers another question");
  pr.say("yes", `Run one more review round? ${link}: review example/product#43 instead.`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "yes"`)).rejects.toThrow("answers another question");
  pr.say("don't run one more round", `Run one more review round? ${link}: the budget is spent.`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "don't run one more round"`)).rejects.toThrow("not \"Run one more round\"");
  pr.say("Run one more round.", `The budget is spent.\nRun one more review round? ${link}: the fixes need a read.`);
  await pr.hedge(...fixes, "--override", `2026-10-25 "Run one more round."`);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("the level card counts with a Markdown link, not with context in its question, and a typed level counts after the level question", async () => {
  const pr = await checkout();
  inMode(pr, "supervised");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  pr.choose("medium", `What review level should ${link} get? It touches the merge gate.`);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
  pr.choose("medium", `What review level should ${link} get?`);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-2:0")).output).toContain("Review level: medium (set by 👤");
  pr.say("high", `It touches the merge gate.\nWhich review level does ${link} get?`, "message-2");
  expect((await pr.hedge("level", "set", "high", "--message", "message-2")).output).toContain("Review level: high (set by 👤");
});

test("a typed yes right after the gap question accepts the gap; a typed refusal leaves it open", async () => {
  const { pr } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const gap = (words: string) => pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--words", `2026-10-25 "${words}"`);
  pr.say("no, keep the gap open", `Accept the prod-shape gap? ${link}: No production read access`);
  await expect(gap("no, keep the gap open")).rejects.toThrow("does not accept the gap");
  pr.say("yes", `Accept the prod-shape gap? ${link}: No production read access`);
  await gap("yes");
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("when the user's gaps are all that hold the gate, it prints one card whose Merge accepts the gaps at that head and gives the merge word", async () => {
  const { pr, head } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const held = await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }));
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  expect(held.output).toContain("gaps the card accepts: prod-shape: No production read access");
  expect(held.output).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const { asks, merges, refusal } = hooks(pr, head);
  expect(await asks(card)).toBeUndefined();
  pr.choose("Merge", card);
  const recorded = await recordMerge(pr);
  expect(recorded.output).toContain("also accepts the prod-shape gap");
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await refusal()).toBeUndefined();
  expect(await merges()).toBe(true);
});

test("the card with the gaps accepts no gap on Keep it open, none recorded after the answer, and none at another head", async () => {
  const { pr, head } = await reviewed("prod-shape");
  const gate = async () => (await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code;
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  pr.choose("Merge", card);
  await recordMerge(pr);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(await gate()).not.toBe(0);
  const other = "c".repeat(40);
  pr.choose("Merge", `Merge ${link} at ${other}? It accepts the prod-shape gap.`);
  await recordMerge(pr, "--condition", `${other}: merge card`).catch(() => undefined);
  expect(await gate()).not.toBe(0);
  pr.choose("Keep it open", card);
  await recordMerge(pr);
  expect(await gate()).not.toBe(0);
  pr.choose("Merge", card);
  await recordMerge(pr);
  expect(await gate()).toBe(0);
});

test("two combined cards at one head each keep the gaps they accepted", async () => {
  const { pr, head } = await reviewed("live-run,prod-shape");
  const gate = async () => (await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code;
  await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the live-run gap.`);
  await recordMerge(pr);
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the prod-shape gap.`);
  await recordMerge(pr);
  expect(await gate()).toBe(0);
});

test("a typed Merge counts when the agent's gap the PR once had no longer holds it at the gated head", async () => {
  const { pr, head } = await gated();
  const gap: LedgerEvent = { type: "decide", decision: { id: "d-0a1b2c3d", at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  expect((await pr.hedge("gate")).code).toBe(0);
  pr.say("Merge", `Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge"`);
});

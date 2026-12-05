import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeCardGate, mergeGate } from "../../guards/hooks/merge-gate.ts";
import { mergeCardQuestion } from "./decision-ledger.ts";
import type { ShellThread, TurnItem } from "../../base/lib/t3/index.ts";
import { finalAnswerOf, t3OverrideTrail, trailProblem } from "./gate-override.ts";
import { startT3Stub } from "../../base/lib/t3/testing.ts";
import { checkout, cleanFixtures, inMode, inRepoMode, ledgerDecisions, type Checkout } from "./proof-testing.ts";
import type { Mode } from "./mode.ts";

afterEach(cleanFixtures);

type Sample = { thread: ShellThread; items: TurnItem[]; claudeItems: TurnItem[] };
const sample = (): Sample => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/t3-check-thread.json"), "utf8"));
const itemsNaming = (head: string) => sample().items.map((entry) => ({ item: { ...entry.item, ...entry.item.text ? { text: entry.item.text.replaceAll("HEAD_SHA", head) } : {} } }));
const lane: ShellThread = { id: "thread-1", title: "lane", projectId: "product", status: "running" };
const checkThread = (changes: Partial<ShellThread> = {}): ShellThread => ({ ...sample().thread, id: "check-1", lineage: { parentThreadId: "thread-1", relationshipToParent: "subagent", rootThreadId: "thread-1" }, ...changes });
const why = (head: string) => `${head}: the read ceiling is spent, and a cross-family read checked the fix at this head`;

async function laneIn(mode: Mode) {
  const pr = await checkout();
  inMode(pr, mode);
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? finalAnswerOf(itemsNaming(head)) : undefined;
  if (mode !== "supervised") expect((await pr.hedge("gate")).code).toBe(1);
  return { pr, head };
}

const override = (pr: Checkout, head: string, ...more: string[]) => pr.decide("record", "--mark", "🤖", "--class", "merge", "--kind", "gate-override", "--pr", "example/product#42",
  "--condition", why(head), "--question", `Override the merge gate of example/product#42 at ${head}?`, "--answer", "Override it", "--rejected", "Park the PR",
  "--reason", "the read ceiling is spent and check-1 read the fix", ...more);

test("the final answer of a T3 check thread is its last answer, not commentary, with the provider that wrote it", () => {
  const head = "a".repeat(40);
  const approval = `No blocker or major at ${head}.\n\nApprove example/product#42 at ${head}`;
  expect(finalAnswerOf(itemsNaming(head))).toEqual({ text: approval, driver: "codex" });
  expect(finalAnswerOf(itemsNaming(head).filter(({ item }) => item.phase !== "final_answer"))).toBeUndefined();
  expect(finalAnswerOf(itemsNaming(head).map(({ item }) => ({ item: { ...item, streaming: true } })))).toBeUndefined();
  expect(finalAnswerOf(sample().claudeItems.map(({ item }) => ({ item: { ...item, text: item.text!.replaceAll("HEAD_SHA", head) } })))).toEqual({ text: approval, driver: "claudeAgent" });
});

test("the trail check reads the check thread through T3's HTTP API as the merge hook does", async () => {
  const head = "a".repeat(40);
  const check = checkThread({ id: "mcp:check-1", lineage: { parentThreadId: "mcp:thread-1", relationshipToParent: "subagent", rootThreadId: "mcp:thread-1" } });
  const stub = await startT3Stub({ shell: { projects: [], threads: [{ ...lane, id: "mcp:thread-1" }, check] }, archived: { projects: [], threads: [] }, turnItems: { "mcp:check-1": itemsNaming(head) } });
  try {
    const trail = { ...t3OverrideTrail(stub.home, () => ({ state: "green" as const, detail: "test passed" })), author: async () => "claude" as const };
    const identity = { repository: "example/product", pr: 42, commit: head };
    expect(await trailProblem(identity, "mcp:thread-1", "mcp:check-1", trail)).toBeUndefined();
    expect(await trailProblem({ ...identity, commit: "b".repeat(40) }, "mcp:thread-1", "mcp:check-1", trail)).toContain('has no line "Approve example/product#42 at');
    expect(await trailProblem(identity, "mcp:thread-1", "mcp:check-1", { ...trail, author: async () => "gpt" as const })).toContain("the gpt family that wrote the PR");
  } finally { await stub.stop(); }
});

test("in mode full an agent records a 🤖 gate override at the head, with the check thread that read it", async () => {
  const { pr, head } = await laneIn("full");
  const recorded = await override(pr, head, "--link", "check-1");
  expect(recorded.code).toBe(0);
  expect(recorded.output).toContain("merge gate-override at");
  expect(recorded.output).toContain("checked in thread check-1");
  expect(ledgerDecisions(pr).at(-1)).toMatchObject({ class: "merge", mark: "🤖", scope: { prs: ["example/product#42"], kinds: ["gate-override"], condition: why(head) }, where: { thread: "thread-1", link: "check-1" } });
  const report = await pr.decide("report", "--pr", "example/product#42");
  expect(report.output).toContain("merge gate-override at");
});

test.each(["auto", "supervised"] as const)("mode %s refuses a 🤖 gate override and names the user's 👤 route", async (mode) => {
  const { pr, head } = await laneIn(mode);
  const refusal = await override(pr, head, "--link", "check-1").then(() => "recorded", (error: Error) => error.message);
  expect(refusal).toContain("mode full");
  expect(refusal).toContain("--mark 👤 --class merge --kind gate-override");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("a 🤖 gate override needs a check thread of the other family that this thread started and whose final answer names the head", async () => {
  const { pr, head } = await laneIn("full");
  const refused = (...more: string[]) => override(pr, head, ...more).then(() => "recorded", (error: Error) => error.message);
  expect(await refused()).toContain("--link");
  expect(await refused("--link", "check-9")).toContain("T3 does not list the check thread check-9");
  expect(await refused("--link", "thread-1")).toContain("is this thread");
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}`, driver: "claudeAgent" });
  expect(await refused("--link", "check-1")).toContain("the claude family that wrote the PR");
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}` });
  expect(await refused("--link", "check-1")).toContain("neither Claude nor Codex");
  pr.t3.finalAnswer = async () => finalAnswerOf(itemsNaming(head));
  pr.t3.threads = async () => [lane, { id: "other", title: "other", projectId: "product", status: "idle" }, checkThread({ lineage: { parentThreadId: "other" } })];
  expect(await refused("--link", "check-1")).toContain("thread thread-1 did not start the check thread check-1");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.threads = async () => [lane, { ...checkThread(), id: "grandchild", lineage: { parentThreadId: "check-1" } }, checkThread()];
  expect(await refused("--link", "grandchild")).toContain("thread thread-1 did not start the check thread grandchild itself");
  pr.t3.threads = async () => [lane, checkThread({ activeRunId: "run-1" })];
  expect(await refused("--link", "check-1")).toContain("is still running");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => finalAnswerOf(itemsNaming("b".repeat(40)));
  expect(await refused("--link", "check-1")).toContain(`has no line "Approve example/product#42 at ${head}"`);
  pr.t3.finalAnswer = async () => ({ text: `No blocker or major at ${head}.\n\nApprove example/product#41 at ${head}`, driver: "codex" });
  expect(await refused("--link", "check-1")).toContain(`has no line "Approve example/product#42 at ${head}"`);
  pr.t3.finalAnswer = async () => ({ text: `A blocker in merge-gate.ts.\n\nReject example/product#42 at ${head}\nApprove example/product#42 at ${head}`, driver: "codex" });
  expect(await refused("--link", "check-1")).toContain(`rejected example/product#42 at ${head}`);
  pr.t3.finalAnswer = async () => finalAnswerOf(itemsNaming(head));
  pr.ci([{ name: "test", bucket: "fail" }]);
  expect(await refused("--link", "check-1")).toContain("CI is not green at the head");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("the merge gate lets a 🤖 gate override through only at its head, from the thread that recorded it, while that thread runs in mode full", async () => {
  const { pr, head } = await laneIn("full");
  const github = { head, pull: async () => ({ head: github.head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const merge = (thread = "thread-1", command = `gh pr merge 42 --repo example/product --merge --match-head-commit ${github.head}`) =>
    mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: thread }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer })
      .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
  expect(await merge()).toContain("has not passed at the head of example/product#42");

  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  expect(await merge()).toBeUndefined();
  expect(await merge("thread-1", "gh pr comment 42 --repo example/product --body '/trunk merge'")).toBeUndefined();

  const sibling: ShellThread = { id: "thread-2", title: "sibling", projectId: "product", status: "running" };
  pr.t3.threads = async () => [lane, sibling, checkThread()];
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "mode", mode: "full", for: "thread-2", words: '2026-01-01 "mode full"', thread: "thread-2", message: "m-sibling", machine: "box", at: "2026-01-02T00:00:00.000Z" })}\n`);
  expect(await merge("thread-2")).toContain("the 🤖 gate override");

  github.head = "b".repeat(40);
  expect(await merge()).toContain("has not passed at the head of example/product#42");
  github.head = head;

  const answer = pr.t3.finalAnswer;
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}`, driver: "claudeAgent" });
  expect(await merge()).toContain("the claude family that wrote the PR");
  pr.t3.finalAnswer = answer;
  expect(await merge()).toBeUndefined();

  pr.ci([{ name: "test", bucket: "fail" }]);
  expect(await merge()).toContain("CI is not green at the head");
  pr.ci([{ name: "test", bucket: "pass" }]);
  expect(await merge()).toBeUndefined();

  inMode(pr, "auto");
  expect(await merge("thread-1", "gh pr comment 42 --repo example/product --body '/trunk merge'")).toContain("counts only while the user's grant for thread thread-1, its own or one it inherits, is mode full, and it runs in mode auto");
});

test("on a dream PR a 🤖 gate override counts only in a thread the person granted mode full itself, not by inheritance", async () => {
  const pr = await checkout();
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "mode", mode: "full", for: "conductor", words: '2026-01-01 "mode full"', thread: "conductor", message: "m-conductor", machine: "box", at: "2026-01-02T00:00:00.000Z" })}\n`);
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const conductor: ShellThread = { id: "conductor", title: "conductor", projectId: "product", status: "running" };
  pr.t3.threads = async () => [conductor, { ...lane, lineage: { parentThreadId: "conductor" } }, checkThread()];
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? finalAnswerOf(itemsNaming(head)) : undefined;
  expect((await pr.hedge("gate")).code).toBe(1);
  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  const dream = { labels: [] as string[] };
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true, labels: dream.labels }), pullFor: async () => undefined };
  const enqueue = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer })
    .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
  expect(await enqueue()).toBeUndefined();
  dream.labels = ["dream"];
  expect(await enqueue()).toContain("does not count on a dream PR");
});

test("a forged 🤖 gate override that names no check thread does not lift the gate", async () => {
  const { pr, head } = await laneIn("full");
  const forged = { id: "d-forged", at: "2026-10-25T12:00:00.000Z", class: "merge", mark: "🤖", question: "Override?", answer: "Override it", rejected: "Park", reason: "none", scope: { prs: ["example/product#42"], kinds: ["gate-override"], condition: why(head) }, where: { thread: "thread-1", machine: "box" } };
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "decide", decision: forged })}\n`);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const denial = await mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer });
  expect(denial?.hookSpecificOutput.permissionDecisionReason).toContain("names no check thread");
});

test("a 🤖 gate override needs the thread's own or inherited mode full grant, not a repository grant", async () => {
  const pr = await checkout();
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  inRepoMode(pr.home, "full");
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => finalAnswerOf(itemsNaming(head));
  const refusal = await override(pr, head, "--link", "check-1").then(() => "recorded", (error: Error) => error.message);
  expect(refusal).toContain("runs in mode full from a repository grant");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("the person's Keep it open holds a 🤖 gate override, on a Trunk enqueue too", async () => {
  const { pr, head } = await laneIn("full");
  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  const kept = { id: "d-kept", at: "2026-10-25T12:30:00.000Z", class: "merge", mark: "👤", question: `Merge [example/product#42](https://github.com/example/product/pull/42) at ${head}?`, answer: '2026-10-25 "Keep it open"', scope: { prs: ["example/product#42"], condition: `${head}: merge card` }, where: { thread: "thread-1", message: "m-kept", machine: "box" } };
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "decide", decision: kept })}\n`);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const denial = await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer });
  expect(denial?.hookSpecificOutput.permissionDecisionReason).toContain('the person chose "Keep it open" (d-kept)');
  const card = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: mergeCardQuestion({ repository: "example/product", pr: 42 }, head), header: "Merge", options: [{ label: "Merge", description: "Merge it" }, { label: "Keep it open", description: "Hold it" }], multiSelect: false }] } };
  expect(await mergeCardGate(card, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer })).toBeUndefined();
});

test("a 🤖 gate override counts only after the gate ran and failed at its head, and never over a proof the person keeps owed", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => finalAnswerOf(itemsNaming(head));
  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const enqueue = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads, finalAnswer: pr.t3.finalAnswer })
    .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
  expect(await enqueue()).toContain("counts only after `hedge proof gate` ran and failed at the head");
  expect((await pr.hedge("gate")).code).toBe(1);
  expect(await enqueue()).toBeUndefined();
  const owed = { id: "d-owed", at: "2026-10-25T12:30:00.000Z", class: "proof-gap", mark: "👤", question: "Accept the live-run gap? example/product#42: no sandbox", answer: '2026-10-25 "Keep it owed"', scope: { prs: ["example/product#42"], kinds: ["live-run"] }, effect: "keep-owed", where: { thread: "thread-1", message: "m-owed", machine: "box" } };
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "decide", decision: owed })}\n`);
  expect(await enqueue()).toContain("the person keeps live-run owed (d-owed)");
});

import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeCardGate, mergeGate } from "../../guards/hooks/merge-gate.ts";
import { gateReasons, mergeCardQuestion } from "./decision-ledger.ts";
import type { ShellThread, TurnItem } from "../../base/lib/t3/index.ts";
import { finalAnswerOf, t3FinalAnswer } from "./gate-override.ts";
import { startT3Stub } from "../../base/lib/t3/testing.ts";
import { acceptGap, answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, inRepoMode, ledgerDecisions, markPanel, productionMajor, reviewHead, verdict, type Checkout } from "./proof-testing.ts";
import { t3Threads, type Mode } from "./mode.ts";

afterEach(cleanFixtures);

type Sample = { thread: ShellThread; items: TurnItem[]; claudeItems: TurnItem[] };
const sample = (): Sample => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/t3-check-thread.json"), "utf8"));
const checkRun = "run:check-1:1";
const inThread = (items: TurnItem[], head: string, thread = "check-1", run = 1): TurnItem[] => items.map((entry) =>
  ({ ...entry, ..."sourceThreadId" in entry ? { sourceThreadId: thread } : {}, item: { ...entry.item, threadId: thread, runId: `run:${thread}:${run}`, ...entry.item.text ? { text: entry.item.text.replaceAll("HEAD_SHA", head) } : {} } }));
const itemsNaming = (head: string, thread = "check-1") => inThread(sample().items, head, thread);
const answerAt = (head: string) => finalAnswerOf(itemsNaming(head), "check-1");
const lane: ShellThread = { id: "thread-1", title: "lane", projectId: "product", status: "running" };
const checkThread = (changes: Partial<ShellThread> = {}): ShellThread => ({ ...sample().thread, id: "check-1", latestRunId: checkRun, lineage: { parentThreadId: "thread-1", relationshipToParent: "subagent", rootThreadId: "thread-1" }, ...changes });
const why = (head: string) => `${head}: the read ceiling is spent, and a cross-family read checked the fix at this head`;
const ledgerPath = (pr: Checkout) => join(pr.home, ".local/state/hedge/decisions.jsonl");
const appendRow = (pr: Checkout, row: object) => appendFileSync(ledgerPath(pr), `${JSON.stringify(row)}\n`);
const gateRow = (head: string, at: string, more: object = {}) => ({ type: "gate", repository: "example/product", pr: 42, commit: head, passed: false, machine: "box", at, ...more });
const gateRows = (pr: Checkout) => readFileSync(ledgerPath(pr), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "gate");
const dropLastRow = (pr: Checkout) => writeFileSync(ledgerPath(pr), `${readFileSync(ledgerPath(pr), "utf8").trim().split("\n").slice(0, -1).join("\n")}\n`);
const unreviewedAtCeiling = (pr: Checkout, head: string, at = "2026-10-25T12:30:00.000Z") => appendRow(pr, gateRow(head, at, { landed: false, reasons: ["review: HEAD not reviewed"], overridable: true }));

async function laneIn(mode: Mode) {
  const pr = await checkout();
  inMode(pr, mode);
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? answerAt(head) : undefined;
  unreviewedAtCeiling(pr, head);
  return { pr, head };
}

const override = (pr: Checkout, head: string, ...more: string[]) => pr.decide("record", "--mark", "🤖", "--class", "merge", "--kind", "gate-override", "--pr", "example/product#42",
  "--condition", why(head), "--question", `Override the merge gate of example/product#42 at ${head}?`, "--answer", "Override it", "--rejected", "Park the PR",
  "--reason", "the read ceiling is spent and check-1 read the fix", ...more);

test("the decision command reads the latest answer of the check thread itself through T3's HTTP API, and the merge hook then counts the override", async () => {
  const { pr, head } = await laneIn("full");
  const fixture = { shell: { projects: [], threads: [lane, checkThread()] }, archived: { projects: [], threads: [] }, turnItems: { "check-1": itemsNaming(head) } };
  const stub = await startT3Stub(fixture);
  try {
    pr.t3.threads = t3Threads(stub.home);
    pr.t3.finalAnswer = t3FinalAnswer(stub.home);
    const served = (items: TurnItem[]) => { fixture.turnItems["check-1"] = items; };
    const refused = () => override(pr, head, "--link", "check-1").then(() => "recorded", (error: Error) => error.message);
    const followUp = inThread(sample().items.filter(({ item }) => item.phase === "commentary"), head, "check-1", 2);

    served(itemsNaming(head).filter(({ item }) => item.phase !== "final_answer"));
    expect(await refused()).toContain("the check thread check-1 has no final answer");
    served(itemsNaming(head).map(({ item }) => ({ item: { ...item, streaming: true } })));
    expect(await refused()).toContain("the check thread check-1 has no final answer");
    served([...itemsNaming(head), ...followUp]);
    expect(await refused()).toContain("the check thread check-1 has no final answer");
    served(itemsNaming(head, "other-thread"));
    expect(await refused()).toContain("the check thread check-1 has no final answer");
    const answering = (text: string) => itemsNaming(head).map((entry) => ({ ...entry, item: { ...entry.item, ...entry.item.phase === "final_answer" ? { text } : {} } }));
    served(answering(`No blocker or major.\n\nApprove example/product#42 at ${head}`));
    expect(await refused()).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
    served(answering(`\`\`\`\nApprove example/product#42 at ${head}\n\`\`\``));
    expect(await refused()).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
    served(answering(`    Approve example/product#42 at ${head}`));
    expect(await refused()).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
    served(itemsNaming(head).map((entry) => ({ ...entry, item: { ...entry.item, ...entry.item.phase === "final_answer" ? { phase: "partial_answer" } : {} } })));
    expect(await refused()).toContain("the check thread check-1 has no final answer");
    served([...itemsNaming(head), ...inThread(sample().items, head, "check-1", 2)]);
    expect(await refused()).toContain("the final answer of the check thread check-1 is not from its latest completed run in T3");
    served(inThread(sample().claudeItems, head));
    expect(await refused()).toContain("the claude family that wrote the PR");
    served(answering(`Approve Example/Product#42 at ${head}`));
    expect(await refused()).toBe("recorded");

    const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
    const merge = () => mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads })
      .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
    expect(await merge()).toBeUndefined();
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
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}`, driver: "claudeAgent", run: checkRun });
  expect(await refused("--link", "check-1")).toContain("the claude family that wrote the PR");
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}`, run: checkRun });
  expect(await refused("--link", "check-1")).toContain("neither Claude nor Codex");
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#42 at ${head}`, driver: "constructor", run: checkRun });
  expect(await refused("--link", "check-1")).toContain("comes from constructor, which is neither Claude nor Codex");
  pr.t3.finalAnswer = async () => answerAt(head);
  pr.t3.threads = async () => [lane, { id: "other", title: "other", projectId: "product", status: "idle" }, checkThread({ lineage: { parentThreadId: "other" } })];
  expect(await refused("--link", "check-1")).toContain("thread thread-1 did not start the check thread check-1");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.threads = async () => [lane, { ...checkThread(), id: "grandchild", lineage: { parentThreadId: "check-1" } }, checkThread()];
  expect(await refused("--link", "grandchild")).toContain("thread thread-1 did not start the check thread grandchild itself");
  pr.t3.threads = async () => [lane, checkThread({ activeRunId: "run-1" })];
  expect(await refused("--link", "check-1")).toContain("is still running");
  pr.t3.threads = async () => [lane, checkThread({ status: "failed" })];
  expect(await refused("--link", "check-1")).toContain("the latest run of the check thread check-1 ended failed, not completed");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => answerAt("b".repeat(40));
  expect(await refused("--link", "check-1")).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
  pr.t3.finalAnswer = async () => ({ text: `Approve example/product#41 at ${head}`, driver: "codex", run: checkRun });
  expect(await refused("--link", "check-1")).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
  pr.t3.finalAnswer = async () => ({ text: `A blocker in merge-gate.ts.`, driver: "codex", run: checkRun });
  expect(await refused("--link", "check-1")).toContain(`is not exactly the line "Approve example/product#42 at ${head}"`);
  pr.t3.finalAnswer = async () => answerAt(head);
  pr.ci([{ name: "test", bucket: "fail" }]);
  expect(await refused("--link", "check-1")).toContain("CI is not green at the head");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("the merge gate lets a 🤖 gate override through only at its head, from the thread that recorded it, while that thread runs in mode full", async () => {
  const { pr, head } = await laneIn("full");
  const github = { head, pull: async () => ({ head: github.head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const merge = (thread = "thread-1", command = `gh pr merge 42 --repo example/product --merge --match-head-commit ${github.head}`) =>
    mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: thread }, github, threads: pr.t3.threads })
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

  pr.ci([{ name: "test", bucket: "fail" }]);
  expect(await merge()).toContain("CI is not green at the head");
  pr.ci([{ name: "test", bucket: "pass" }]);
  expect(await merge()).toBeUndefined();

  pr.githubHead(undefined, "d".repeat(40));
  expect(await merge("thread-1", "gh pr comment 42 --repo example/product --body '/trunk merge'")).toContain(`the PR's head moved to ${"d".repeat(40)} while its CI was read`);
  pr.githubHead(undefined);
  expect(await merge()).toBeUndefined();
  expect(await merge("thread-1", `gh pr merge 42 --repo Example/Product --merge --match-head-commit ${head}`)).toBeUndefined();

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
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? answerAt(head) : undefined;
  unreviewedAtCeiling(pr, head);
  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  const dream = { labels: [] as string[] };
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true, labels: dream.labels }), pullFor: async () => undefined };
  const enqueue = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads })
    .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
  expect(await enqueue()).toBeUndefined();
  dream.labels = ["dream"];
  expect(await enqueue()).toContain("does not count on a dream PR");
});

test.each([undefined, "   ", 7])("a forged 🤖 gate override whose check thread is %p does not lift the gate", async (link) => {
  const { pr, head } = await laneIn("full");
  const forged = { id: "d-forged", at: "2026-10-25T12:00:00.000Z", class: "merge", mark: "🤖", question: "Override?", answer: "Override it", rejected: "Park", reason: "none", scope: { prs: ["example/product#42"], kinds: ["gate-override"], condition: why(head) }, where: { thread: "thread-1", machine: "box", ...link === undefined ? {} : { link } } };
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "decide", decision: forged })}\n`);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const denial = await mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads });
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
  pr.t3.finalAnswer = async () => answerAt(head);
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
  const denial = await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads });
  expect(denial?.hookSpecificOutput.permissionDecisionReason).toContain('the person chose "Keep it open" (d-kept)');
  const card = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: mergeCardQuestion({ repository: "example/product", pr: 42 }, head), header: "Merge", options: [{ label: "Merge", description: "Merge it" }, { label: "Keep it open", description: "Hold it" }], multiSelect: false }] } };
  expect(await mergeCardGate(card, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads })).toBeUndefined();
});

const forgedOverride = (pr: Checkout, head: string) => appendRow(pr, { type: "decide", decision: { id: "d-forged", at: "2026-10-25T12:00:00.000Z", class: "merge", mark: "🤖", question: "Override?", answer: "Override it", rejected: "Park", reason: "none", scope: { prs: ["example/product#42"], kinds: ["gate-override"], condition: why(head) }, where: { thread: "thread-1", machine: "box", link: "check-1" } } });

async function forgedLane() {
  const pr = await checkout();
  inMode(pr, "full");
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  forgedOverride(pr, head);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const enqueue = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads })
    .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
  return { pr, head, enqueue };
}

test("a 🤖 gate override counts only after the gate itself ran and failed at its head, and never over a proof the person keeps owed", async () => {
  const { pr, head, enqueue } = await forgedLane();
  expect(await enqueue()).toContain(`no \`hedge proof gate\` ran and failed at the head ${head}`);
  appendRow(pr, gateRow(head, "2026-10-25T12:00:00.000Z", { landed: true, overridable: true }));
  expect(await enqueue()).toContain(`no \`hedge proof gate\` ran and failed at the head ${head}`);
  unreviewedAtCeiling(pr, head);
  expect(await enqueue()).toBeUndefined();
  const owed = { id: "d-owed", at: "2026-10-25T12:30:00.000Z", class: "proof-gap", mark: "👤", question: "Accept the live-run gap? example/product#42: no sandbox", answer: '2026-10-25 "Keep it owed"', scope: { prs: ["example/product#42"], kinds: ["live-run"] }, effect: "keep-owed", where: { thread: "thread-1", message: "m-owed", machine: "box" } };
  appendRow(pr, { type: "decide", decision: owed });
  expect(await enqueue()).toContain("the person keeps live-run owed (d-owed)");
  const accepted = { ...owed, id: "d-accepted", at: "2026-10-25T13:00:00.000Z", answer: '2026-10-25 "Accept"', effect: "accept", where: { ...owed.where, message: "m-accepted" } };
  appendRow(pr, { type: "decide", decision: accepted });
  expect(await enqueue()).toContain("the person keeps live-run owed (d-owed)");
});

test("a 🤖 gate override counts only while the newest gate row at its head that did not land is a failure marked overridable", async () => {
  const { pr, head, enqueue } = await forgedLane();
  appendRow(pr, gateRow(head, "2026-10-25T12:10:00.000Z"));
  expect(await enqueue()).toContain(`the newest \`hedge proof gate\` run at the head ${head} failed on reasons it does not name`);
  unreviewedAtCeiling(pr, head, "2026-10-25T12:20:00.000Z");
  expect(await enqueue()).toBeUndefined();
  appendRow(pr, gateRow(head, "2026-10-25T12:25:00.000Z", { landed: true }));
  expect(await enqueue()).toBeUndefined();
  appendRow(pr, gateRow(head, "2026-10-25T12:30:00.000Z"));
  expect(await enqueue()).toContain(`the newest \`hedge proof gate\` run at the head ${head} failed on reasons it does not name`);
  unreviewedAtCeiling(pr, head, "2026-10-25T12:40:00.000Z");
  expect(await enqueue()).toBeUndefined();
  appendRow(pr, gateRow(head, "2026-10-25T12:50:00.000Z", { landed: false, reasons: ["ci: red, 1 failing check"] }));
  expect(await enqueue()).toContain("failed on ci: red, 1 failing check");
  unreviewedAtCeiling(pr, head, "2026-10-25T13:00:00.000Z");
  appendRow(pr, gateRow(head, "2026-10-25T13:00:00.000Z", { landed: false, reasons: ["review: HEAD not reviewed"] }));
  expect(await enqueue()).toContain("failed on review: HEAD not reviewed");
  appendRow(pr, gateRow(head, "2026-10-25T13:30:00.000Z", { landed: false, reasons: ["proof: live-run missing"] }));
  unreviewedAtCeiling(pr, head, "2026-10-25T13:30:00.000Z");
  expect(await enqueue()).toContain("failed on proof: live-run missing");
  unreviewedAtCeiling(pr, head, "2026-10-25T14:00:00.000Z");
  expect(await enqueue()).toBeUndefined();
  appendRow(pr, gateRow(head, "2026-10-25T15:00:00.000Z", { landed: false, reasons: ["known issues: an open blocker holds the merge"] }));
  unreviewedAtCeiling(pr, head, "2026-10-25T14:30:00.000Z");
  expect(await enqueue()).toContain("known issues: an open blocker holds the merge");
});

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";

async function answerRound(pr: Checkout, round: string) {
  const numbers = [...(await pr.hedge("show", "--round", round)).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  if (!numbers.length) return;
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function panelRead(findings: string, ...kinds: string[]) {
  const pr = await checkout();
  inMode(pr, "full");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  if (kinds.length) await pr.hedge("require", "--kinds", kinds.join(","));
  else await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", findings);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? answerAt(head) : undefined;
  return { pr, head, reviewer };
}

async function pastReads(reads: number) {
  const { pr, reviewer } = await panelRead(major("greet"));
  await answerRound(pr, "1");
  let base = await pr.git("rev-parse", "HEAD");
  for (let read = 1; read < reads; read++) {
    await pr.commit("feature.ts", `greet ${read}\n`);
    reviewer.answer(read % 2 ? major(`greet ${read}`) : clean);
    expect((await pr.hedge("review", "--scope", "final", "--base", base, ...read >= 3 ? ["--agent", `post-stage fix ${read}`] : [])).code).toBe(0);
    await answerRound(pr, `final-${read}`);
    base = await pr.git("rev-parse", "HEAD");
  }
  await pr.commit("feature.ts", "greet past the reads\n");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.finalAnswer = async (thread) => thread === "check-1" ? answerAt(head) : undefined;
  return { pr, head };
}

const refusedOverride = (pr: Checkout, head: string) => override(pr, head, "--link", "check-1").then(() => "recorded", (error: Error) => error.message);
const mergeAt = (pr: Checkout, head: string) => mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github: { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined }, threads: pr.t3.threads })
  .then((denial) => denial?.hookSpecificOutput.permissionDecisionReason);
const ceilingUnmet = "override: the read ceiling is not spent in finished reads after a full panel on HEAD's history";
const overrides = (pr: Checkout) => ledgerDecisions(pr).filter((decision) => decision.class === "merge");

async function refusedAfterGate(pr: Checkout, head: string, ...named: string[]) {
  await pr.hedge("gate");
  expect(gateRows(pr).at(-1).overridable).toBeUndefined();
  const refusal = await refusedOverride(pr, head);
  expect(refusal).toContain(`the newest \`hedge proof gate\` run at the head ${head} failed on`);
  for (const reason of named) expect(refusal).toContain(reason);
  expect(overrides(pr)).toEqual([]);
}

test("at the read ceiling, a gate that fails only because no read reviewed HEAD marks its row overridable, and a 🤖 override over it merges", async () => {
  const { pr, head } = await pastReads(5);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(gate.output).toContain("review: HEAD not reviewed");
  expect(gateRows(pr).at(-1)).toMatchObject({ commit: head, passed: false, landed: false, reasons: [expect.stringContaining("review: HEAD not reviewed")], overridable: true });
  expect(await refusedOverride(pr, head)).toBe("recorded");
  expect(await mergeAt(pr, head)).toBeUndefined();
  await pr.hedge("require", "--kinds", "live-run");
  await pr.hedge("gate", "--landed");
  expect(await mergeAt(pr, head)).toBeUndefined();
  await pr.hedge("gate");
  dropLastRow(pr);
  await pr.hedge("gate", "--landed");
  expect(await mergeAt(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
});

test("a gate run that cannot read the decision ledger withholds the mark", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("gate");
  expect(await refusedOverride(pr, head)).toBe("recorded");
  chmodSync(ledgerPath(pr), 0o000);
  try { await pr.hedge("gate"); } finally { chmodSync(ledgerPath(pr), 0o600); }
  expect(await mergeAt(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
});

test("a read that finishes on HEAD while the gate runs does not fill the read ceiling of that run", async () => {
  const { pr, head } = await pastReads(4);
  const staged = stagedRead(pr, head, major("greet past the reads"));
  const late = join(pr.pullRequest, "reviews/final-4");
  pr.whileGithubReadsPull(`echo 'cp -r "${staged}" "${late}"' > "$(dirname "$0")/while-reading"`);
  await refusedAfterGate(pr, head, ceilingUnmet);
});

test("a gate run that stops on an error withholds the mark on this machine, even when the ledger lost its row", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("gate");
  expect(gateRows(pr).at(-1).overridable).toBe(true);
  expect(await refusedOverride(pr, head)).toBe("recorded");
  const round = join(pr.pullRequest, "reviews/final-1/round.json");
  const kept = readFileSync(round, "utf8");
  writeFileSync(round, "{");
  expect((await pr.hedge("gate")).output).toContain("gate: fail");
  writeFileSync(round, kept);
  expect(gateRows(pr).at(-1).reasons).toEqual(["the gate stopped on an error, which its output on the machine that ran it names"]);
  dropLastRow(pr);
  expect(gateRows(pr).at(-1).overridable).toBe(true);
  expect(await mergeAt(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
});

function stagedRead(pr: Checkout, head: string, findings?: string) {
  const staged = join(pr.home, "staged-read");
  mkdirSync(staged);
  writeFileSync(join(staged, "round.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(pr.pullRequest, "reviews/final-3/round.json"), "utf8")), commit: head }));
  if (findings !== undefined) writeFileSync(join(staged, "findings.md"), findings);
  return staged;
}

test("a read of HEAD that has not finished withholds the mark", async () => {
  const { pr, head } = await pastReads(5);
  cpSync(stagedRead(pr, head), join(pr.pullRequest, "reviews/final-5"), { recursive: true });
  await refusedAfterGate(pr, head, "override: a read of HEAD has not finished");
});

test("a read that starts while the gate runs withholds the mark", async () => {
  const { pr, head } = await pastReads(5);
  const staged = stagedRead(pr, head);
  pr.whileGithubReadsPull(`echo 'cp -r "${staged}" "${join(pr.pullRequest, "reviews/final-5")}"' > "$(dirname "$0")/while-reading"`);
  await refusedAfterGate(pr, head, "override: a read started or finished while the gate ran");
});

test("a gate run that started earlier never marks the head over the refusal of a run that started later", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("gate");
  expect(await refusedOverride(pr, head)).toBe("recorded");
  pr.clock.now = new Date("2026-10-25T12:30:00Z");
  pr.ci([{ name: "test", bucket: "fail" }]);
  await pr.hedge("gate");
  dropLastRow(pr);
  pr.ci([{ name: "test", bucket: "pass" }]);
  pr.clock.now = new Date("2026-10-25T12:15:00Z");
  await pr.hedge("gate");
  expect(gateRows(pr).at(-1).overridable).toBe(true);
  expect(await mergeAt(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
});

test("a gate that fails on HEAD not reviewed and on a missing proof at the read ceiling refuses the 🤖 override and names both", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("require", "--kinds", "live-run");
  await refusedAfterGate(pr, head, "live-run", "review: HEAD not reviewed");
});

test("with reads left in the budget, a gate that fails only on HEAD not reviewed refuses the 🤖 override", async () => {
  const { pr, head } = await pastReads(1);
  await refusedAfterGate(pr, head, "review: HEAD not reviewed", ceilingUnmet);
});

test("at the read ceiling a spent judge budget or reads in another store refuse the 🤖 override, and a later gate run that the ledger lost still holds it on this machine", async () => {
  const { pr, head } = await pastReads(5);
  const judged = join(pr.pullRequest, "judge");
  mkdirSync(judged, { recursive: true });
  const failed = JSON.parse(verdict({ owed: { verdict: "fail", reason: "feature.ts is code", citations: ["feature.ts"] } }));
  for (let index = 0; index < 6; index++) writeFileSync(join(judged, `${index}.json`), JSON.stringify({ commit: head, model: "judge-model", verdict: failed, passed: false, judgedAt: `2026-10-25T11:0${index}:00.000Z` }));
  await refusedAfterGate(pr, head, "override: the judge budget is spent");
  rmSync(judged, { recursive: true });
  const other = join(pr.home, ".local/state/hedge/proof/Example/product/42/reviews/1");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "round.json"), JSON.stringify({ repository: "Example/product", pr: 42, commit: head, round: 1, scope: "full" }));
  await refusedAfterGate(pr, head, ceilingUnmet);
  rmSync(join(pr.home, ".local/state/hedge/proof/Example"), { recursive: true });
  pr.clock.now = new Date("2026-10-25T12:10:00Z");
  await pr.hedge("gate");
  expect(await refusedOverride(pr, head)).toBe("recorded");
  expect(await mergeAt(pr, head)).toBeUndefined();
  await pr.hedge("require", "--kinds", "live-run");
  await pr.hedge("gate");
  expect(await mergeAt(pr, head)).toContain("live-run");
  const lines = readFileSync(ledgerPath(pr), "utf8").trim().split("\n");
  writeFileSync(ledgerPath(pr), `${lines.slice(0, -1).join("\n")}\n`);
  expect(gateRows(pr).at(-1).overridable).toBe(true);
  expect(await mergeAt(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
  expect(await refusedOverride(pr, head)).toContain(`the last \`hedge proof gate\` run on this machine at the head ${head} did not mark its failure overridable`);
});

test("at the read ceiling a 🤖 gap accepted with a condition only the judge checks refuses the 🤖 override", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("require", "--kinds", "live-run");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "no sandbox here");
  expect((await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "live-run", "--pr", "example/product#42", "--condition", "the greeting stays behind its flag", "--question", "Accept the live-run gap?", "--answer", "Accept it", "--rejected", "Ask the user", "--reason", "no sandbox")).code).toBe(0);
  await refusedAfterGate(pr, head, "review: HEAD not reviewed", "override: an accepted gap has a condition that only the judge checks");
});

test("at the read ceiling a 🤖 judge gap accepted with a condition refuses the 🤖 override", async () => {
  const { pr, head } = await pastReads(5);
  await pr.hedge("gap", "--kind", "judge", "--reason", "the judge model is down");
  expect((await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#42", "--condition", "the greeting stays behind its flag", "--question", "Accept the judge gap?", "--answer", "Accept it", "--rejected", "Ask the user", "--reason", "the judge model is down")).code).toBe(0);
  await refusedAfterGate(pr, head, "override: an accepted gap has a condition that only the judge checks");
});

test("at the read ceiling a judge store hedge cannot read refuses the 🤖 override", async () => {
  const { pr, head } = await pastReads(5);
  const judged = join(pr.pullRequest, "judge");
  mkdirSync(judged, { recursive: true });
  chmodSync(judged, 0o000);
  try { await refusedAfterGate(pr, head, "override: the judge budget is spent"); } finally { chmodSync(judged, 0o700); }
});

test("a gate row names every failed judge check, without its explanation, beside the judge gap that holds the gate", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] }, review: { verdict: "fail", reason: "The findings ignore feature.txt", citations: [] } }));
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");
  expect((await pr.hedge("gate")).code).toBe(3);
  expect(gateRows(pr).at(-1).reasons).toEqual(["judge owed: fail", "judge review: fail", expect.stringContaining("judge gap: not accepted")]);
});

test("a gate reason keeps its first line, with no URL and no secret-shaped value", () => {
  const token = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  expect(gateReasons([`the gate stopped: gh answered 401 for ${token} at https://api.github.com/x\nsecond line`])).toEqual(["the gate stopped: gh answered 401 for [redacted GitHub token] at <url>"]);
});

test("at the read ceiling red CI under the user's accepted CI gap refuses the 🤖 override", async () => {
  const { pr, head } = await pastReads(5);
  pr.ci([{ name: "test", bucket: "fail" }]);
  await pr.hedge("gap", "--kind", "ci", "--reason", "the runner is down");
  pr.chooseGap("ci", "the runner is down");
  expect((await acceptGap(pr, "ci")).code).toBe(0);
  await pr.hedge("gate");
  expect(gateRows(pr).at(-1).reasons).toEqual([expect.stringContaining("review: HEAD not reviewed"), "override: CI is red, not green"]);
  pr.ci([{ name: "test", bucket: "pass" }]);
  const refusal = await refusedOverride(pr, head);
  expect(refusal).toContain("override: CI is red, not green");
  expect(overrides(pr)).toEqual([]);
});

test("a read that never finished does not count toward the read ceiling, and a panel off HEAD's history refuses the 🤖 override", async () => {
  const unfinished = await pastReads(4);
  const base = await unfinished.pr.git("rev-parse", "HEAD~1");
  expect((await unfinished.pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "post-stage fix 4")).code).toBe(0);
  await unfinished.pr.commit("feature.ts", "greet after the open read\n");
  const open = await unfinished.pr.git("rev-parse", "HEAD");
  unfinished.pr.t3.finalAnswer = async () => answerAt(open);
  await refusedAfterGate(unfinished.pr, open, ceilingUnmet);

  const rebased = await pastReads(5);
  await rebased.pr.git("checkout", "-q", "--orphan", "rewritten");
  await rebased.pr.git("commit", "-q", "-m", "Rewrite the history");
  const rewritten = await rebased.pr.git("rev-parse", "HEAD");
  rebased.pr.t3.finalAnswer = async () => answerAt(rewritten);
  await refusedAfterGate(rebased.pr, rewritten, ceilingUnmet);
});

test("at the read ceiling a panel that read only the fixes, which only an older engine wrote, refuses the 🤖 override", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const read = async (round: string, findings = "No findings.\n") => {
    writeFileSync(join(pr.repository, "findings.md"), findings);
    expect((await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
    return pr.git("rev-parse", "HEAD");
  };
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  let base = await read("1", productionMajor("feature.txt:1", "new"));
  await answerFixed(pr, "1");
  await pr.commit("feature.txt", "fixed\n");
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", base)).code).toBe(0);
  base = await read("2");
  markPanel(pr, "2");
  for (let final = 1; final < 4; final++) {
    await pr.commit("feature.txt", `new ${final}\n`);
    expect((await pr.hedge("review-start", "--scope", "final", "--base", base, ...final >= 2 ? ["--agent", `post-stage fix ${final}`] : [])).code).toBe(0);
    base = await read(`final-${final}`);
  }
  await pr.commit("feature.txt", "newer\n");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => answerAt(head);
  await refusedAfterGate(pr, head, "review: HEAD not reviewed", ceilingUnmet);
});

test("at the read ceiling without a full panel, a gate that fails only on HEAD not reviewed refuses the 🤖 override", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const read = async (round: string) => {
    writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
    expect((await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
    return pr.git("rev-parse", "HEAD");
  };
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  let base = await read("1");
  await pr.hedge("gap", "--kind", "panel", "--reason", "a prune lane runs no panel");
  expect((await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "panel", "--pr", "example/product#42", "--question", "Accept the panel gap?", "--answer", "Accept it", "--rejected", "Ask the user", "--reason", "a prune lane")).code).toBe(0);
  for (let final = 1; final < 5; final++) {
    await pr.commit("feature.txt", `new ${final}\n`);
    expect((await pr.hedge("review-start", "--scope", "final", "--base", base, ...final >= 3 ? ["--agent", `post-stage fix ${final}`] : [])).code).toBe(0);
    base = await read(`final-${final}`);
  }
  await pr.commit("feature.txt", "newer\n");
  const head = await pr.git("rev-parse", "HEAD");
  pr.t3.threads = async () => [lane, checkThread()];
  pr.t3.finalAnswer = async () => answerAt(head);
  await refusedAfterGate(pr, head, "review: HEAD not reviewed", "panel gap");
});

test.each([
  ["an open blocker", "FINDINGS:\n- feature.ts:1 | blocker | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n", [], "unanswered findings"],
  ["a missing proof", clean, ["live-run"], "live-run"],
] as const)("a gate that fails on %s at a reviewed head refuses the 🤖 override", async (_, findings, kinds, named) => {
  const { pr, head } = await panelRead(findings, ...kinds);
  await refusedAfterGate(pr, head, named);
});

test("the merge card of a PR stacked on a held PR names the lower PR's Keep it open instead of asking a card that cannot lift it", async () => {
  const { pr, head } = await laneIn("full");
  expect((await override(pr, head, "--link", "check-1")).code).toBe(0);
  const kept = { id: "d-kept", at: "2026-10-25T12:30:00.000Z", class: "merge", mark: "👤", question: `Merge [example/product#42](https://github.com/example/product/pull/42) at ${head}?`, answer: '2026-10-25 "Keep it open"', scope: { prs: ["example/product#42"], condition: `${head}: merge card` }, where: { thread: "thread-1", message: "m-kept", machine: "box" } };
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "decide", decision: kept })}\n`);
  const upper = "c".repeat(40);
  const github = {
    pull: async (_repository: string, number: number) => number === 43 ? { head: upper, base: "feature", defaultBranch: "main", open: true } : { head, base: "main", defaultBranch: "main", open: true },
    pullFor: async (_repository: string, branch: string) => branch === "feature" ? 42 : undefined,
  };
  const card = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: mergeCardQuestion({ repository: "example/product", pr: 43 }, upper), header: "Merge", options: [{ label: "Merge", description: "Merge it" }, { label: "Keep it open", description: "Hold it" }], multiSelect: false }] } };
  const refusal = await mergeCardGate(card, { home: pr.home, env: { HEDGE_SETTINGS: undefined, PATH: pr.env.PATH, T3CODE_THREAD_ID: "thread-1" }, github, threads: pr.t3.threads });
  expect(refusal?.hookSpecificOutput.permissionDecisionReason).toContain('the person chose "Keep it open" (d-kept)');
});

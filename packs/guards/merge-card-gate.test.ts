import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerPath, localLedger, mergeCardQuestion, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { githubGateIO } from "../pull-requests/lib/merge-card-question.ts";
import { NoMode, type Mode } from "../pull-requests/lib/mode.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { recordSlackStart } from "../base/lib/slack-started.ts";
import { cardLog, hook, mergeCardGate, mergeGate, slackMergeGate } from "./hooks/merge-gate.ts";
import type { GateIO, IntentIO, Pull, ToolCall } from "./lib/merge-gate.ts";
import asyncEvent from "./fixtures/codex-async-question.json";
import { roundQuestion } from "../pull-requests/lib/proof.ts";
import type { ThreadWord } from "../pull-requests/lib/proof-answers.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const head = "a".repeat(40);
const lowerHead = "b".repeat(40);
const thread = "lane";
const ref = { repository: "example/product", pr: 9 };
const exact = mergeCardQuestion(ref, head, ["d-agent for live-run"]);
const options = [{ label: "Merge", description: "Merge it" }, { label: "Keep it open", description: "Hold it" }];

const gap = (id = "d-agent", pr = 9): LedgerEvent => ({ type: "decide", decision: { id, at: "2026-11-16T08:00:00Z", class: "proof-gap", mark: "🤖", question: `Accept the live-run gap? example/product#${pr}: no sandbox`, answer: "Accept the gap", rejected: "Keep the gap open", reason: "x", scope: { prs: [`example/product#${pr}`], kinds: ["live-run"] }, effect: "accept", where: { thread, machine: "hub" } } });
const pass = (id = "d-agent", pr = 9, commit = head, base = "main"): LedgerEvent => ({ type: "gate", engineVersion: "gate-v1", base, repository: "example/product", pr, commit, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: [id], seenGaps: [id] });
const card = (question: string, answer = "Merge"): LedgerEvent => ({ type: "decide", decision: { id: "c-card", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question, answer, scope: { prs: ["example/product#9"], condition: `${head}: merge card` }, where: { thread, message: "m-card", machine: "hub" } } });

type Setup = { ledger?: LedgerEvent[]; pulls?: Record<number, Pull>; mode?: Mode; hubDown?: boolean; hang?: boolean; exempt?: string; listed?: string; words?: ThreadWord[] };
const top: Pull = { head, base: "main", defaultBranch: "main", open: true, author: "robin-gh" };

function where(setup: Setup = {}) {
  const home = temp.make("merge-card-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "the user", "guards.merge-gate-exempt": setup.exempt ?? "", "guards.merge-word-repos": setup.listed ?? "" }));
  const written = setup.ledger ?? [gap(), pass()];
  writeFileSync(ledgerPath(home), written.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const pulls = setup.pulls ?? { 9: top };
  const never = new Promise<never>(() => {});
  const gate: GateIO = {
    pull: async (_repository, pr) => setup.hang ? never : pulls[pr] && { repository: "example/product", ...pulls[pr] },
    pullFor: async (_repository, branch) => Number(Object.entries(pulls).find(([, pull]) => pull.branch === branch)?.[0]) || undefined,
    isIssue: async () => false,
    login: async () => "robin-gh",
    ledger: async () => { if (setup.hubDown) throw new Error("the hub did not answer"); const read = await localLedger(home).read(); expect(read).toEqual(written); return read; },
    mode: async () => setup.mode ?? "auto",
    words: async () => setup.words ?? [],
    thread,
  };
  return { home, env: { T3CODE_THREAD_ID: thread }, gate, deadline: setup.hang ? Promise.resolve() : undefined };
}

const ask = (question: string, choices = options, tool = "AskUserQuestion", extra: Record<string, unknown> = {}) => ({ tool_name: tool, tool_input: { questions: [{ question, header: "Merge", options: choices, multiSelect: false, ...extra }] } });
const reason = async (call: ToolCall, setup?: Setup | ReturnType<typeof where>) => {
  const at = setup && "home" in setup ? setup : where(setup);
  return (await mergeCardGate(call, at))?.hookSpecificOutput.permissionDecisionReason;
};
const intent: IntentIO = { readText: () => undefined, checkoutRepo: () => "example/product", aliases: () => ({}) };
const merges = async (ledger: LedgerEvent[]) => !(await mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 9 --repo example/product --squash --match-head-commit ${head}` }, cwd: "/" }, { ...where({ ledger }), intent }));

test("the exact card goes out on Claude and Codex, and the merge hook counts the Merge recorded on it", async () => {
  expect(await reason(ask(exact))).toBeUndefined();
  expect(await reason(ask(exact, [{ label: "Merge (Recommended)", description: "x" }, { label: "Keep it open", description: "y" }], "request_user_input"))).toBeUndefined();
  expect(await merges([gap(), pass()])).toBe(false);
  expect(await merges([gap(), pass(), card(exact)])).toBe(true);
  expect(await merges([gap(), pass(), card(exact, "Keep it open")])).toBe(false);
});

test("a card in other words is refused before the user sees it, with the exact question, and the hook would not have counted it", async () => {
  for (const question of [`Merge [#9](https://github.com/example/product/pull/9) at ${head}? CI is green.`, `Merge example/product#9 at ${head}?`, mergeCardQuestion(ref, head)]) {
    const refused = await reason(ask(question));
    expect(refused).toContain(`Ask exactly the question "${exact}" with two single-select options, "Merge" and "Keep it open"`);
    expect(refused).toContain(`--pr example/product#9 --condition '${head}: merge card'`);
    expect(await merges([gap(), pass(), card(question)])).toBe(false);
  }
});

test("a card with the right words but a third choice or multi-select is refused, and a question without both card choices is no card", async () => {
  expect(await reason(ask(exact, [{ label: "Merge", description: "x" }, { label: "Keep it open", description: "y" }, { label: "Later", description: "z" }]))).toContain("Ask exactly the question");
  expect(await reason(ask(exact, options, "AskUserQuestion", { multiSelect: true }))).toContain("Ask exactly the question");
  expect(await reason(ask(exact, [{ label: "Yes", description: "x" }, { label: "No", description: "y" }]))).toBeUndefined();
});

test("a card that names no PR is refused with the template, and other questions go out", async () => {
  expect(await reason(ask("Merge it now?"))).toContain("its question names no PR");
  expect(await reason(ask("Merge or rebase the branch?", [{ label: "Merge", description: "x" }, { label: "Rebase", description: "y" }]))).toBeUndefined();
  expect(await reason(ask("Which color?", [{ label: "Red", description: "x" }, { label: "Blue", description: "y" }]))).toBeUndefined();
  expect(await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: {} }, where())).toBeUndefined();
});

test("each question in the call is checked, so a second card in the wrong words is refused", async () => {
  const call = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red", description: "x" }, { label: "Blue", description: "y" }], multiSelect: false }, { question: `Merge example/product#9 at ${head}?`, header: "Merge", options, multiSelect: false }] } };
  expect(await reason(call)).toContain(`Ask exactly the question "${exact}"`);
});

test("before a gate pass at the head the card is refused, and says to run the gate, since the held decisions are not known yet", async () => {
  expect(await reason(ask(exact), { ledger: [gap()] })).toContain("`hedge proof gate --repo example/product --pr 9 --commit");
  expect(await reason(ask(mergeCardQuestion(ref, head)), { ledger: [], exempt: "example/*" })).toBeUndefined();
});

test("a card names only what the hook still holds: nothing in mode full, and not a gap an earlier card in this thread lifted", async () => {
  expect(await reason(ask(mergeCardQuestion(ref, head)), { mode: "full" })).toBeUndefined();
  const both: LedgerEvent = { type: "gate", engineVersion: "gate-v1", base: "main", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: ["d-agent", "d-other"], seenGaps: ["d-agent", "d-other"] };
  const first = card(exact);
  expect(await reason(ask(mergeCardQuestion(ref, head, ["d-other for live-run"])), { ledger: [gap(), gap("d-other"), both, first] })).toBeUndefined();
});

const lowerExact = mergeCardQuestion({ repository: "example/product", pr: 8 }, lowerHead, ["d-low for live-run"]);
const stacked = { pulls: { 9: { ...top, base: "lower" }, 8: { head: lowerHead, base: "main", defaultBranch: "main", open: true, author: "robin-gh", branch: "lower" } }, ledger: [gap(), pass("d-agent", 9, head, "lower"), gap("d-low", 8), pass("d-low", 8, lowerHead)] };
const claudeCall = (questions: string[]) => ({ tool_name: "AskUserQuestion", tool_input: { questions: questions.map((question, at) => ({ question, header: `Merge ${at + 1}`, options, multiSelect: false })) } });
const codexCall = (questions: string[]) => ({ tool_name: "request_user_input", tool_input: { questions: questions.map((question, at) => ({ id: `merge_${at + 1}`, header: "Merge", question, options })) } });

const bottomHead = "d".repeat(40);
const bottomExact = mergeCardQuestion({ repository: "example/product", pr: 7 }, bottomHead, ["d-bottom for live-run"]);
const three = { pulls: { ...stacked.pulls, 8: { ...stacked.pulls[8], base: "bottom" }, 7: { head: bottomHead, base: "main", defaultBranch: "main", open: true, author: "robin-gh", branch: "bottom" } }, ledger: [gap(), pass("d-agent", 9, head, "lower"), gap("d-low", 8), pass("d-low", 8, lowerHead, "bottom"), gap("d-bottom", 7), pass("d-bottom", 7, bottomHead)] };
const lowerAnswer = (answer: string): LedgerEvent => ({ type: "decide", decision: { id: `c-low-${answer.length}`, at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question: lowerExact, answer, scope: { prs: ["example/product#8"], condition: `${lowerHead}: merge card` }, where: { thread, message: "m-low", machine: "hub" } } });
const several = (questions: string[], setup: Setup) => reason(claudeCall(questions), setup);
const inOrder = (questions: string[]) => `Ask one card with exactly these questions, lowest layer first, each with two single-select options, "Merge" and "Keep it open": ${questions.map((question) => `"${question}"`).join(", ")}.`;

test("one card holds the merge question of every layer that needs one, lowest first, and each answer counts only for its own PR", async () => {
  expect(await several([lowerExact, exact], stacked)).toBeUndefined();
  expect(await several([bottomExact, lowerExact, exact], three)).toBeUndefined();
  expect(await reason(codexCall([lowerExact, exact]), stacked)).toBeUndefined();
  const stackMerges = async (ledger: LedgerEvent[]) => !(await mergeGate({ tool_name: "Bash", tool_input: { command: enqueue.tool_input.command }, cwd: "/" }, { ...where({ ...stacked, ledger: [...stacked.ledger, ...ledger] }), intent }));
  expect(await stackMerges([lowerAnswer("Merge"), card(exact)])).toBe(true);
  expect(await stackMerges([lowerAnswer("Merge")])).toBe(false);
  expect(await stackMerges([card(exact)])).toBe(false);
  expect(await stackMerges([lowerAnswer("Keep it open"), card(exact)])).toBe(false);
});

test("a stack card with a reversed, omitted, repeated or stale row is refused with the exact questions to ask", async () => {
  const stale = mergeCardQuestion({ repository: "example/product", pr: 8 }, "c".repeat(40), ["d-low for live-run"]);
  for (const rows of [[exact], [exact, lowerExact], [stale, exact], [exact, lowerExact, exact], [lowerExact, `Merge example/product#9 at ${head}?`]]) {
    const refused = await several(rows, stacked);
    expect(refused).toContain(inOrder([lowerExact, exact]));
    expect(refused).toContain(`--pr example/product#8 --condition '${lowerHead}: merge card'`);
    expect(refused).toContain(`--pr example/product#9 --condition '${head}: merge card'`);
  }
  expect(await several([lowerExact, lowerExact], stacked)).toContain("asks about example/product#8 more than once");
  expect(await several([exact], stacked)).toContain("the merge hook also needs an answer for example/product#8, below example/product#9 in its stack");
  const whole = [bottomExact, lowerExact, exact];
  for (const rows of [[bottomExact, exact], [lowerExact, exact], [lowerExact, bottomExact, exact], [exact, lowerExact, bottomExact], [bottomExact, lowerExact, exact, exact], [bottomExact, lowerExact, exact, bottomExact]]) {
    const refused = (await several(rows, three))!;
    expect(refused).toContain(inOrder(whole));
    expect(refused.match(/Ask one card with exactly these questions/g)?.length).toBe(1);
  }
  expect(await several([lowerExact, bottomExact], three)).toContain(inOrder([bottomExact, lowerExact]));
});

test("a stack can be asked in parts from the bottom, and an answered layer needs no second row", async () => {
  expect(await several([bottomExact], three)).toBeUndefined();
  expect(await several([bottomExact, lowerExact], three)).toBeUndefined();
  expect(await reason(ask(exact), { ...stacked, ledger: [...stacked.ledger, lowerAnswer("Merge")] })).toBeUndefined();
  expect(await reason(ask(exact), stacked)).toContain("When your question tool takes fewer questions, ask the lowest ones first, and the rest after you record those answers.");
});

test("a card never asks again about a layer the user answered, and the refusal names only the rows that are left", async () => {
  const bottomAnswer: LedgerEvent = { type: "decide", decision: { id: "c-bottom", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question: bottomExact, answer: "Merge", scope: { prs: ["example/product#7"], condition: `${bottomHead}: merge card` }, where: { thread, message: "m-bottom", machine: "hub" } } };
  const answered = { ...three, ledger: [...three.ledger, bottomAnswer] };
  for (const rows of [[bottomExact, exact], [bottomExact, lowerExact, exact]]) {
    const refused = await several(rows, answered);
    expect(refused).toContain("example/product#7 already has its answer at that head in this thread");
    expect(refused).toContain(inOrder([lowerExact, exact]));
  }
  expect(await several([lowerExact, exact], answered)).toBeUndefined();
  const topAnswered = { ...stacked, ledger: [...stacked.ledger, card(exact)] };
  for (const rows of [[exact, lowerExact], [lowerExact, exact], [exact]]) {
    const refused = await several(rows, topAnswered);
    expect(refused).toContain("example/product#9 already has its answer at that head in this thread");
    expect(refused).toContain(`Ask exactly the question "${lowerExact}"`);
  }
  expect(await several([lowerExact], topAnswered)).toBeUndefined();
  expect(await reason(ask(exact), { ledger: [gap(), pass(), card(exact)] })).toContain("Ask nothing about example/product#9, and merge it.");
  expect(await reason(ask(exact), { ledger: [gap(), pass(), card(exact, "Keep it open")] })).toBeUndefined();
});

test("two stacks that share a lower layer each get their own correction, whichever is read first, and one card may hold both", async () => {
  const otherHead = "e".repeat(40);
  const fork = { pulls: { ...stacked.pulls, 5: { ...top, head: otherHead, base: "lower" } }, ledger: [...stacked.ledger, gap("d-five", 5), pass("d-five", 5, otherHead, "lower")] };
  const other = mergeCardQuestion({ repository: "example/product", pr: 5 }, otherHead, ["d-five for live-run"]);
  const refused = await several([exact, other], fork);
  expect(refused).toContain(inOrder([lowerExact, exact]));
  expect(refused).toContain(inOrder([lowerExact, other]));
  const answered = { ...fork, ledger: [...fork.ledger, lowerAnswer("Merge"), card(exact)] };
  const stale = mergeCardQuestion({ repository: "example/product", pr: 5 }, "c".repeat(40), ["d-five for live-run"]);
  for (const rows of [[exact, stale], [stale, exact]]) {
    const said = await several(rows, answered);
    expect(said).toContain("Ask nothing about example/product#9, and merge it.");
    expect(said).toContain(`Ask exactly the question "${other}"`);
  }
  expect(await several([lowerExact, exact, other], fork)).toBeUndefined();
  expect(await several([other], { ...fork, ledger: [...fork.ledger, lowerAnswer("Merge")] })).toBeUndefined();
});

test("a lower layer the user kept open asks for what should change, and only a row for it lets the card out", async () => {
  const kept = { ...stacked, ledger: [...stacked.ledger, lowerAnswer("Keep it open")] };
  const refused = await reason(ask(exact), kept);
  expect(refused).toContain(`example/product#8 is held by the user's "Keep it open" (c-low-12): ask the user what should change before you ask its card again`);
  expect(refused).not.toContain(lowerExact);
  expect(await several([lowerExact, exact], kept)).toBeUndefined();
  const reversed = await several([exact, lowerExact], kept);
  expect(reversed).toContain("ask the user what should change before you ask its card again");
  expect(reversed).not.toContain(lowerExact);
  const first = (await mergeGate(enqueue, { ...where(stacked), intent }))?.hookSpecificOutput.permissionDecisionReason;
  expect(first).toContain("For each of these exact questions that the user already answered in this thread, record that answer; never ask it twice. Ask one card with exactly");
  const merge = (await mergeGate(enqueue, { ...where(kept), intent }))?.hookSpecificOutput.permissionDecisionReason;
  expect(merge).toContain('the user chose "Keep it open" for example/product#8 (c-low-12). Ask the user what should change before you ask its card again.');
  expect(merge).toContain(`Then ask one card with exactly these questions, lowest layer first, each with two single-select options, "Merge" and "Keep it open": "${lowerExact}", "${exact}".`);
  expect(merge).not.toContain("already answered");
});

test("a wrong card for a top layer the user kept open asks for what should change, and prints no question to copy", async () => {
  const kept = { ledger: [gap(), pass(), card(exact, "Keep it open")] };
  const refused = await reason(ask(mergeCardQuestion(ref, head)), kept);
  expect(refused).toContain("it must name each held decision");
  expect(refused).toContain(`example/product#9 is held by the user's "Keep it open"`);
  expect(refused).toContain("ask the user what should change before you ask its card again");
  expect(refused).not.toContain(exact);
  expect(await reason(ask(exact), kept)).toBeUndefined();
});

test("every refusal of the merge hook names the exact question of each layer that needs one, and the card hook takes that card", async () => {
  const direct = `gh pr merge 9 --repo example/product --squash --match-head-commit ${head}`;
  const plain = { ...stacked, ledger: [pass("x", 9, head, "lower"), pass("x", 8, lowerHead)].map((event) => ({ ...event, agentGaps: [], seenGaps: [] })) as LedgerEvent[] };
  const plainRows = [mergeCardQuestion({ repository: "example/product", pr: 8 }, lowerHead), mergeCardQuestion(ref, head)];
  const slack = (setup: Setup) => { const at = where(setup); return { ...at, gate: { ...at.gate, fromSlack: async () => true } }; };
  const refused = async (command: string, at: ReturnType<typeof where>, check = mergeGate) => (await check({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { ...at, intent }))?.hookSpecificOutput.permissionDecisionReason;
  for (const command of [enqueue.tool_input.command, direct]) {
    expect(await refused(command, where(stacked))).toContain(inOrder([lowerExact, exact]));
    expect(await refused(command, where({ ...stacked, ledger: [...stacked.ledger, lowerAnswer("Merge")] }))).toContain(`on a merge card with the question "${exact}"`);
    expect(await refused(command, where({ ...stacked, listed: "example/*" }))).toContain(inOrder([lowerExact, exact]));
    const fromSlack = command === direct ? `on a merge card with the question "${plainRows[1]}"` : inOrder(plainRows);
    expect(await refused(command, slack(plain))).toContain(fromSlack);
    expect(await refused(command, slack({ ...plain, mode: "full" }))).toContain(fromSlack);
    expect(await refused(command, slack(plain), slackMergeGate)).toContain(fromSlack);
  }
  expect(await reason(ask(plainRows[1]!), slack(plain))).toBeUndefined();
  expect(await reason(claudeCall(plainRows), slack(plain))).toBeUndefined();
  const mixed = { ...stacked, ledger: [pass("d-agent", 9, head, "lower"), gap(), { ...pass("x", 8, lowerHead), agentGaps: [], seenGaps: [] } as LedgerEvent], listed: "example/*" };
  expect(await refused(enqueue.tool_input.command, where(mixed))).toContain(inOrder([plainRows[0]!, exact]));
});

test("a refusal lists each layer once, lowest first, also when one command queues two PRs of the stack", async () => {
  const both = `gh pr comment 8 --repo example/product --body '/trunk merge' && ${enqueue.tool_input.command}`;
  for (const command of [enqueue.tool_input.command, both]) {
    const refused = (await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { ...where(three), intent }))?.hookSpecificOutput.permissionDecisionReason;
    expect(refused).toContain(inOrder([bottomExact, lowerExact, exact]));
  }
});

test("one card may hold the questions of two unrelated stacks, in any letter case GitHub accepts", async () => {
  const otherHead = "e".repeat(40);
  const two = { pulls: { ...stacked.pulls, 5: { ...top, head: otherHead } }, ledger: [...stacked.ledger, gap("d-five", 5), pass("d-five", 5, otherHead)] };
  const other = mergeCardQuestion({ repository: "example/product", pr: 5 }, otherHead, ["d-five for live-run"]);
  expect(await several([other, lowerExact, exact.replaceAll("example/product", "Example/Product")], two)).toBeUndefined();
  const refused = await several([other, exact], two);
  expect(refused).toContain(inOrder([lowerExact, exact]));
  expect(refused).not.toContain(other);
});

test("in an exempt repository the refusal names no gap whose decision was voided, with and without the full gate", async () => {
  const voided: LedgerEvent = { type: "void", id: "d-agent", reason: "wrong PR", at: "2026-11-16T09:30:00Z" };
  for (const [check, listed] of [[mergeGate, "example/*"], [slackMergeGate, ""]] as const) {
    const at = where({ ledger: [gap(), pass(), voided], exempt: "example/*", listed });
    const refused = (await check(enqueue, { ...at, gate: { ...at.gate, fromSlack: async () => true }, intent }))?.hookSpecificOutput.permissionDecisionReason;
    expect(refused).toContain(`"${mergeCardQuestion(ref, head)}"`);
  }
});

test("without the full gate, a Slack thread's direct merge needs the card of the PR it merges, not of the layers below it", async () => {
  const at = where({ ...stacked, ledger: [card(mergeCardQuestion(ref, head))] });
  expect(await slackMergeGate(direct, { ...at, gate: { ...at.gate, fromSlack: async () => true }, intent })).toBeUndefined();
});

test("the card with the gaps goes out only when no layer below its PR still waits for a gate pass", async () => {
  const waiting = { ...pass("d-agent", 9, head, "lower"), passed: false, agentGaps: [], gapCard: ["live-run (0000000000000001)"] } as LedgerEvent;
  const question = `${mergeCardQuestion(ref, head)} It accepts the live-run (0000000000000001) gap.`;
  const lowerPass = { ...pass("x", 8, lowerHead), agentGaps: [], seenGaps: [] } as LedgerEvent;
  expect(await reason(ask(question), { ...stacked, ledger: [waiting, lowerPass] })).toBeUndefined();
  expect(await reason(ask(question), { ...stacked, ledger: [waiting] })).toContain("a lower layer is still blocked");
  const held = { ...stacked, ledger: [waiting, gap("d-low", 8), pass("d-low", 8, lowerHead)] };
  for (const rows of [[lowerExact, question], [question]]) {
    const refused = await several(rows, held);
    expect(refused).toContain("the layers below example/product#9 need their answers before the card with its gaps");
    expect(refused).toContain(`Ask exactly the question "${lowerExact}"`);
    expect(refused).toContain(`--pr example/product#8 --condition '${lowerHead}: merge card'`);
    expect(refused).not.toContain(question);
  }
  expect(await several([question], { ...held, ledger: [...held.ledger, lowerAnswer("Merge")] })).toBeUndefined();
  const fromSlack = where({ ...stacked, ledger: [waiting, lowerPass] });
  const slackStart = { ...fromSlack, gate: { ...fromSlack.gate, fromSlack: async () => true } };
  const lowerPlain = mergeCardQuestion({ repository: "example/product", pr: 8 }, lowerHead);
  for (const rows of [[lowerPlain, question], [question]]) expect(await reason(claudeCall(rows), slackStart)).toContain(`Ask exactly the question "${lowerPlain}"`);
  expect(await reason(claudeCall([lowerPlain]), slackStart)).toBeUndefined();
});

test("when T3 cannot show the thread's ancestry, a Slack refusal still names the exact question, and a stale card is still refused", async () => {
  const plain = { ...stacked, ledger: [{ ...pass("x", 9, head, "lower"), agentGaps: [], seenGaps: [] }, { ...pass("x", 8, lowerHead), agentGaps: [], seenGaps: [] }] as LedgerEvent[] };
  const at = where(plain);
  const unread = async () => { throw new NoMode("T3 did not answer"); };
  const gate = { ...at.gate, mode: unread, fromSlack: unread };
  expect((await slackMergeGate(direct, { ...at, gate, intent }))?.hookSpecificOutput.permissionDecisionReason).toContain(`"${mergeCardQuestion(ref, head)}"`);
  const stale = await reason(ask(mergeCardQuestion(ref, "c".repeat(40))), { ...at, gate: { ...at.gate, fromSlack: unread } });
  expect(stale).toContain(`Ask exactly the question "${mergeCardQuestion(ref, head)}"`);
  expect(stale).not.toContain("example/product#8");
  const listed = where({ ...plain, listed: "example/*" });
  const alone = await reason(ask(mergeCardQuestion(ref, head)), { ...listed, gate: { ...listed.gate, fromSlack: unread } });
  expect(alone).toContain("also needs an answer for example/product#8");
  const noBranches = { ...at.gate, fromSlack: async () => true, pullFor: async () => { throw new Error("GitHub did not answer"); } };
  expect((await slackMergeGate(direct, { ...at, gate: noBranches, intent }))?.hookSpecificOutput.permissionDecisionReason).toContain(`"${mergeCardQuestion(ref, head)}"`);
});

test("without a thread the card check does not take an answer from another thread as this one's", async () => {
  const plain = mergeCardQuestion(ref, head);
  const at = where({ ledger: [{ ...pass(), agentGaps: [], seenGaps: [] } as LedgerEvent, card(plain)] });
  expect(await reason(ask(plain), at)).toContain("already has its answer");
  expect(await reason(ask(plain), { ...at, gate: { ...at.gate, thread: undefined } })).toBeUndefined();
  const odd = card(plain) as Extract<LedgerEvent, { type: "decide" }>;
  const colon = where({ ledger: [{ ...pass(), agentGaps: [], seenGaps: [] } as LedgerEvent, { ...odd, decision: { ...odd.decision, where: { ...odd.decision.where, thread: "lane:" } } }] });
  expect(await reason(ask(plain), { ...colon, gate: { ...colon.gate, thread: undefined } })).toBeUndefined();
  const held = where({ ledger: [gap(), pass(), card(exact)] });
  const nowhere = { ...held, gate: { ...held.gate, thread: undefined } };
  expect(await reason(ask(exact), nowhere)).toBeUndefined();
  expect(await reason(ask(plain), nowhere)).toContain("it must name each held decision");
});

test("a wrong entry in guards.merge-word-repos refuses a merge card and lets other questions out", async () => {
  expect(await reason(ask(exact), { listed: "example/*,bad" })).toContain("guards.merge-word-repos: entry 2 is neither owner/name nor owner/*");
  expect(await reason(ask("Which color?", [{ label: "Red", description: "x" }, { label: "Blue", description: "y" }]), { listed: "bad" })).toBeUndefined();
  expect(await reason(ask(roundCard, roundChoices), { listed: "bad", mode: "supervised" })).toBeUndefined();
});

test("a closed PR above an open layer with a held gap gets no question, since no answer lets it merge", async () => {
  const closed = { ...stacked, pulls: { ...stacked.pulls, 9: { ...stacked.pulls[9], open: false } } };
  for (const call of [enqueue, direct]) {
    const refused = (await mergeGate(call, { ...where(closed), intent }))?.hookSpecificOutput.permissionDecisionReason;
    expect(refused).toContain("example/product#9 is not an open PR on GitHub, so no answer lets it merge");
    expect(refused).not.toContain(lowerExact);
  }
});

test("after a Slack start a card for an enqueue leaves out no layer in the middle", async () => {
  const at = where({ ...three, ledger: [pass("x", 9, head, "lower"), pass("x", 8, lowerHead, "bottom"), pass("x", 7, bottomHead)].map((event) => ({ ...event, agentGaps: [], seenGaps: [] })) as LedgerEvent[] });
  const slack = { ...at, gate: { ...at.gate, fromSlack: async () => true } };
  const rows = [[7, bottomHead], [8, lowerHead], [9, head]].map(([pr, commit]) => mergeCardQuestion({ repository: "example/product", pr: Number(pr) }, String(commit)));
  expect(await reason(claudeCall([rows[0]!, rows[2]!]), slack)).toContain(inOrder(rows));
  for (const card of [rows, rows.slice(0, 2), rows.slice(0, 1), rows.slice(2)]) expect(await reason(claudeCall(card), slack)).toBeUndefined();
});

test("after a Slack start the direct merge of a stack above another person's PR takes the card its own refusal asks for", async () => {
  const at = where({ ...three, ledger: [pass("x", 9, head, "lower"), pass("x", 8, lowerHead, "bottom"), pass("x", 7, bottomHead)].map((event) => ({ ...event, agentGaps: [], seenGaps: [] })) as LedgerEvent[] });
  const pull: typeof at.gate.pull = async (repository, pr) => { const found = await at.gate.pull(repository, pr); return found && pr === 7 ? { ...found, author: "someone" } : found; };
  const slack = { ...at, gate: { ...at.gate, pull, fromSlack: async () => true } };
  const rows = [[7, bottomHead], [9, head]].map(([pr, commit]) => mergeCardQuestion({ repository: "example/product", pr: Number(pr) }, String(commit)));
  expect((await mergeGate(direct, { ...slack, intent }))?.hookSpecificOutput.permissionDecisionReason).toContain(inOrder(rows));
  expect(await reason(claudeCall(rows), slack)).toBeUndefined();
});

test("a layer needs its row for a listed repository too, not only for a held gap, and after a Slack start only the enqueue needs the lower one", async () => {
  const plain = { ...stacked, ledger: [pass("x", 9, head, "lower"), pass("x", 8, lowerHead)].map((event) => ({ ...event, agentGaps: [], seenGaps: [] })) as LedgerEvent[], mode: "full" as const };
  const rows = [mergeCardQuestion({ repository: "example/product", pr: 8 }, lowerHead), mergeCardQuestion(ref, head)];
  expect(await reason(ask(rows[1]!), plain)).toBeUndefined();
  const slack = where(plain);
  const fromSlack = { ...slack, gate: { ...slack.gate, fromSlack: async () => true } };
  const listed = { ...plain, listed: "example/*" };
  expect(await reason(ask(rows[1]!), listed)).toContain(inOrder(rows));
  expect(await reason(ask(rows[1]!), fromSlack)).toBeUndefined();
  for (const setup of [listed, fromSlack]) {
    expect(await reason(claudeCall(rows), setup)).toBeUndefined();
    expect(await reason(claudeCall(rows.toReversed()), setup)).toContain(inOrder(rows));
  }
  const refused = (await mergeGate({ tool_name: "Bash", tool_input: { command: enqueue.tool_input.command }, cwd: "/" }, { ...where({ ...plain, listed: "example/*" }), intent }))?.hookSpecificOutput.permissionDecisionReason;
  expect(refused).toContain(inOrder(rows));
});

test("a card on Codex's async question tool is refused, since its answer arrives as a message that Hedge does not count", async () => {
  const event = asyncEvent as { tool_name: string; tool_input: { questions: { title: string; options: string[] }[] } };
  const titled = (title: string, choices = ["Merge", "Keep it open"]) => ({ ...event, tool_input: { questions: [{ title, options: choices }] } });
  const answer = async (call: object) => (await hook("codex", async () => JSON.stringify(call), temp.make("async-"))).stdout;
  expect(await answer(event)).toBe("");
  const hidden = titled(`${roundQuestion} example/product#9: why`, ["Run one more round", "Stop here"]);
  expect(await answer({ ...hidden, tool_input: { questions: hidden.tool_input.questions.map((row) => ({ ...row, question: "Which color?" })) } })).toContain("Ask it with request_user_input");
  for (const question of [exact, `${roundQuestion} example/product#9: why`]) expect(await answer(titled(question, question === exact ? undefined : ["Run one more round", "Stop here"]))).toContain("Ask it with request_user_input");
});

test("a card for a closed PR is refused, a PR GitHub does not show goes out unchecked, and a card that names several PRs gets the template", async () => {
  expect(await reason(ask(exact), { pulls: { 9: { ...top, open: false } } })).toContain("example/product#9 is not an open PR on GitHub");
  for (const question of [`Merge example/product#9 at ${head}? It follows [#8](https://github.com/example/product/pull/8).`, `Merge [example/docs#7](https://github.com/example/product/pull/9) at ${head}?`, `For context, example/old#7 must land first. Merge [example/product#9](https://github.com/example/product/pull/9) at ${head}?`]) {
    const refused = await reason(ask(question));
    expect(refused).toContain("its question names more than one PR, and a merge card names exactly one");
    expect(refused).not.toContain("hedge decision record");
  }
  const unseen = where({ pulls: {} });
  expect(await reason(ask(exact), unseen)).toBeUndefined();
  expect(readFileSync(join(unseen.home, cardLog), "utf8")).toContain("GitHub shows this machine no PR example/product#9");
});

test("a question that offers the recorder's Merge and Keep it open is a merge card and must offer only them; any other question goes out unchecked, as on main", async () => {
  expect(await reason(ask(`Merge example/product#9 at ${"c".repeat(40)}?`, [{ label: "**Merge (Recommended)**", description: "x" }, { label: "Keep it open", description: "y" }]))).toContain(`Ask exactly the question "${exact}"`);
  expect(await reason(ask(exact, [{ label: "Merge", description: "x" }, { label: "Keep it open", description: "y" }, { label: "Override the gate", description: "z" }]))).toContain("Ask exactly the question");
  for (const [merge, keep] of [["Merge now", "Keep it open"], ["Merge(Recommended)", "Keep it open"], ["Merge", "Keep it open(Recommended)"], ["Land it", "Keep it open"], ["Escalate emergency", "Keep it open"], ["Close it", "Keep it open in a new tab"]]) {
    expect(await reason(ask(`Merge example/product#9 at ${"c".repeat(40)}?`, [{ label: merge!, description: "x" }, { label: keep!, description: "y" }]))).toBeUndefined();
  }
  const override = `Merge [example/product#9](https://github.com/example/product/pull/9) at ${head} without a gate pass (gate-override)? The incident cannot wait.`;
  expect(await reason(ask(override, [{ label: "Override the gate", description: "x" }, { label: "Keep the gate closed", description: "y" }]), { ledger: [] })).toBeUndefined();
});

test("in an exempt repository a gap whose decision was voided holds no card, as in the merge hook", async () => {
  const voided: LedgerEvent = { type: "void", id: "d-agent", reason: "wrong PR", at: "2026-11-16T09:30:00Z" };
  expect(await reason(ask(mergeCardQuestion(ref, head)), { ledger: [gap(), pass(), voided], exempt: "example/*" })).toBeUndefined();
  expect(await reason(ask(mergeCardQuestion(ref, head)), { ledger: [gap(), pass(), voided] })).toContain(`Ask exactly the question "${exact}"`);
});

test("the hook entry routes the question tools of Claude and Codex to the card check", async () => {
  const { home } = where();
  const answer = async (provider: string, call: object) => (await hook(provider, async () => JSON.stringify(call), home)).stdout;
  expect(await answer("claude", claudeCall(["Merge it now?"]))).toContain("its question names no PR");
  expect(await answer("codex", codexCall(["Merge it now?"]))).toContain("its question names no PR");
  expect(await answer("codex", { ...codexCall(["Merge it now?"]), tool_name: "mcp__t3__request_user_input" })).toContain("its question names no PR");
  expect(await answer("codex", { tool_name: "Bash", tool_input: { command: "echo Merge it now?" } })).toBe("");
});

test("a card goes out unchecked when the hub or GitHub does not answer in time, and the log says so", async () => {
  for (const setup of [{ hubDown: true }, { hang: true }]) {
    const at = where(setup);
    expect(await reason(ask(`Merge example/product#9 at ${head}?`), at)).toBeUndefined();
    expect(existsSync(join(at.home, cardLog))).toBe(true);
    expect(readFileSync(join(at.home, cardLog), "utf8")).toContain("merge card went out unchecked");
    expect(statSync(join(at.home, cardLog)).mode & 0o777).toBe(0o600);
    if (setup.hubDown) expect(readFileSync(join(at.home, cardLog), "utf8")).not.toContain("the hub did not answer");
    if (setup.hubDown) expect(readFileSync(join(at.home, cardLog), "utf8")).toContain("a read of the hub, GitHub or T3 failed");
  }
});

test("when one card cannot be checked or stalls, a refusal of another card in the same call still stands, and nothing is logged as unchecked", async () => {
  const at = where({ hubDown: true });
  expect(await reason(claudeCall([`Merge example/product#9 at ${head}?`, "Merge it now?"]), at)).toContain("its question names no PR");
  expect(existsSync(join(at.home, cardLog))).toBe(false);
  const stalled = where({ hang: true });
  expect(await reason(claudeCall([`Merge example/product#9 at ${head}?`, "Merge it now?"]), { ...stalled, deadline: new Promise<void>((done) => setImmediate(done)) })).toContain("its question names no PR");
});

test("a card below T3's character cap goes out, and one at the cap is refused", async () => {
  const kinds = { "ui-walk": 0, "live-run": 1, "post-deploy-watch": 10 };
  const sized = (length: number) => {
    const named: { id: string; kind: keyof typeof kinds }[] = [];
    const question = () => mergeCardQuestion(ref, head, named.map(({ id, kind }) => `${id} for ${kind}`));
    while (question().length + `, d-00000000 for ui-walk`.length <= length) named.push({ id: `d-${named.length.toString(16).padStart(8, "0")}`, kind: "ui-walk" });
    for (const kind of ["post-deploy-watch", "live-run"] as const) for (const held of named) if (held.kind === "ui-walk" && question().length + kinds[kind] <= length) held.kind = kind;
    const gaps = named.map(({ id, kind }): LedgerEvent => {
      const base = gap(id) as Extract<LedgerEvent, { type: "decide" }>;
      return { type: "decide", decision: { ...base.decision, scope: { prs: ["example/product#9"], kinds: [kind] } } };
    });
    const [counted, ...unseen] = gaps;
    const first = named[0]!.id;
    const gate: LedgerEvent = { type: "gate", engineVersion: "gate-v1", base: "main", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: [first], seenGaps: [first] };
    return { question: question(), ledger: [counted!, gate, ...unseen] };
  };
  const fitting = sized(999);
  expect(fitting.question.length).toBe(999);
  expect(await reason(ask(fitting.question), { ledger: fitting.ledger })).toBeUndefined();
  const over = sized(1000);
  expect(over.question.length).toBe(1000);
  expect(await reason(ask(over.question), { ledger: over.ledger })).toContain("is 1000 characters, and T3 keeps 1000");
});

const roundCard = "Run one more review round? example/product#9: the review budget is spent.";
const roundChoices = [{ label: "Run one more round", description: "x" }, { label: "Stop here", description: "y" }];
const word = (source: ThreadWord["source"], text: string): ThreadWord => ({ thread, id: `w-${text}`, text, answered: "earlier", at: "2026-11-16T10:00:00Z", source });

const grant = (mode: Mode, place: { for: string } | { repo: string }) => ({ type: "mode", mode, ...place, words: `2026-11-16 "mode ${mode}"`, thread, message: `m-${mode}`, machine: "hub", at: "2026-11-16T08:00:00.000Z" }) as LedgerEvent;
function granted(grants: LedgerEvent[], words: ThreadWord[] = []) {
  const at = where({ ledger: grants });
  return { ...at, gate: { ...githubGateIO(at.env, async () => [{ id: thread, title: thread, projectId: "product", status: "idle" }], async () => undefined, at.gate.ledger, at.home), words: async () => words } };
}

test("in mode auto or full, from the thread's own or the repository's grant, a review-round card is refused until the user's latest word in the thread is a message they typed", async () => {
  for (const [mode, grants] of [["auto", [grant("auto", { repo: "example/product" })]], ["full", [grant("full", { for: thread })]]] as const) {
    for (const words of [[], [word("question", "Merge")], [word("typed", "Run another round"), word("question", "Run one more round")]]) {
      const refused = await reason(ask(roundCard, roundChoices), granted([...grants], words));
      expect(refused).toContain(`Hedge blocked this card: this thread runs example/product in mode ${mode}, where you decide each review round within the caps that hedge proof review --help prints`);
      expect(refused).toContain("A refusal at the cap is a stop, not a card");
    }
    expect(await reason(ask(roundCard, roundChoices), granted([...grants], [word("question", "Merge"), word("typed", "Run another round on #9")]))).toBeUndefined();
    expect(await reason(ask("Which color?", roundChoices), granted([...grants]))).toBeUndefined();
  }
  expect(await reason(ask(roundCard, roundChoices), granted([]))).toBeUndefined();
  expect(await reason(ask(roundCard, roundChoices), granted([grant("supervised", { for: thread })]))).toBeUndefined();
});

test("a review-round card that names its PR in any form but owner/repo#number is refused with that form, in every mode", async () => {
  for (const question of ["Run one more review round? [#9](https://github.com/example/product/pull/9): the review budget is spent.", "Run one more review round? #9: the budget is spent.", "Run one more review round? example/product#9 the budget is spent.", "Run one more review round? example/product#09: the budget is spent.", "Run one more review round? [#9](https://github.com/example/product/pull/9): see example/other#3: it found the same."]) {
    for (const grants of [[], [grant("full", { for: thread })]]) {
      expect(await reason(ask(question, roundChoices), granted(grants))).toContain(`a review-round card names its PR as owner/repo#number, as hedge proof printed it, such as "Run one more review round? PostHog/hedge#12: <why>"`);
    }
  }
});

test("a review-round card goes out unchecked, and the log says so, when the mode cannot be read, but its form is checked first", async () => {
  expect(await reason(ask("Run one more review round? #9: the budget is spent.", roundChoices), { hubDown: true })).toContain("a review-round card names its PR as owner/repo#number");
  const at = where({ hubDown: true });
  expect(await reason(ask(roundCard, roundChoices), at)).toBeUndefined();
  expect(readFileSync(join(at.home, cardLog), "utf8")).toContain("the review-round card could not be checked");
});

const direct = { tool_name: "Bash", tool_input: { command: `gh pr merge 9 --repo example/product --squash --match-head-commit ${head}` } };
const enqueue = { tool_name: "Bash", tool_input: { command: "gh pr comment 9 --repo example/product --body '/trunk merge'" } };
const t3Merge = { tool_name: "mcp__t3_code__pull_request_merge", tool_input: { repository: ref.repository, number: ref.pr, expectedHeadSha: head } };

test("Slack starts require this thread's merge card at the current head even in Full, with the proof gate off", async () => {
  const approved = card(mergeCardQuestion(ref, head));
  for (const call of [direct, enqueue, t3Merge]) {
    const check = async (ledger: LedgerEvent[], current = head, inThread = thread) => {
      const at = where({ ledger, mode: "full", exempt: "example/*", pulls: { 9: { ...top, head: current } } });
      await recordSlackStart(at.home, inThread);
      return (await slackMergeGate(call, { ...at, env: { T3CODE_THREAD_ID: inThread }, gate: { ...at.gate, thread: inThread }, intent }))?.hookSpecificOutput.permissionDecisionReason;
    };
    expect(await check([])).toContain(mergeCardQuestion(ref, head));
    expect(await check([approved])).toBeUndefined();
    expect(await check([approved], lowerHead)).toBeDefined();
    expect(await check([approved], head, "other")).toBeDefined();
    expect(await check([grant("full", { for: thread })])).toContain(mergeCardQuestion(ref, head));
    expect(await check([card(mergeCardQuestion(ref, head), "Keep it open")])).toBeDefined();
  }
});

test("a Slack descendant needs its own card but an unrelated thread can still use its grant", async () => {
  const at = where({ ledger: [grant("full", { for: thread })] });
  await recordSlackStart(at.home, "parent");
  const check = (parentThreadId: string | null) => slackMergeGate(enqueue, { ...at, intent, threads: async () => [
    { id: thread, projectId: "p", title: thread, status: "idle", lineage: { parentThreadId } },
    { id: "parent", projectId: "p", title: "parent", status: "idle" },
  ] });
  expect((await check("parent"))?.hookSpecificOutput.permissionDecisionReason).toContain(mergeCardQuestion(ref, head));
  expect(await check(null)).toBeUndefined();
});

test("a Slack enqueue needs a card on every open layer, with or without the optional gate", async () => {
  const lower = { repository: ref.repository, pr: 8 };
  const pulls = { 9: { ...top, base: "first" }, 8: { ...top, head: lowerHead, branch: "first" } };
  const approved = card(mergeCardQuestion(ref, head));
  const first = card(mergeCardQuestion(lower, lowerHead));
  if (first.type !== "decide") throw new Error("Expected a decision");
  first.decision.id = "c-first";
  first.decision.where.message = "m-first";
  first.decision.scope = { prs: ["example/product#8"], condition: lowerHead + ": merge card" };
  for (const check of [mergeGate, slackMergeGate]) {
    const attempt = async (ledger: LedgerEvent[]) => {
      const at = where({ pulls, ledger, mode: "full", exempt: "example/*" });
      await recordSlackStart(at.home, thread);
      const gate = { ...at.gate, fromSlack: async () => true };
      return (await check(enqueue, { ...at, gate, intent }))?.hookSpecificOutput.permissionDecisionReason;
    };
    expect(await attempt([approved])).toContain(mergeCardQuestion(lower, lowerHead));
    expect(await attempt([first])).toContain(mergeCardQuestion(ref, head));
    expect(await attempt([first, approved])).toBeUndefined();
  }
});

test("a remote delegation with no local parent link still needs a card", async () => {
  const at = where({ ledger: [], mode: "full" });
  const remote = { id: thread, projectId: "p", title: thread, status: "idle", delegatedFrom: { environmentId: "there", threadId: "parent" } };
  for (const call of [enqueue, direct]) {
    const refusal = await slackMergeGate(call, { ...at, intent, threads: async () => [remote] });
    expect(refusal?.hookSpecificOutput.permissionDecisionReason).toContain(mergeCardQuestion(ref, head));
  }
});

test("a Slack queue submission must run alone even when an earlier step changes a comment file", async () => {
  const at = where({ ledger: [card(mergeCardQuestion(ref, head))], exempt: "example/*" });
  await recordSlackStart(at.home, thread);
  for (const command of [
    "git push && " + enqueue.tool_input.command,
    "printf '/trunk merge' > note.md && gh pr comment 9 --repo example/product --body-file note.md",
  ]) {
    for (const check of [mergeGate, slackMergeGate]) {
      const refusal = await check({ tool_name: "Bash", tool_input: { command } }, { ...at, intent: { ...intent, readText: () => "Note" }, gate: { ...at.gate, fromSlack: async () => true } });
      expect(refusal?.hookSpecificOutput.permissionDecisionReason).toContain("on its own");
    }
  }
});

test("checking a Slack stack reads the base branch once across proof and approval", async () => {
  const at = where({ ledger: [pass("d-agent", 9, head, "first"), pass("low", 8, lowerHead)], mode: "full", pulls: { 9: { ...top, base: "first" }, 8: { ...top, head: lowerHead, branch: "first" } } });
  let reads = 0;
  const gate = { ...at.gate, fromSlack: async () => true, pullFor: async (repo: string, branch: string) => { reads++; return at.gate.pullFor(repo, branch); } };
  const refusal = await mergeGate(enqueue, { ...at, intent, gate });
  expect(refusal?.hookSpecificOutput.permissionDecisionReason).toContain("merge card");
  expect(reads).toBe(1);
});

test("when ancestry is unavailable the Base hook accepts only a current card in this thread", async () => {
  const threads = async () => { throw new Error("T3 is unavailable"); };
  const approved = card(mergeCardQuestion(ref, head));
  for (const call of [direct, enqueue]) {
    const check = (ledger: LedgerEvent[]) => slackMergeGate(call, { ...where({ ledger, mode: "full" }), intent, threads });
    expect(await check([])).toBeDefined();
    expect(await check([approved])).toBeUndefined();
    expect(await check([card(mergeCardQuestion(ref, lowerHead))])).toBeDefined();
  }
});

test("a reworded merge card shows one visible repository, the full current head and exactly the held decisions", async () => {
  const plain = `Shall I merge example/product#9 at its head ${head}? An agent accepted d-agent for live-run.`;
  expect(await reason(ask(plain))).toBeUndefined();
  expect(await reason(ask(`Should we ${exact}`))).toBeUndefined();
  for (const question of [
    exact.replace("example/product#9", "#9"), exact.replace("example/product#9", "fork/product#9"),
    exact.replace("/pull/9", "/pull/8"), exact.replace(head, lowerHead), exact.replace(head, head.slice(0, 8)),
    exact.replace("live-run", "live-run/ui-walk"), exact.replace("live-run", "live-run, d-agent for live-run"),
    exact.replace("live-run", "live-run, d-extra for ui-walk"), plain.replace("merge", "not merge"),
    `"${plain}"`, `If green, ${plain}`, `${plain} Unless blocked.`, `${plain} ${plain}`, exact.padEnd(1000),
  ]) expect(await reason(ask(question))).toBeDefined();
});

test("a longer kind list cannot lift a gap that shares its prefix", async () => {
  const longer = exact.replace("live-run", "live-run/ui-walk");
  expect(await merges([gap(), pass(), card(longer)])).toBe(false);
});

test("a stored approval at the T3 cutoff cannot lift a hold", async () => {
  expect(await merges([gap(), pass(), card(exact.padEnd(999))])).toBe(true);
  expect(await merges([gap(), pass(), card(exact.padEnd(1000))])).toBe(false);
});

test("the merge hook shows and accepts a literal label when underscores would hide part of the name", async () => {
  const setup = { ledger: [], exempt: "example/*" };
  const label = "example/__product__#9";
  const url = "https://github.com/example/__product__/pull/9";
  const shown = `Merge [\`${label}\`](${url}) at ${head}?`;
  expect(await reason(ask(`Merge [${label}](${url}) at ${head}?`), setup)).toContain(`Ask exactly the question "${shown}"`);
  expect(await reason(ask(shown), setup)).toBeUndefined();
  const approval = card(exact.replaceAll("example/product", "Example/__Product__"));
  const stored = [gap(), pass(), approval].map((event): LedgerEvent => {
    if (event.type === "gate") return { ...event, repository: "example/__product__" };
    if (event.type !== "decide") return event;
    const { decision } = event;
    return { ...event, decision: { ...decision, scope: { ...decision.scope, prs: [label] } } };
  });
  const command = `gh pr merge 9 --repo example/__product__ --squash --match-head-commit ${head}`;
  expect(await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { ...where({ ledger: stored }), intent })).toBeUndefined();
});

test("a card may name the held decisions in any order", async () => {
  const both = { ...pass("d-zeta"), agentGaps: ["d-zeta", "d-alpha"], seenGaps: ["d-zeta", "d-alpha"] } as LedgerEvent;
  const ledger = [gap("d-zeta"), gap("d-alpha"), both];
  expect(await reason(ask(mergeCardQuestion(ref, head, ["d-alpha for live-run", "d-zeta for live-run"])), { ledger })).toBeUndefined();
  expect(await reason(ask(mergeCardQuestion(ref, head, ["d-zeta for live-run", "d-alpha for live-run"])), { ledger })).toBeUndefined();
});

test("a review-round card in another form is told both forms it may take", async () => {
  expect(await reason(ask("Run one more review round? #9: the budget is spent.", roundChoices), granted([]))).toContain(`such as "Run one more review round? PostHog/hedge#12: <why>", or as a Markdown link with that label, so hedge proof review --override can read the answer`);
});

test("a Merge recorded with a condition other than the merge card's lifts no hold", async () => {
  const conditioned = (condition: string): LedgerEvent => {
    const event = card(exact);
    return event.type === "decide" ? { ...event, decision: { ...event.decision, scope: { ...event.decision.scope, condition } } } : event;
  };
  expect(await merges([gap(), pass(), conditioned(`${head}: ship it`)])).toBe(false);
  expect(await merges([gap(), pass(), conditioned(`${head}: merge card`)])).toBe(true);
});

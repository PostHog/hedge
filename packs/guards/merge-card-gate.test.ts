import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeCardQuestion, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import type { Mode } from "../pull-requests/lib/mode.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { cardLog, mergeCardGate, mergeGate } from "./hooks/merge-gate.ts";
import type { GateIO, IntentIO, Pull } from "./lib/merge-gate.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const head = "a".repeat(40);
const lowerHead = "b".repeat(40);
const thread = "lane";
const ref = { repository: "example/product", pr: 9 };
const exact = mergeCardQuestion(ref, head, ["d-agent for live-run"]);
const options = [{ label: "Merge", description: "Merge it" }, { label: "Keep it open", description: "Hold it" }];

const gap = (id = "d-agent", pr = 9): LedgerEvent => ({ type: "decide", decision: { id, at: "2026-11-16T08:00:00Z", class: "proof-gap", mark: "🤖", question: `Accept the live-run gap? example/product#${pr}: no sandbox`, answer: "Accept the gap", rejected: "Keep the gap open", reason: "x", scope: { prs: [`example/product#${pr}`], kinds: ["live-run"] }, effect: "accept", where: { thread, machine: "hub" } } });
const pass = (id = "d-agent", pr = 9, commit = head): LedgerEvent => ({ type: "gate", repository: "example/product", pr, commit, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: [id], seenGaps: [id] });
const card = (question: string, answer = "Merge"): LedgerEvent => ({ type: "decide", decision: { id: "c-card", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question, answer, scope: { prs: ["example/product#9"], condition: `${head}: merge card` }, where: { thread, message: "m-card", machine: "hub" } } });

type Setup = { ledger?: LedgerEvent[]; pulls?: Record<number, Pull>; mode?: Mode; hubDown?: boolean; hang?: boolean; exempt?: string };
const top: Pull = { head, base: "main", defaultBranch: "main", open: true };

function where(setup: Setup = {}) {
  const home = temp.make("merge-card-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "the user", "guards.merge-gate-exempt": setup.exempt ?? "" }));
  const pulls = setup.pulls ?? { 9: top };
  const never = new Promise<never>(() => {});
  const gate: GateIO = {
    pull: async (_repository, pr) => setup.hang ? never : pulls[pr],
    pullFor: async (_repository, branch) => Number(Object.entries(pulls).find(([, pull]) => pull.branch === branch)?.[0]) || undefined,
    isIssue: async () => false,
    ledger: async () => { if (setup.hubDown) throw new Error("the hub did not answer"); return setup.ledger ?? [gap(), pass()]; },
    mode: async () => setup.mode ?? "auto",
    thread,
  };
  return { home, env: { T3CODE_THREAD_ID: thread }, gate, deadline: setup.hang ? Promise.resolve() : undefined };
}

const ask = (question: string, choices = options, tool = "AskUserQuestion", extra: Record<string, unknown> = {}) => ({ tool_name: tool, tool_input: { questions: [{ question, header: "Merge", options: choices, multiSelect: false, ...extra }] } });
const reason = async (call: ReturnType<typeof ask>, setup?: Setup | ReturnType<typeof where>) => {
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

test("a card with the right words but other choices, several choices, or multi-select is refused", async () => {
  expect(await reason(ask(exact, [{ label: "Merge", description: "x" }, { label: "Keep it open", description: "y" }, { label: "Later", description: "z" }]))).toContain("Ask exactly the question");
  expect(await reason(ask(exact, options, "AskUserQuestion", { multiSelect: true }))).toContain("Ask exactly the question");
  expect(await reason(ask(`${exact}${" ".repeat(1000)}`))).toContain("Ask exactly the question");
  expect(await reason(ask(exact, [{ label: "Yes", description: "x" }, { label: "No", description: "y" }]))).toContain("Ask exactly the question");
});

test("a card that names no PR is refused with the template, and other questions go out", async () => {
  expect(await reason(ask("Merge it now?"))).toContain("its question names no PR");
  expect(await reason(ask("Merge or rebase the branch?", [{ label: "Merge", description: "x" }, { label: "Rebase", description: "y" }]))).toBeUndefined();
  expect(await reason(ask("Which color?", [{ label: "Red", description: "x" }, { label: "Blue", description: "y" }]))).toBeUndefined();
  expect(await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: {} }, where())).toBeUndefined();
});

test("each question in the call is checked, so a second card in the wrong words is refused", async () => {
  const call = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }, { question: `Merge example/product#9 at ${head}?`, options }] } };
  expect(await reason(call as ReturnType<typeof ask>)).toContain(`Ask exactly the question "${exact}"`);
});

test("before a gate pass at the head the card is refused, and says to run the gate, since the held decisions are not known yet", async () => {
  expect(await reason(ask(exact), { ledger: [gap()] })).toContain("`hedge proof gate --repo example/product --pr 9 --commit");
  expect(await reason(ask(mergeCardQuestion(ref, head)), { ledger: [], exempt: "example/*" })).toBeUndefined();
});

test("a card names only what the hook still holds: nothing in mode full, and not a gap an earlier card in this thread lifted", async () => {
  expect(await reason(ask(mergeCardQuestion(ref, head)), { mode: "full" })).toBeUndefined();
  const both: LedgerEvent = { type: "gate", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: ["d-agent", "d-other"], seenGaps: ["d-agent", "d-other"] };
  const first = card(exact);
  expect(await reason(ask(mergeCardQuestion(ref, head, ["d-other for live-run"])), { ledger: [gap(), gap("d-other"), both, first] })).toBeUndefined();
});

test("on a stack, the refusal names each lower layer that holds a gap and needs its own card", async () => {
  const pulls = { 9: { ...top, base: "lower" }, 8: { head: lowerHead, base: "main", defaultBranch: "main", open: true, branch: "lower" } };
  const refused = await reason(ask(`Merge example/product#9 at ${head}?`), { pulls, ledger: [gap(), pass(), gap("d-low", 8), pass("d-low", 8, lowerHead)] });
  expect(refused).toContain("Each lower layer that holds a gap needs its own card: example/product#8 at bbbbbbbbbbbb (🤖 d-low for live-run)");
});

test("a card goes out unchecked when the hub or GitHub does not answer in time, and the log says so", async () => {
  for (const setup of [{ hubDown: true }, { hang: true }]) {
    const at = where(setup);
    expect(await reason(ask(`Merge example/product#9 at ${head}?`), at)).toBeUndefined();
    expect(existsSync(join(at.home, cardLog))).toBe(true);
    expect(readFileSync(join(at.home, cardLog), "utf8")).toContain("merge card went out unchecked");
  }
});

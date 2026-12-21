import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateEngineVersion, ledgerPath, localLedger, mergeCardQuestion, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { githubGateIO } from "../pull-requests/lib/merge-card-question.ts";
import type { Mode } from "../pull-requests/lib/mode.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { recordSlackStart } from "../base/lib/slack-started.ts";
import { cardLog, hook, mergeCardGate, mergeGate, slackMergeGate } from "./hooks/merge-gate.ts";
import type { GateIO, IntentIO, Pull } from "./lib/merge-gate.ts";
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
const pass = (id = "d-agent", pr = 9, commit = head, base = "main"): LedgerEvent => ({ type: "gate", engineVersion: gateEngineVersion, base, repository: "example/product", pr, commit, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: [id], seenGaps: [id] });
const card = (question: string, answer = "Merge"): LedgerEvent => ({ type: "decide", decision: { id: "c-card", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question, answer, scope: { prs: ["example/product#9"], condition: `${head}: merge card` }, where: { thread, message: "m-card", machine: "hub" } } });

type Setup = { ledger?: LedgerEvent[]; pulls?: Record<number, Pull>; mode?: Mode; hubDown?: boolean; hang?: boolean; exempt?: string; words?: ThreadWord[] };
const top: Pull = { head, base: "main", defaultBranch: "main", open: true };

function where(setup: Setup = {}) {
  const home = temp.make("merge-card-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "the user", "guards.merge-gate-exempt": setup.exempt ?? "" }));
  const written = setup.ledger ?? [gap(), pass()];
  writeFileSync(ledgerPath(home), written.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const pulls = setup.pulls ?? { 9: top };
  const never = new Promise<never>(() => {});
  const gate: GateIO = {
    pull: async (_repository, pr) => setup.hang ? never : pulls[pr],
    pullFor: async (_repository, branch) => Number(Object.entries(pulls).find(([, pull]) => pull.branch === branch)?.[0]) || undefined,
    isIssue: async () => false,
    ledger: async () => { if (setup.hubDown) throw new Error("the hub did not answer"); const read = await localLedger(home).read(); expect(read).toEqual(written); return read; },
    mode: async () => setup.mode ?? "auto",
    words: async () => setup.words ?? [],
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
  expect(await reason(call as ReturnType<typeof ask>)).toContain(`Ask exactly the question "${exact}"`);
});

test("before a gate pass at the head the card is refused, and says to run the gate, since the held decisions are not known yet", async () => {
  expect(await reason(ask(exact), { ledger: [gap()] })).toContain("`hedge proof gate --repo example/product --pr 9 --commit");
  expect(await reason(ask(mergeCardQuestion(ref, head)), { ledger: [], exempt: "example/*" })).toBeUndefined();
});

test("a card names only what the hook still holds: nothing in mode full, and not a gap an earlier card in this thread lifted", async () => {
  expect(await reason(ask(mergeCardQuestion(ref, head)), { mode: "full" })).toBeUndefined();
  const both: LedgerEvent = { type: "gate", engineVersion: gateEngineVersion, base: "main", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: ["d-agent", "d-other"], seenGaps: ["d-agent", "d-other"] };
  const first = card(exact);
  expect(await reason(ask(mergeCardQuestion(ref, head, ["d-other for live-run"])), { ledger: [gap(), gap("d-other"), both, first] })).toBeUndefined();
});

const lowerExact = mergeCardQuestion({ repository: "example/product", pr: 8 }, lowerHead, ["d-low for live-run"]);
const stacked = { pulls: { 9: { ...top, base: "lower" }, 8: { head: lowerHead, base: "main", defaultBranch: "main", open: true, branch: "lower" } }, ledger: [gap(), pass("d-agent", 9, head, "lower"), gap("d-low", 8), pass("d-low", 8, lowerHead)] };
const claudeCall = (questions: string[]) => ({ tool_name: "AskUserQuestion", tool_input: { questions: questions.map((question, at) => ({ question, header: `Merge ${at + 1}`, options, multiSelect: false })) } });
const codexCall = (questions: string[]) => ({ tool_name: "request_user_input", tool_input: { questions: questions.map((question, at) => ({ id: `merge_${at + 1}`, header: "Merge", question, options })) } });

test("on a stack, a card goes out only once each lower layer that holds a gap has its own card recorded", async () => {
  const lowerCard = `ask "${lowerExact}" and record it with \`hedge decision record --mark 👤 --class merge --pr example/product#8 --condition '${lowerHead}: merge card'\``;
  expect(await reason(ask(`Merge example/product#9 at ${head}?`), stacked)).toContain(`Each lower layer that holds a gap needs its own card, asked alone and recorded before this one: ${lowerCard}`);
  expect(await reason(ask(exact), stacked)).toContain(`the card for example/product#9 is right, but the merge hook also holds a lower layer`);
  expect(await reason(claudeCall([exact, lowerExact]) as ReturnType<typeof ask>, stacked)).toContain("asked alone and recorded before this one");
  expect(await reason(ask(lowerExact), stacked)).toBeUndefined();
  const lowerMerged: LedgerEvent = { type: "decide", decision: { id: "c-low", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question: lowerExact, answer: "Merge", scope: { prs: ["example/product#8"], condition: `${lowerHead}: merge card` }, where: { thread, message: "m-low", machine: "hub" } } };
  expect(await reason(ask(exact), { ...stacked, ledger: [...stacked.ledger, lowerMerged] })).toBeUndefined();
  const lowerKept: LedgerEvent = { type: "decide", decision: { id: "c-keep", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤", question: lowerExact, answer: "Keep it open", scope: { prs: ["example/product#8"], condition: `${lowerHead}: merge card` }, where: { thread, message: "m-keep", machine: "hub" } } };
  const kept = await reason(ask(exact), { ...stacked, ledger: [...stacked.ledger, lowerKept] });
  expect(kept).toContain(`example/product#8 is held by the user's "Keep it open" (c-keep): ask the user what should change before you ask its card again`);
  expect(kept).not.toContain(lowerExact);
  const bottomHead = "d".repeat(40);
  const three = { pulls: { ...stacked.pulls, 8: { ...stacked.pulls[8], base: "bottom" }, 7: { head: bottomHead, base: "main", defaultBranch: "main", open: true, branch: "bottom" } }, ledger: [gap(), pass("d-agent", 9, head, "lower"), gap("d-low", 8), pass("d-low", 8, lowerHead, "bottom"), gap("d-bottom", 7), pass("d-bottom", 7, bottomHead)] };
  const order = (await reason(ask(exact), three))!;
  expect(order.indexOf("example/product#7")).toBeLessThan(order.indexOf("example/product#8"));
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
  const home = temp.make("merge-card-hook-");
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
  expect(await reason(claudeCall([`Merge example/product#9 at ${head}?`, "Merge it now?"]) as ReturnType<typeof ask>, at)).toContain("its question names no PR");
  expect(existsSync(join(at.home, cardLog))).toBe(false);
  const stalled = where({ hang: true });
  expect(await reason(claudeCall([`Merge example/product#9 at ${head}?`, "Merge it now?"]) as ReturnType<typeof ask>, { ...stalled, deadline: new Promise<void>((done) => setImmediate(done)) })).toContain("its question names no PR");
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
    const gate: LedgerEvent = { type: "gate", engineVersion: gateEngineVersion, base: "main", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box-2", at: "2026-11-16T09:00:00Z", agentGaps: [first], seenGaps: [first] };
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

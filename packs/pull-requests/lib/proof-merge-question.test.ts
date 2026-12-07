import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { mergeCardGate } from "../../guards/hooks/merge-gate.ts";
import { ledgerPath, mergeCardQuestion, type LedgerEvent } from "./decision-ledger.ts";
import { checkout, cleanFixtures, graded, inMode, inRepoMode, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const ref = { repository: "example/product", pr: 42 };
const lower = { repository: "example/product", pr: 41 };
const lowerHead = "a".repeat(40);
const reason = "No production read access";

async function passing(pr: Checkout) {
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
}

async function withoutGaps() {
  const pr = await checkout();
  await passing(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  return { pr, head: await pr.git("rev-parse", "HEAD") };
}

async function withHeldGap() {
  const pr = await checkout();
  inRepoMode(pr.home, "auto");
  await passing(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason);
  const decided = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", `Accept the prod-shape gap? example/product#42: ${reason}`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  const id = /\[(d-[0-9a-f]+)\]/.exec(decided.output)![1]!;
  return { pr, id, head: await pr.git("rev-parse", "HEAD") };
}

const afterCard = (output: string) => {
  const lines = output.split("\n");
  return lines.slice(lines.findIndex((line) => line.startsWith("merge card:")) + 1, -1);
};

const lastDecision = (pr: Checkout) => readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "decide");

const keepOpen = async (pr: Checkout, at: { repository: string; pr: number }, head: string, question: string) => {
  pr.choose("Keep it open", question);
  expect((await pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", `${at.repository}#${at.pr}`, "--condition", `${head}: merge card`)).code).toBe(0);
  const decided = lastDecision(pr);
  return decided?.type === "decide" ? decided.decision.id : undefined;
};

const lowerGatePass = (pr: Checkout, agentGaps: string[], onEnd: boolean) =>
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify({ type: "gate", repository: lower.repository, pr: lower.pr, commit: lowerHead, passed: true, machine: "box", at: "2026-10-25T11:00:00Z", landed: false, ...onEnd ? { onEnd: true } : {}, agentGaps, seenGaps: [] })}\n`);

const stackOnLower = async (pr: Checkout) => {
  await pr.git("update-ref", "refs/remotes/origin/topic", "refs/remotes/origin/main");
  pr.pullRequestState({ base: "topic" });
  pr.stackedOn(lower.pr, "topic", lowerHead);
};

test("a gate pass that holds a gap the agent accepted prints, right after the merge card line, the exact question the merge card hook takes", async () => {
  const { pr, id, head } = await withHeldGap();
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  const exact = mergeCardQuestion(ref, head, [`${id} for prod-shape`]);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${exact}`]);
  const where = { home: pr.home, env: { HEDGE_SETTINGS: pr.env.HEDGE_SETTINGS!, T3CODE_THREAD_ID: "thread-1" }, threads: () => pr.t3.threads(), github: { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined } };
  const card = (question: string) => mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question, header: "Merge", options: [{ label: "Merge" }, { label: "Keep it open" }], multiSelect: false }] } }, where);
  expect(await card(exact)).toBeUndefined();
  expect(await card(mergeCardQuestion(ref, head))).toBeDefined();
});

test("in mode supervised a gate pass prints the bare merge question, since every merge waits for the person's word", async () => {
  const { pr, head } = await withoutGaps();
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
});

test("the person's Keep it open on the PR still prints the exact merge question, with the hold it must lift, in mode full too", async () => {
  const { pr, head } = await withoutGaps();
  inMode(pr, "full");
  const hold = await keepOpen(pr, ref, head, mergeCardQuestion(ref, head));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([
    `merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`,
    `merge hold: "Keep it open" holds example/product#42 (${hold}): only a newer "Merge" answer to this exact card, asked in this thread, lifts it, in mode full too`,
  ]);
});

test("a thread granted mode full itself prints no merge question", async () => {
  const { pr } = await withoutGaps();
  inMode(pr, "full");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output).toContain("merge card:");
  expect(gate.output).not.toContain("merge question");
});

test("a dream PR under an inherited mode full still prints the merge question, and a plain PR under it prints none", async () => {
  const { pr, head } = await withoutGaps();
  pr.env.T3CODE_THREAD_ID = "conductor";
  inMode(pr, "full");
  pr.env.T3CODE_THREAD_ID = "thread-1";
  pr.t3.threads = async () => [{ id: "conductor", title: "conductor", projectId: "product", status: "idle" }, { id: "thread-1", title: "thread-1", projectId: "product", status: "idle", lineage: { parentThreadId: "conductor" } }];
  pr.pullRequestState({ headRef: "dream/nightly-notes" });
  const dream = await pr.hedge("gate");
  expect(dream.code).toBe(0);
  expect(afterCard(dream.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
  pr.pullRequestState({ headRef: "feature" });
  const plain = await pr.hedge("gate");
  expect(plain.code).toBe(0);
  expect(plain.output).not.toContain("merge question");
});

test("a stacked PR whose lower layer holds a gap says to ask and record the lower card first, or to resolve its Keep it open", async () => {
  const { pr, id, head } = await withHeldGap();
  await stackOnLower(pr);
  lowerGatePass(pr, ["d-0a1b2c3d"], true);
  const lowerExact = mergeCardQuestion(lower, lowerHead, ["d-0a1b2c3d"]);
  const top = `merge question (thread thread-1): ${mergeCardQuestion(ref, head, [`${id} for prod-shape`])}`;
  const first = (step: string) => `merge question: first ask the card of each lower layer that holds a gap, alone, and record its answer before you ask this one: ${step}`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([first(`ask "${lowerExact}" and record it with \`hedge decision record --mark 👤 --class merge --pr example/product#41 --condition '${lowerHead}: merge card'\``), top]);
  const hold = await keepOpen(pr, lower, lowerHead, lowerExact);
  expect(afterCard((await pr.hedge("gate")).output)).toEqual([first(`example/product#41 is held by "Keep it open" (${hold}): ask what should change before you ask its card again`), top]);
});

test("a merge question longer than T3 keeps says why it cannot be asked yet", async () => {
  const { pr } = await withoutGaps();
  await stackOnLower(pr);
  const held = Array.from({ length: 45 }, (_, index) => `d-${String(index).padStart(20, "0")}`);
  lowerGatePass(pr, held, false);
  const tooLong = mergeCardQuestion(lower, lowerHead, held);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: cannot be asked yet: the exact question for example/product#41 is ${tooLong.length} characters, and T3 keeps 1000, so the recorded answer would not name every held decision. Clear some held decisions with a gate pass that does not rely on them, then run the gate again`]);
});

test("without T3CODE_THREAD_ID the merge question says no thread is set", async () => {
  const { pr, id, head } = await withHeldGap();
  delete pr.env.T3CODE_THREAD_ID;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (no thread: T3CODE_THREAD_ID is unset, and the merge hook refuses a merge without one): ${mergeCardQuestion(ref, head, [`${id} for prod-shape`])}`]);
});

test("a failed read after the pass is shared prints the merge question as unavailable, and the gate still passes with its pass in the ledger", async () => {
  const { pr, head } = await withHeldGap();
  await stackOnLower(pr);
  pr.pullRequestState({ number: lower.pr, unreadable: "gh: Bad Gateway (HTTP 502)" });
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual(["merge question: unavailable (gh api repos/example/product/pulls/41 failed (gh: Bad Gateway (HTTP 502)))"]);
  expect(gate.output.split("\n").at(-1)).toStartWith("gate: pass");
  const shared = readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate");
  expect(shared).toMatchObject({ repository: "example/product", pr: 42, commit: head, passed: true });
});

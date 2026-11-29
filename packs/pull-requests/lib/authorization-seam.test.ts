import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { snapshotText } from "../../base/lib/settings-snapshot.ts";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import type { LedgerEvent, ModeGrant } from "./decision-ledger.ts";
import { modeCommand } from "./mode-cli.ts";
import { modeQuestion, type Mode } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";
import { checkout, cleanFixtures, graded, settings, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const at = "2026-10-25T08:00:00.000Z";
const reason = "No production read access";
const autoDefault = JSON.stringify({ ...settings, "pull-requests.mode": "auto" });
const supervisedDefault = JSON.stringify({ ...settings, "pull-requests.mode": "supervised" });
const fullDefault = JSON.stringify({ ...settings, "pull-requests.mode": "auto", "pull-requests.repoModes": "example/product=full" });
const grant = (target: string): ModeGrant => ({ type: "mode", mode: "full", for: target, words: '2026-10-25 "mode full"', thread: target, message: `m-${target}`, machine: "box", at });
const card = (target: string): ThreadWord => ({ thread: target, id: `m-${target}`, text: "mode full", answered: modeQuestion(target), at, source: "question" });
const agentGap: LedgerEvent = { type: "decide", decision: { id: "d-agent", at, class: "proof-gap", mark: "🤖", question: "Accept the live-run gap? example/product#42: no sandbox", answer: "Accept the gap", rejected: "Keep the gap open", reason: "x", scope: { prs: ["example/product#42"], kinds: ["live-run"] }, effect: "accept", where: { thread: "thread-1", machine: "box" } } };

type Case = {
  name: string; plan?: string; snapshot?: string; session?: string; parent?: true; grants?: ModeGrant[]; cards?: Record<string, ThreadWord[] | "unreadable">; ledgerDown?: true;
  mode: Mode; holds: string[]; alone: boolean; refusal?: string; heard?: string; hook: "merges" | "held for the merge word" | "counts no pass" | "refused";
};
const cases: Case[] = [
  { name: "the thread's own grant, its card heard", grants: [grant("thread-1")], cards: { "thread-1": [card("thread-1")] }, mode: "full", holds: [], alone: true, hook: "merges" },
  { name: "a grant inherited from the thread that started it", parent: true, grants: [grant("conductor")], cards: { conductor: [card("conductor")] }, mode: "full", holds: [], alone: true, hook: "merges" },
  { name: "a grant whose card T3 cannot read", grants: [grant("thread-1")], cards: { "thread-1": "unreadable" }, mode: "auto", holds: ["card", "merge word"], alone: false, refusal: "T3 could not read that thread", hook: "counts no pass" },
  { name: "the repository's default", plan: fullDefault, mode: "full", holds: [], alone: true, hook: "merges" },
  { name: "a session older than the applied default", plan: fullDefault, session: autoDefault, mode: "auto", holds: ["merge word"], alone: true, hook: "held for the merge word" },
  { name: "the profile default of mode supervised", plan: supervisedDefault, mode: "supervised", holds: ["merge word"], alone: false, refusal: "in mode supervised the user decides every ask, so an agent records none alone", heard: "nor a pass from while the mode let the agent decide alone", hook: "counts no pass" },
  { name: "applied settings older than the profile", plan: fullDefault, snapshot: autoDefault, mode: "supervised", holds: ["settings", "merge word"], alone: false, refusal: "the profile's settings changed since the last hedge apply", hook: "refused" },
  { name: "a decision ledger it cannot reach", grants: [grant("thread-1")], cards: { "thread-1": [card("thread-1")] }, ledgerDown: true, mode: "supervised", holds: ["ledger", "merge word"], alone: false, refusal: "the decision ledger could not be read", hook: "counts no pass" },
];

async function machine(given: Case) {
  const pr = await checkout("hedge-seam-");
  const head = await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("non-critical") });
  pr.env.HEDGE_SETTINGS = given.plan ?? autoDefault;
  if (given.session) pr.env.HEDGE_SESSION_SETTINGS = given.session;
  if (given.snapshot) pr.t3.snapshot = given.snapshot;
  if (given.parent) pr.t3.threads = [{ id: "conductor", title: "conductor", projectId: "product", status: "idle" }, { id: "thread-1", title: "thread-1", projectId: "product", status: "idle", lineage: { parentThreadId: "conductor" } }];
  const words = async (thread: string) => {
    const said = given.cards?.[thread.replace(/^mcp:/, "")];
    if (said === "unreadable") throw new Error("T3 cannot read this thread");
    return said ?? [];
  };
  pr.reader.words = words;
  const ledger = join(pr.home, ".local/state/hedge/decisions.jsonl");
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  const pass: LedgerEvent = { type: "gate", repository: "example/product", pr: 42, commit: head, passed: true, machine: "box", at, onEnd: true, agentGaps: ["d-agent"] };
  for (const event of [agentGap, pass, ...given.grants ?? []]) appendFileSync(ledger, `${JSON.stringify(event)}\n`);
  if (given.ledgerDown) { rmSync(ledger); mkdirSync(ledger); }
  return { pr, head, words };
}

async function shown({ pr, words }: Awaited<ReturnType<typeof machine>>) {
  const printed: string[] = [];
  await modeCommand(["show", "--thread", "thread-1", "--repo", "example/product"], { home: pr.home, cwd: pr.repository, env: pr.env, print: (text) => printed.push(text), threads: async () => pr.t3.threads, threadWords: words });
  const text = printed.join("\n");
  return { mode: /^Mode: (\w+)/m.exec(text)?.[1]?.toLowerCase(), holds: [...text.matchAll(/^held by ([\w ]+):/gm)].map((match) => match[1]) };
}

async function recorded(pr: Checkout) {
  const record = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", `Accept the prod-shape gap? example/product#42: ${reason}`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows").catch((error: Error) => ({ code: 1, output: error.message }));
  const listed = await pr.decide("list", "--class", "proof-gap").catch(() => ({ output: "" }));
  return { code: record.code, output: record.output, listed: listed.output.includes(`🤖 **Accept the prod-shape gap? example/product#42: ${reason}** Accept the gap`) };
}

async function hookAnswer({ pr, head, words }: Awaited<ReturnType<typeof machine>>, given: Case) {
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const plan = JSON.parse(given.plan ?? autoDefault) as Record<string, unknown>;
  const env = { T3CODE_THREAD_ID: "thread-1", HEDGE_SETTINGS: given.session ?? given.plan ?? autoDefault };
  const reader = async <T>(run: (reads: { threads: () => Promise<typeof pr.t3.threads>; words: typeof words }) => Promise<T>) => run({ threads: async () => pr.t3.threads, words });
  const denied = await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: pr.home, env, github, reader, current: async (applied) => applied === snapshotText(plan) });
  return denied?.hookSpecificOutput.permissionDecisionReason;
}

const hookSays = (reason: string | undefined) => reason === undefined ? "merges"
  : reason.includes("an agent accepted proof gaps") ? "held for the merge word"
  : reason.includes("counts no gate pass and no exemption there") ? "refused"
  : reason.includes("has not passed") ? "counts no pass" : reason;

test("hedge mode show, hedge proof gap, hedge decision record and the merge hook read the same check, and name the hold that stops them", async () => {
  for (const given of cases) {
    const at = await machine(given);
    const gap = (await at.pr.hedge("gap", "--kind", "prod-shape", "--reason", reason)).output;
    const show = await shown(at);
    const decision = await recorded(at.pr);
    const hook = await hookAnswer(at, given);
    expect({ case: given.name, show, proof: gap.includes("Decide the gap yourself"), asks: gap.includes("Ask the user with your question tool"), recorded: decision.code === 0 && decision.listed, hook: hookSays(hook) })
      .toEqual({ case: given.name, show: { mode: given.mode, holds: given.holds }, proof: given.alone, asks: !given.alone, recorded: given.alone, hook: given.hook });
    if (given.refusal) {
      expect(decision.output).toContain(given.refusal);
      expect(decision.output).not.toContain("is ungraded");
    }
    if (given.hook !== "merges" && given.refusal) expect(hook).toContain(given.heard ?? given.refusal);
  }
});

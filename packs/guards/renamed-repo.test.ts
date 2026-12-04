import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeCardQuestion, type Decision, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { mergeCardGate, mergeGate } from "./hooks/merge-gate.ts";
import { realIntentIO } from "./lib/merge-gate.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const head = "a".repeat(40);
const lowerHead = "b".repeat(40);
const renamed = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/renamed-repo.json"), "utf8")) as { id: number; full_name: string };
const other = { ...renamed, id: renamed.id + 1, full_name: "example/other" };
const pull = (sha: string, base = "main") => ({ head: { sha, ref: "topic" }, base: { ref: base, repo: { default_branch: "main", id: renamed.id } }, state: "open", user: { login: "robin-gh" } });
type Answer = unknown | { status: number };

function fakeGh(answers: Record<string, Answer>) {
  const bin = temp.make("bin-");
  writeFileSync(join(bin, "answers.json"), JSON.stringify(answers));
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nconst rest = process.argv.slice(2);\n`
    + `if (rest.length !== 3 || rest[0] !== "api" || rest[1] !== "-i" || rest[2].startsWith("-")) { process.stderr.write("unknown command or flags: " + rest.join(" ")); process.exit(1); }\n`
    + `const path = rest[2];\n`
    + `const body = (await Bun.file(${JSON.stringify(join(bin, "answers.json"))}).json())[path];\n`
    + `const status = body === undefined ? 404 : body.status ?? 200;\n`
    + `process.stdout.write("HTTP/2.0 " + status + " X\\r\\n\\r\\n" + JSON.stringify(status === 200 ? body : { message: "x" }));\nprocess.exit(status === 200 ? 0 : 1);\n`);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

function machine(answers: Record<string, Answer>, ledger: LedgerEvent[], settings: Record<string, unknown> = {}) {
  const home = temp.make("home-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "Robin", ...settings }));
  writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), ledger.map((event) => JSON.stringify(event) + "\n").join(""));
  const bin = fakeGh(answers);
  const where = { home, env: { HEDGE_SETTINGS: undefined, T3CODE_THREAD_ID: "t", PATH: `${bin}:${process.env.PATH}` }, intent: { ...realIntentIO, ghRepo: undefined, aliases: () => ({}) }, threads: async () => [{ id: "t", title: "t", projectId: "product", status: "idle" }] };
  const run = async (command: string) => (await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, where))?.hookSpecificOutput.permissionDecisionReason;
  const card = async (question: string) => (await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question, header: "Merge", options: [{ label: "Merge" }, { label: "Keep it open" }], multiSelect: false }] } }, where))?.hookSpecificOutput.permissionDecisionReason;
  return Object.assign(run, { card });
}

const github = (more: Record<string, Answer> = {}) => ({
  "repos/example/product": renamed, "repos/example/old-name": renamed, "repos/example/other": other,
  "repos/example/product/pulls/9": pull(head), "repos/example/old-name/pulls/9": pull(head), ...more,
});
const pass = (repository: string, pr = 9, commit = head): LedgerEvent => ({ type: "gate", repository, pr, commit, passed: true, machine: "box-2", at: "2026-11-16T08:00:00Z" });
const decide = (id: string, ref: string, decision: Partial<Decision>): LedgerEvent => ({
  type: "decide", decision: { id, at: "2026-11-16T07:00:00Z", class: "proof-gap", mark: "🤖", question: `About ${ref}?`, answer: "Accept the gap", scope: { prs: [ref], kinds: ["live-run"] }, effect: "accept", where: { thread: "t", message: `m-${id}`, machine: "hub" }, ...decision },
});
const gap = (ref: string) => decide("d-agent", ref, {});
const keepOpen = (ref: string): LedgerEvent => decide("d-hold", ref, { class: "merge", mark: "👤", answer: '2026-11-16 "Keep it open"', scope: { prs: [ref] }, effect: undefined });
const threadFull: LedgerEvent = { type: "mode", mode: "full", for: "t", words: '2026-11-16 "mode full"', thread: "t", message: "m-mode", machine: "hub", at: "2026-11-16T06:00:00Z" };
const repoGrant = (repo: string, mode: "supervised" | "full", at = "2026-11-16T06:00:00Z"): LedgerEvent => ({ type: "mode", mode, repo, words: `2026-11-16 "mode ${mode}"`, thread: "c", message: `m-${repo}`, machine: "hub", at });
const enqueue = (repository: string, pr = 9) => `gh pr comment ${pr} --repo ${repository} --body '/trunk merge'`;
const merging = (repository: string) => `gh pr merge 9 --repo ${repository} --squash --match-head-commit ${head}`;
const heldGap = (repository: string) => `an agent accepted proof gaps of ${repository}#9`;

describe("a hold recorded under one name of a renamed repository holds a merge under its other name", () => {
  test("an agent's accepted gap holds a Trunk enqueue under either name, and a name GitHub gives another id does not", async () => {
    expect(await machine(github(), [pass("example/product"), gap("example/old-name#9")])(enqueue("example/product"))).toContain(heldGap("example/product"));
    expect(await machine(github(), [pass("example/old-name"), gap("example/product#9")])(enqueue("example/old-name"))).toContain(heldGap("example/old-name"));
    expect(await machine(github(), [pass("example/product"), gap("example/other#9")])(enqueue("example/product"))).toBeUndefined();
    expect(await machine(github(), [pass("example/product"), gap("example/gone#9")])(enqueue("example/product"))).toBeUndefined();
    expect(await machine(github(), [pass("example/product"), gap("example/old-name#8")])(enqueue("example/product"))).toBeUndefined();
  });

  test("the person's Keep it open under the old name holds a direct merge under the new name, also in mode full", async () => {
    expect(await machine(github(), [threadFull, pass("example/product"), keepOpen("example/old-name#9")])(merging("example/product"))).toContain(`Robin chose "Keep it open" for example/product#9 (d-hold)`);
    expect(await machine(github(), [threadFull, pass("example/product"), keepOpen("example/other#9")])(merging("example/product"))).toBeUndefined();
    expect(await machine(github(), [threadFull, pass("example/old-name"), keepOpen("example/product#9")])(merging("example/old-name"))).toContain(`Robin chose "Keep it open" for example/old-name#9 (d-hold)`);
  });

  test("a stricter grant for the old name applies to the new name, so a wider grant at full does not drop the hold", async () => {
    const ledger = [repoGrant("example/*", "full"), repoGrant("example/old-name", "supervised"), pass("example/product"), gap("example/product#9")];
    expect(await machine(github(), ledger)(enqueue("example/product"))).toContain(heldGap("example/product"));
    expect(await machine(github(), [...ledger, repoGrant("example/product", "full", "2026-11-17T06:00:00Z")])(enqueue("example/product"))).toBeUndefined();
    expect(await machine(github(), [repoGrant("example/*", "full"), repoGrant("example/other", "supervised"), pass("example/product"), gap("example/product#9")])(enqueue("example/product"))).toBeUndefined();
  });

  test("a wider grant under the old name never carries over, also when a gap under that name makes Hedge resolve it", async () => {
    const ledger = [repoGrant("example/product", "supervised"), repoGrant("example/old-name", "full", "2026-11-17T06:00:00Z"), pass("example/product"), gap("example/old-name#9")];
    expect(await machine(github(), ledger)(enqueue("example/product"))).toContain(heldGap("example/product"));
  });

  test("an exempt repository's stack is held by a gap under the old name on a lower layer", async () => {
    const stack = github({
      "repos/example/product/pulls/9": pull(head, "layer-1"), "repos/example/product/pulls/6": pull(lowerHead),
      "repos/example/product/pulls?state=open&per_page=2&head=example:layer-1": [{ number: 6 }],
    });
    const settings = { "guards.merge-gate-exempt": "example/product" };
    expect(await machine(stack, [gap("example/old-name#6")], settings)(enqueue("example/product"))).toContain("an agent accepted proof gaps of example/product#6");
    expect(await machine(stack, [gap("example/other#6")], settings)(enqueue("example/product"))).toBeUndefined();
  });

  test("an exempt repository's stack is checked while its only live gap names another PR under the old name, so the card check asks for the lower layer too", async () => {
    const stack = github({
      "repos/example/product/pulls/9": pull(head, "layer-1"), "repos/example/product/pulls/6": pull(lowerHead),
      "repos/example/product/pulls?state=open&per_page=2&head=example:layer-1": [{ number: 6 }],
    });
    const ledger = [{ ...pass("example/product", 6, lowerHead), agentGaps: ["d-voided"], seenGaps: ["d-voided"] } as LedgerEvent, gap("example/old-name#3")];
    const run = machine(stack, ledger, { "guards.merge-gate-exempt": "example/product" });
    expect(await run(enqueue("example/product"))).toContain("an agent accepted proof gaps of example/product#6");
    expect(await run.card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head))).toContain("example/product#6");
  });

  test("an exempt repository's enqueue asks GitHub nothing while no agent gap is live, so it goes through while GitHub fails", async () => {
    const down = github({ "repos/example/product/pulls/9": { status: 502 }, "repos/example/product": { status: 502 } });
    expect(await machine(down, [pass("example/product")], { "guards.merge-gate-exempt": "example/product" })(enqueue("example/product"))).toBeUndefined();
  });

  test("a hold's name that GitHub cannot resolve refuses the merge", async () => {
    for (const status of [502, 403]) {
      const refusal = await machine(github({ "repos/example/old-name": { status } }), [pass("example/product"), gap("example/old-name#9")])(enqueue("example/product"));
      expect(refusal).toContain(`could not check it (GitHub answered ${status} for repos/example/old-name)`);
    }
  });

  test("a newer failed gate run at the head under the other name revokes a pass under either name", async () => {
    const failed = (repository: string, commit = head): LedgerEvent => ({ type: "gate", repository, pr: 9, commit, passed: false, machine: "box-2", at: "2026-11-16T09:00:00Z" });
    expect(await machine(github(), [pass("example/old-name"), failed("example/product")])(enqueue("example/old-name"))).toContain("has not passed at the head of example/old-name#9");
    expect(await machine(github(), [pass("example/product"), failed("example/old-name")])(enqueue("example/product"))).toContain("has not passed at the head of example/product#9");
    expect(await machine(github(), [pass("example/product"), failed("example/other")])(enqueue("example/product"))).toBeUndefined();
    expect(await machine(github(), [pass("example/product"), failed("example/old-name", lowerHead)])(enqueue("example/product"))).toBeUndefined();
  });

  test("a failed run under the other name leaves an exempt layer's recorded gaps holding", async () => {
    const stack = github({
      "repos/example/product/pulls/9": pull(head, "layer-1"), "repos/example/product/pulls/6": pull(lowerHead),
      "repos/example/product/pulls?state=open&per_page=2&head=example:layer-1": [{ number: 6 }],
    });
    const recorded: LedgerEvent = { type: "gate", repository: "example/product", pr: 6, commit: lowerHead, passed: true, machine: "box-2", at: "2026-11-16T08:00:00Z", agentGaps: ["d-voided"], seenGaps: ["d-voided"] };
    const failedLater: LedgerEvent = { type: "gate", repository: "example/old-name", pr: 6, commit: lowerHead, passed: false, machine: "box-2", at: "2026-11-16T09:00:00Z" };
    const run = machine(stack, [recorded, failedLater, gap("example/other#3")], { "guards.merge-gate-exempt": "example/product" });
    expect(await run(enqueue("example/product"))).toContain("an agent accepted proof gaps of example/product#6");
    expect(await run.card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head))).toContain("example/product#6");
  });

  test("a merge card is refused when GitHub cannot answer for a name a hold uses", async () => {
    const run = machine(github({ "repos/example/old-name": { status: 502 } }), [pass("example/product"), gap("example/old-name#9"), decide("d-current", "example/product#9", {})]);
    expect(await run.card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head))).toContain("GitHub could not confirm which names belong to example/product (GitHub answered 502 for repos/example/old-name)");
  });

  test("a merge card for an exempt stack with no live agent gap asks GitHub for no name, as the merge hook does", async () => {
    const stack = github({
      "repos/example/old-name": { status: 502 },
      "repos/example/product/pulls/9": pull(head, "layer-1"), "repos/example/product/pulls/6": pull(lowerHead),
      "repos/example/product/pulls?state=open&per_page=2&head=example:layer-1": [{ number: 6 }],
    });
    const failedLower: LedgerEvent = { type: "gate", repository: "example/old-name", pr: 6, commit: lowerHead, passed: false, machine: "box-2", at: "2026-11-16T09:00:00Z" };
    const run = machine(stack, [failedLower], { "guards.merge-gate-exempt": "example/product" });
    expect(await run(enqueue("example/product"))).toBeUndefined();
    expect(await run.card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head))).toBeUndefined();
  });

  test("a gate pass recorded under the other name does not count, so the gate runs again under this name", async () => {
    expect(await machine(github(), [pass("example/old-name")])(enqueue("example/product"))).toContain("has not passed at the head of example/product#9");
    expect(await machine(github(), [pass("example/product")])(enqueue("example/old-name"))).toContain("has not passed at the head of example/old-name#9");
  });

  test("a merge card recorded under the old name does not lift Keep it open under the new name", async () => {
    const card = decide("d-card", "example/old-name#9", { class: "merge", mark: "👤", question: mergeCardQuestion({ repository: "example/old-name", pr: 9 }, head), answer: '2026-11-16 "Merge"', scope: { prs: ["example/old-name#9"], condition: `${head}: merge card` }, effect: undefined, at: "2026-11-16T09:00:00Z" });
    expect(await machine(github(), [pass("example/product"), keepOpen("example/product#9"), card])(merging("example/product"))).toContain(`Robin chose "Keep it open"`);
  });

  test("the merge card check asks for an agent's gap recorded under the old name, so the card the person answers is the one the hook counts", async () => {
    const refusal = await machine(github(), [pass("example/product"), gap("example/old-name#9")]).card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head));
    expect(refusal).toContain("An agent accepted d-agent for live-run");
    expect(await machine(github(), [pass("example/product"), gap("example/other#9")]).card(mergeCardQuestion({ repository: "example/product", pr: 9 }, head))).toBeUndefined();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeCardQuestion, type Decision, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { mergeGate } from "./hooks/merge-gate.ts";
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
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nconst rest = process.argv.slice(3);\nconst [path] = rest.filter((arg) => !arg.startsWith("-"));\n`
    + `const body = (await Bun.file(${JSON.stringify(join(bin, "answers.json"))}).json())[path];\n`
    + `const status = body === undefined ? 404 : body.status ?? 200;\n`
    + `const headers = process.argv.includes("-i") ? "HTTP/2.0 " + status + " X\\r\\n\\r\\n" : "";\n`
    + `process.stdout.write(headers + JSON.stringify(status === 200 ? body : { message: "x" }));\nprocess.exit(status === 200 ? 0 : 1);\n`);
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
  return async (command: string) => (await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, where))?.hookSpecificOutput.permissionDecisionReason;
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
    expect(await machine(github(), [threadFull, pass("example/product"), keepOpen("example/product#9")])(merging("example/old-name"))).toContain(`Robin chose "Keep it open" for example/old-name#9 (d-hold)`);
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

  test("a gate result at the PR's head follows the repository, so a newer failure under one name beats an older pass under the other, and a merge card under the old name does not count", async () => {
    expect(await machine(github(), [pass("example/old-name")])(enqueue("example/product"))).toBeUndefined();
    const failed: LedgerEvent = { type: "gate", repository: "example/product", pr: 9, commit: head, passed: false, machine: "box-2", at: "2026-11-16T09:00:00Z" };
    expect(await machine(github(), [pass("example/old-name"), failed])(enqueue("example/old-name"))).toContain("has not passed at the head of example/old-name#9");
    expect(await machine(github(), [pass("example/other")])(enqueue("example/product"))).toContain("has not passed at the head of example/product#9");
    expect(await machine(github(), [pass("example/old-name", 9, lowerHead)])(enqueue("example/product"))).toContain("has not passed at the head of example/product#9");
    const card = decide("d-card", "example/old-name#9", { class: "merge", mark: "👤", question: mergeCardQuestion({ repository: "example/old-name", pr: 9 }, head), answer: '2026-11-16 "Merge"', scope: { prs: ["example/old-name#9"], condition: `${head}: merge card` }, effect: undefined, at: "2026-11-16T09:00:00Z" });
    expect(await machine(github(), [pass("example/product"), keepOpen("example/product#9"), card])(merging("example/product"))).toContain(`Robin chose "Keep it open"`);
  });
});

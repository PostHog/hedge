import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { ledgerPath, localLedger, mergeCardQuestion, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { githubGateIO, wordReposSetting } from "../pull-requests/lib/merge-card-question.ts";
import type { ReadThreads } from "../pull-requests/lib/mode.ts";
import { recordSlackStart } from "../base/lib/slack-started.ts";
import { mergeCardGate, mergeGate, slackMergeGate } from "./hooks/merge-gate.ts";
import type { IntentIO, Pull } from "./lib/merge-gate.ts";
import pack from "./pack.json";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const repository = "acme/shop";
const top = "a".repeat(40);
const bottom = "b".repeat(40);
const older = "c".repeat(40);
const heads: Record<number, string> = { 9: top, 8: bottom };
const main = { defaultBranch: "main", open: true, author: "robin-gh" };
const alone: Record<number, Pull> = { 9: { ...main, head: top, base: "main" } };
const stack: Record<number, Pull> = { 9: { ...main, head: top, base: "lower" }, 8: { ...main, head: bottom, base: "main", branch: "lower" } };

const pass = (pr: number, base = "main"): LedgerEvent => ({ type: "gate", engineVersion: "gate-v1", base, repository, pr, commit: heads[pr]!, passed: true, machine: "box", at: "2026-11-16T08:00:00Z", agentGaps: [], seenGaps: [] });
const passes = [pass(9), pass(9, "lower"), pass(8)];
const fullGrant = (thread = "lane"): LedgerEvent => ({ type: "mode", mode: "full", for: thread, words: '2026-11-16 "mode full"', thread, message: `m-full-${thread}`, machine: "hub", at: "2026-11-16T07:00:00Z" });
const repoFull: LedgerEvent = { type: "mode", mode: "full", repo: repository, words: '2026-11-16 "mode full"', thread: "conductor", message: "m-repo", machine: "hub", at: "2026-11-16T07:00:00Z" };
const answer = (pr: number, { choice = "Merge", head = heads[pr]!, thread = "lane", at = "2026-11-16T10:00:00Z", mark = "👤" as "👤" | "🤖" } = {}): LedgerEvent => ({
  type: "decide", decision: {
    id: `c-${pr}-${choice.length}-${at}`, at, class: "merge", mark, question: mergeCardQuestion({ repository, pr }, head), answer: `2026-11-16 "${choice}"`,
    scope: { prs: [`${repository}#${pr}`], condition: `${head}: merge card` }, where: { thread, message: `m-${pr}-${choice.length}-${at}`, machine: "hub" },
  },
});
const override = (pr: number, { head = heads[pr]!, thread = "elsewhere", at = "2026-11-16T10:00:00Z" } = {}): LedgerEvent => ({
  type: "decide", decision: {
    id: `o-${pr}`, at, class: "merge", mark: "👤", question: `Merge ${repository}#${pr} at ${head} without a gate pass (gate-override)? The incident cannot wait.`, answer: '2026-11-16 "Override the gate"',
    scope: { prs: [`${repository}#${pr}`], kinds: ["gate-override"], condition: `${head}: incident fix that cannot wait` }, where: { thread, message: `m-o-${pr}`, machine: "hub" },
  },
});

const enqueue = `gh pr comment 9 --repo ${repository} --body '/trunk merge'`;
const direct = `gh pr merge 9 --repo ${repository} --squash --match-head-commit ${top}`;
const read: IntentIO = { readText: () => undefined, checkoutRepo: () => repository, aliases: () => ({ land: "pr merge" }) };
const lane: ReadThreads = async () => [{ id: "lane", title: "lane", projectId: "p", status: "idle" }];

type Setup = { baseOnly?: boolean; session?: string; issue?: boolean; name?: string | null; hiddenBranches?: boolean; ledger?: LedgerEvent[]; pulls?: Record<number, Pull>; listed?: unknown; exempt?: string; thread?: string; threads?: ReadThreads; unreadable?: boolean; slackStart?: string };
const github = (pulls: Record<number, Pull>, { name = repository, hiddenBranches, issue }: Setup) => async (path: string): Promise<unknown> => {
  const shown = (pr: number, pull: Pull) => ({ number: pr, head: { sha: pull.head, ref: pull.branch ?? "feature" }, base: { ref: pull.base, repo: { default_branch: pull.defaultBranch, ...name === null ? {} : { full_name: name } } }, state: pull.open ? "open" : "closed", user: { login: pull.author } });
  const [, number] = /\/pulls\/(\d+)$/.exec(path) ?? [];
  if (number) return pulls[Number(number)] && shown(Number(number), pulls[Number(number)]!);
  const [, state, branch] = /\/pulls\?state=(open|closed)&.*head=[^:]+:(.+)$/.exec(path) ?? [];
  if (branch) return hiddenBranches ? undefined : Object.entries(pulls).filter(([, pull]) => pull.branch === branch && pull.open === (state === "open")).map(([pr, pull]) => shown(Number(pr), pull));
  if (/\/issues\/\d+$/.test(path)) return issue ? {} : undefined;
  if (path === "user") return { login: "robin-gh" };
  throw new Error(`unexpected read of ${path}`);
};
async function refusal(call: string | { tool_name: string; tool_input: Record<string, unknown> }, setup: Setup = {}) {
  const home = temp.make("merge-word-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  if (setup.session === undefined) writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "Robin", "guards.merge-gate-exempt": setup.exempt ?? "", ..."listed" in setup ? setup.listed === undefined ? {} : { "guards.merge-word-repos": setup.listed } : { "guards.merge-word-repos": repository } }));
  const pulls = setup.pulls ?? alone;
  if (setup.unreadable) mkdirSync(ledgerPath(home));
  else writeFileSync(ledgerPath(home), (setup.ledger ?? []).filter((event) => event.type !== "gate" || event.base === pulls[event.pr]?.base).map((event) => `${JSON.stringify(event)}\n`).join(""));
  if (setup.slackStart) await recordSlackStart(home, setup.slackStart);
  const env = { T3CODE_THREAD_ID: "thread" in setup ? setup.thread : "lane", ...setup.session === undefined ? {} : { HEDGE_SETTINGS: setup.session } };
  const gate = githubGateIO(env, setup.threads ?? lane, github(pulls, setup), () => localLedger(home).read(), home);
  const tool = typeof call === "string" ? { tool_name: "Bash", tool_input: { command: call }, cwd: "/" } : call;
  return (await (tool.tool_name === "AskUserQuestion" ? mergeCardGate : setup.baseOnly ? slackMergeGate : mergeGate)(tool, { home, env, gate, intent: read }))?.hookSpecificOutput.permissionDecisionReason;
}
const question = (pr: number) => mergeCardQuestion({ repository, pr }, heads[pr]!);

describe("a repository in guards.merge-word-repos", () => {
  test("the pack offers the setting under the name the hook reads, off until the person sets it, and with merge-gate", () => {
    expect(pack.settings.find(({ key }) => key === wordReposSetting)).toMatchObject({ type: "string", optional: true, ask: "never" });
    expect(pack.workflows.find(({ id }) => id === "merge-gate")?.settings).toEqual(["guards.merge-gate-exempt", wordReposSetting]);
  });

  const full = [...passes, fullGrant()];

  test("an enqueue and a direct merge in a thread with its own full grant both wait for the person's Merge at the head", async () => {
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { ledger: full })).toContain(question(9));
      expect(await refusal(call, { ledger: [...full, answer(9)] })).toBeUndefined();
    }
  });

  test("no other grant replaces the answer: inherited full, a repository full grant, or an exempt repository", async () => {
    const child: ReadThreads = async () => [{ id: "lane", title: "lane", projectId: "p", status: "idle", lineage: { parentThreadId: "conductor" } }, { id: "conductor", title: "c", projectId: "p", status: "idle" }];
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { ledger: [...passes, fullGrant("conductor")], threads: child })).toContain(question(9));
      expect(await refusal(call, { ledger: [...passes, repoFull] })).toContain(question(9));
      expect(await refusal(call, { ledger: [fullGrant()], exempt: "acme/*" })).toContain(question(9));
      expect(await refusal(call, { ledger: [fullGrant(), answer(9)], exempt: "acme/*" })).toBeUndefined();
    }
  });

  test("an answer at an older head, by an agent, or from another thread does not count", async () => {
    for (const call of [enqueue, direct]) {
      for (const stale of [answer(9, { head: older }), answer(9, { mark: "🤖" }), answer(9, { thread: "elsewhere" })]) {
        expect(await refusal(call, { ledger: [...full, stale] })).toContain(question(9));
      }
    }
  });

  test("a gate override the person gave in any thread counts at its head, as it does for the gate pass", async () => {
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { ledger: [fullGrant(), override(9)] })).toBeUndefined();
      expect(await refusal(call, { ledger: [...full, override(9, { head: older })] })).toContain(question(9));
      expect(await refusal(call, { ledger: [...full, override(9, { at: "not a time" })] })).toContain(question(9));
      expect(await refusal(call, { ledger: [...full, override(9, { at: "2026-11-16T09:00:00Z" }), answer(9, { choice: "Keep it open" })] })).toContain('Robin chose "Keep it open"');
      expect(await refusal(call, { ledger: [...full, answer(9, { choice: "Keep it open" }), override(9, { at: "2026-11-16T11:00:00Z" })] })).toContain('Robin chose "Keep it open"');
    }
  });

  test("each open layer of the stack needs its own answer, and the refusal asks for the missing ones, lowest first", async () => {
    for (const call of [enqueue, direct]) {
      const none = (await refusal(call, { pulls: stack, ledger: full }))!;
      expect(none.indexOf(question(8))).toBeGreaterThan(-1);
      expect(none.indexOf(question(8))).toBeLessThan(none.indexOf(question(9)));
      const topOnly = await refusal(call, { pulls: stack, ledger: [...full, answer(9)] });
      expect(topOnly).toContain(question(8));
      expect(topOnly).not.toContain(question(9));
      const bottomOnly = await refusal(call, { pulls: stack, ledger: [...full, answer(8)] });
      expect(bottomOnly).toContain(question(9));
      expect(bottomOnly).not.toContain(question(8));
      expect(await refusal(call, { pulls: stack, ledger: [...full, answer(8), answer(9)] })).toBeUndefined();
      expect(await refusal(call, { pulls: { ...stack, 8: { ...stack[8]!, open: false } }, ledger: [...full, answer(9)] })).toBeUndefined();
    }
  });

  test("Keep it open on a lower layer holds the whole stack until a newer Merge on that layer", async () => {
    const kept = [...full, answer(9), answer(8), answer(8, { choice: "Keep it open", at: "2026-11-16T11:00:00Z" })];
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { pulls: stack, ledger: kept })).toContain(`Robin chose "Keep it open" for ${repository}#8`);
      expect(await refusal(call, { pulls: stack, ledger: [...kept, answer(8, { at: "2026-11-16T12:00:00Z" })] })).toBeUndefined();
    }
  });

  test("a thread that Slack started, and its descendants, need the answer on every layer in Full too", async () => {
    const child: ReadThreads = async () => [{ id: "lane", title: "lane", projectId: "p", status: "idle", lineage: { parentThreadId: "root" } }, { id: "root", title: "r", projectId: "p", status: "idle" }];
    for (const call of [enqueue, direct]) {
      for (const start of [{ slackStart: "lane" }, { slackStart: "root", threads: child }]) {
        expect(await refusal(call, { ...start, pulls: stack, ledger: [...full, answer(9)] })).toContain(question(8));
        expect(await refusal(call, { ...start, pulls: stack, ledger: [...full, answer(8), answer(9)] })).toBeUndefined();
      }
    }
  });

  test("a repository the list does not hold still needs the card in a thread that Slack started, with merge-gate on or off", async () => {
    for (const baseOnly of [false, true]) for (const call of [enqueue, direct]) {
      expect(await refusal(call, { slackStart: "lane", baseOnly, listed: "", ledger: full })).toContain(question(9));
      expect(await refusal(call, { slackStart: "lane", baseOnly, listed: "", ledger: [...full, answer(9)] })).toBeUndefined();
    }
    const answered = { slackStart: "lane", baseOnly: true, listed: "", ledger: [...full, answer(9)] };
    expect(await refusal(`git push && ${enqueue}`, answered)).toContain("on its own");
    expect(await refusal(`git push && ${direct}`, answered)).toBeUndefined();
    expect(await refusal(enqueue, { ...answered, ledger: full, session: '{"guards.person":"Robin"}' })).toContain("If Robin already answered");
  });

  test("a stack GitHub does not show refuses, since a lower layer could wait for its answer", async () => {
    for (const call of [enqueue, direct]) for (const exempt of ["", "acme/*"]) expect(await refusal(call, { pulls: stack, ledger: [...full, answer(9)], exempt, hiddenBranches: true })).toContain("could not check it (GitHub showed no pull request list for the branch lower in acme/shop)");
  });

  test("a ledger the hook cannot read refuses, exempt or not", async () => {
    for (const call of [enqueue, direct]) for (const exempt of ["", "acme/*"]) expect(await refusal(call, { unreadable: true, exempt })).toContain("the decision ledger could not be read");
  });

  test("without a T3 thread no card answer counts, since the hook cannot tell which thread asked it", async () => {
    for (const call of [enqueue, direct]) expect(await refusal(call, { ledger: [...full, answer(9)], thread: undefined })).toContain("T3CODE_THREAD_ID is not set");
  });

  test("an enqueue with another command in the same call is refused, since a push in it would move the head past the answer", async () => {
    expect(await refusal(`git push && ${enqueue}`, { ledger: [...full, answer(9)] })).toContain("on its own");
  });

  test("a PR that is not open is refused, since a reopen in the same call or a later one would let it in without its answer", async () => {
    const closed = { pulls: { 9: { ...alone[9]!, open: false } }, ledger: full };
    for (const call of [enqueue, direct]) for (const before of ["", `gh pr reopen 9 --repo ${repository} && `]) {
      expect(await refusal(`${before}${call}`, closed)).toContain("acme/shop#9 is not an open PR on GitHub");
      expect(await refusal(`${before}${call}`, { ...closed, exempt: repository })).toContain("acme/shop#9 is not an open PR on GitHub");
    }
    expect(await refusal(enqueue, { ...closed, listed: "" })).toBeUndefined();
  });

  test("a direct merge of a stacked PR with another command in the same call is refused, since that command could move a lower layer", async () => {
    expect(await refusal(`git push origin lower && ${direct}`, { pulls: stack, ledger: [...full, answer(8), answer(9)] })).toContain("on its own");
    expect(await refusal(`git push && ${direct}`, { ledger: [...full, answer(9)] })).toBeUndefined();
  });

  test("every spelling of a merge or enqueue the gate knows waits for the answer", async () => {
    const calls = [
      enqueue, direct, `bash -c "${direct}"`, `gh pr merge https://github.com/${repository}/pull/9 --squash --match-head-commit ${top}`,
      `gh pr merge 9 --repo ACME/Shop --squash --match-head-commit ${top}`, `gh pr comment https://github.com/${repository}/pull/9 --body '/TRUNK merge'`, `gh issue comment 9 --repo ${repository} --body '/trunk merge'`,
      `gh api -X PUT repos/${repository}/pulls/9/merge -f sha=${top}`, `gh api repos/${repository}/issues/9/comments -f body='/trunk merge'`, `gh land 9 --repo ${repository} --squash --match-head-commit ${top}`,
      { tool_name: "mcp__t3-code__pull_request_merge", tool_input: { repository, number: 9, expectedHeadSha: top } },
      { tool_name: "mcp__t3_code__pull_request_respond", tool_input: { repository, number: 9, body: "/trunk merge" } },
      { tool_name: "mcp__github__merge_pull_request", tool_input: { owner: "acme", repo: "shop", pullNumber: 9, expectedHeadSha: top } },
      { tool_name: "mcp__github__add_issue_comment", tool_input: { owner: "acme", repo: "shop", issue_number: 9, body: "/trunk merge" } },
    ];
    for (const call of calls) expect((await refusal(call, { ledger: full }))?.toLowerCase()).toContain(question(9).toLowerCase());
  });

  test("an old name that GitHub redirects to a listed repository is refused, and the reason gives the current name", async () => {
    for (const call of [enqueue, direct]) for (const exempt of ["", "acme/old-shop"]) {
      const old = call.replace(repository, "acme/old-shop");
      const ledger = full.map((event) => event.type === "gate" ? { ...event, repository: "acme/old-shop" } : event);
      const renamed = await refusal(old, { ledger, exempt });
      expect(renamed).toContain("GitHub now calls acme/old-shop acme/shop");
      expect(renamed).toContain("Run it again with acme/shop");
      expect(await refusal(old, { ledger: full, exempt })).toBe(renamed);
      expect(await refusal(old, { ledger, exempt, listed: "" })).toBeUndefined();
    }
  });

  test("a list that holds only the old name sends the person to the setting, and never the agent to the name it does not list", async () => {
    for (const call of [enqueue, direct]) {
      const renamed = await refusal(call.replace(repository, "acme/old-shop"), { ledger: full.map((event) => event.type === "gate" ? { ...event, repository: "acme/old-shop" } : event), listed: "acme/old-shop" });
      expect(renamed).toContain("Ask Robin to put acme/shop in guards.merge-word-repos");
      expect(renamed).not.toContain("Run it again");
    }
  });

  test("a PR that GitHub does not show is refused while the list holds a name, and a comment on a plain issue is not", async () => {
    for (const listed of [repository, "acme/other"]) for (const call of [enqueue, direct]) expect(await refusal(call, { pulls: {}, ledger: [fullGrant()], exempt: "acme/*", listed })).toContain("cannot read acme/shop#9 on GitHub");
    expect(await refusal(enqueue, { pulls: {}, ledger: [fullGrant()], exempt: "acme/*", issue: true })).toBeUndefined();
  });

  test("a PR whose repository GitHub leaves out is refused while the list holds a name, exempt or not", async () => {
    for (const call of [enqueue, direct]) for (const exempt of ["", "acme/*"]) for (const name of [null, ""]) {
      expect(await refusal(call, { name, exempt, listed: "acme/other", ledger: full })).toContain("GitHub does not say which repository holds acme/shop#9");
      expect(await refusal(call, { name, exempt, listed: "", ledger: full })).toBeUndefined();
    }
  });

  test("owner/* and any case list a repository, and one the setting does not list keeps its grants", async () => {
    for (const listed of ["acme/*", "other/app, ACME/Shop"]) expect(await refusal(enqueue, { ledger: full, listed })).toContain(question(9));
    for (const listed of [undefined, null, "", "acme/shopfront", "other/*"]) for (const call of [enqueue, direct]) expect(await refusal(call, { ledger: full, listed })).toBeUndefined();
    expect(await refusal(direct, { ledger: passes, listed: "" })).toContain(question(9));
  });

  test("an entry that can never match, or a value that is no text, refuses every merge instead of leaving the repository open", async () => {
    for (const listed of ["https://github.com/acme/shop", "shop", "*", "acme/", "acme/shop#9", "acme/shop.git", "github.com/acme", "acme/..", "acme.shop/*", 7, ["acme/shop"]]) for (const call of [enqueue, direct]) expect(await refusal(call, { ledger: [...full, answer(9)], listed })).toContain("could not read its settings (guards.merge-word-repos");
  });

  test("a wrong entry is named by its place and never printed, since it can hold a credential", async () => {
    const wrong = await refusal(enqueue, { ledger: full, listed: "acme/other https://robin:hunter2@github.com/acme/shop" });
    expect(wrong).toContain("guards.merge-word-repos: entry 2 is neither owner/name nor owner/*");
    expect(wrong).not.toContain("hunter2");
  });

  test("a wrong entry leaves the checks of merge and review-round cards on", async () => {
    const card = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: mergeCardQuestion({ repository, pr: 9 }, older), options: [{ label: "Merge" }, { label: "Keep it open" }] }] } };
    const round = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Run one more review round? #9: the budget is spent.", options: [{ label: "Run one more round" }, { label: "Stop here" }] }] } };
    for (const listed of ["shop", repository]) {
      expect(await refusal(card, { ledger: full, listed })).toContain(question(9));
      expect(await refusal(round, { ledger: full, listed })).toContain("review-round card");
    }
  });

  test("without the applied settings file, the list of the session's settings counts", async () => {
    const session = JSON.stringify({ "guards.person": "Robin", "guards.merge-word-repos": repository });
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { ledger: full, session })).toContain(question(9));
      expect(await refusal(call, { ledger: [...full, answer(9)], session })).toBeUndefined();
      expect(await refusal(call, { ledger: full, session: "{" })).toContain("could not read its settings");
      expect(await refusal(call, { ledger: [...full, answer(9)], session: "" })).toContain("settings.json is missing, and hedge apply writes it");
    }
  });
});

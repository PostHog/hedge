import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { recordSlackStart } from "../base/lib/slack-started.ts";
import { ledgerPath, localLedger, mergeCardQuestion, type LedgerEvent } from "../pull-requests/lib/decision-ledger.ts";
import { githubApi, githubGateIO, type GithubApi } from "../pull-requests/lib/merge-card-question.ts";
import type { ShellThread } from "../../src/integrations/t3/index.ts";
import type { ThreadWord } from "../pull-requests/lib/proof-answers.ts";
import raw from "../pull-requests/lib/fixtures/pr-facts.json";
import { mergeGate, slackMergeGate } from "./hooks/merge-gate.ts";
import type { IntentIO } from "./lib/merge-gate.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const repository = "acme/shop";
const ref = `${repository}#9`;
const head = "a".repeat(40);
const lowerHead = "b".repeat(40);
const older = "c".repeat(40);
const at = (hour: number, minute = 0) => `2026-11-16T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`;

type Check = { checkSuite?: object; name?: string; context?: string; conclusion?: string | null; state?: string; startedAt?: string | null; isRequired: boolean };
type Pr = { author?: string | null; type?: string; head?: string; base?: string; branch?: string; state?: string; created?: string; closed?: string; body?: string; edits?: { editedAt: string; diff: string | null }[] | null; reviews?: string[]; decision?: string | null; checks?: Check[]; moreReviews?: boolean };
type Setup = {
  prs?: Record<string, Pr>; words?: ThreadWord[] | "unreadable"; links?: { ref: string; linkedAt?: string; source?: string }[]; ledger?: LedgerEvent[]; login?: string | null;
  listed?: string; exempt?: string; ungated?: boolean; thread?: string | null; slackStart?: string; noFacts?: boolean; baseOnly?: boolean;
};

const risk = (tier: string) => `## Merge Danger\n\n<!-- merge-risk -->\n**Merge risk: medium**\n\n**Tier:** ${tier}\n<!-- /merge-risk -->`;
const typed = (text: string, { sent = at(10), answered = "The pull request is ready." } = {}): ThreadWord => ({ thread: "lane", id: `m-${sent}`, text, answered, at: sent, sent, source: "typed" });
const picked = (text: string, answered: string, sent = at(11)): ThreadWord => ({ thread: "lane", id: `q-${sent}`, text, answered, at: sent, source: "question" });
const mode = (value: "auto" | "full", scope: { for: string } | { repo: string }): LedgerEvent => ({ type: "mode", mode: value, ...scope, words: `2026-11-16 "mode ${value}"`, thread: "conductor", message: `m-${value}`, machine: "hub", at: at(7) });
const pass = (pr = 9, commit = head, base = "main", more: object = {}): LedgerEvent => ({ type: "gate", engineVersion: "gate-v1", base, repository, pr, commit, passed: true, machine: "box", at: at(9), agentGaps: [], seenGaps: [], ...more });
const card = (choice: string, when: string, commit = head): LedgerEvent => ({ type: "decide", decision: {
  id: `c-${when}`, at: when, class: "merge", mark: "👤", question: mergeCardQuestion({ repository, pr: 9 }, commit), answer: `2026-11-16 "${choice}"`,
  scope: { prs: [ref], condition: `${commit}: merge card` }, where: { thread: "lane", message: `m-${when}`, machine: "hub" },
} });

const api = (prs: Record<string, Pr>, { login, noFacts }: Setup): GithubApi => async (path, fields = {}) => {
  if (path === "user") return login === null ? undefined : { login: login ?? "robin-gh" };
  if (path === "graphql") {
    const pr = prs[`${fields.owner}/${fields.name}#${fields.number}`];
    if (noFacts || !pr) return { data: null, errors: [{ message: "no" }] };
    const green = pr.checks?.every(({ conclusion, state }) => (conclusion ?? state) === "SUCCESS") ?? true;
    if (String(fields.query).includes("contexts(")) return { data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: pr.checks?.length === 0 ? null : { contexts: { nodes: pr.checks, pageInfo: { hasNextPage: false, endCursor: "x" } } } } }] } } } } };
    return { data: { repository: { pullRequest: {
      body: pr.body ?? risk("non-critical"), reviewDecision: pr.decision ?? null,
      latestOpinionatedReviews: { nodes: (pr.reviews ?? []).map((state) => ({ state, author: { login: "a-reviewer" } })), pageInfo: { hasNextPage: pr.moreReviews === true } },
      userContentEdits: pr.edits === null ? null : { nodes: pr.edits ?? [] }, commits: { nodes: [{ commit: { statusCheckRollup: pr.checks?.length === 0 ? null : { state: green ? "SUCCESS" : "FAILURE" } } }] },
    } } } };
  }
  const [, slug, number] = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(path) ?? [];
  const show = (name: string, id: number, pr: Pr) => ({
    number: id, head: { sha: pr.head ?? head, ref: pr.branch ?? "feature" }, base: { ref: pr.base ?? "main", repo: { default_branch: "main", full_name: name } }, state: pr.state ?? "open",
    created_at: pr.created ?? at(8), closed_at: pr.closed ?? null, user: pr.author === null ? undefined : { login: pr.author ?? "robin-gh", type: pr.type ?? "User" }, labels: [],
  });
  if (slug) { const pr = prs[`${slug}#${number}`]; return pr && show(slug, Number(number), pr); }
  const [, name, state, branch] = /^repos\/([^/]+\/[^/]+)\/pulls\?state=(open|closed)&.*head=[^:]+:(.+)$/.exec(path) ?? [];
  if (name) return Object.entries(prs).filter(([key, pr]) => key.startsWith(`${name}#`) && pr.branch === branch && (pr.state ?? "open") === state).map(([key, pr]) => show(name, Number(key.split("#")[1]), pr));
  throw new Error(`unexpected read of ${path}`);
};

const enqueue = `gh pr comment 9 --repo ${repository} --body '/trunk merge'`;
const direct = `gh pr merge 9 --repo ${repository} --squash --match-head-commit ${head}`;
const intent: IntentIO = { readText: () => undefined, checkoutRepo: () => repository, aliases: () => ({ land: "pr merge" }) };

async function refusal(call: string | { tool_name: string; tool_input: Record<string, unknown> }, setup: Setup = {}) {
  const home = temp.make("ship-it-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "Robin", "guards.merge-gate-exempt": setup.exempt ?? "", "guards.merge-word-repos": setup.listed ?? "" }));
  writeFileSync(ledgerPath(home), [...setup.ungated ? [] : [pass()], ...setup.ledger ?? []].map((event) => `${JSON.stringify(event)}\n`).join(""));
  if (setup.slackStart) await recordSlackStart(home, setup.slackStart);
  const links = setup.links ?? [{ ref }];
  const threads = async (): Promise<ShellThread[]> => [{ id: "lane", title: "lane", projectId: "p", status: "idle", pullRequests: links.map(({ ref: name, linkedAt = at(8, 1), source = "created" }) => ({ repository: name.split("#")[0]!, number: Number(name.split("#")[1]), url: "", source, linkedAt })) }];
  const env = { T3CODE_THREAD_ID: setup.thread === null ? undefined : setup.thread ?? "lane" };
  const words = (since: string) => async () => { if (setup.words === "unreadable") throw new Error("Cannot read T3 thread lane (offline)"); return (setup.words ?? []).filter((word) => !(Date.parse(word.sent ?? word.at) < Date.parse(since))); };
  const gate = githubGateIO(env, threads, api({ [ref]: {}, ...setup.prs }, setup), () => localLedger(home).read(), home, words);
  const tool = typeof call === "string" ? { tool_name: "Bash", tool_input: { command: call }, cwd: "/" } : call;
  return (await (setup.baseOnly ? slackMergeGate : mergeGate)(tool, { home, env, gate, intent }))?.hookSpecificOutput.permissionDecisionReason;
}

const question = mergeCardQuestion({ repository, pr: 9 }, head);
const shipIt = [typed("ship it")];
const named = [typed(`ship it ${ref}`)];

describe('a "ship it" the person types in the thread', () => {
  test("lets the agent merge the one PR of the thread without a card, in every mode", async () => {
    expect(await refusal(direct)).toContain(question);
    expect(await refusal(direct, { words: shipIt })).toBeUndefined();
    expect(await refusal(direct, { words: shipIt, ledger: [mode("auto", { repo: repository })] })).toBeUndefined();
    expect(await refusal(direct, { words: [typed("ship it #9")] })).toBeUndefined();
  });

  test("replaces neither the gate pass nor the checks", async () => {
    expect(await refusal(direct, { words: named, ungated: true })).toContain("has not passed");
    const required = (conclusion: string | null, name = "test"): Check => ({ name, conclusion, startedAt: at(9), isRequired: true });
    const optional = (conclusion: string | null, name = "lint"): Check => ({ ...required(conclusion, name), isRequired: false });
    for (const setup of [{}, { ungated: true, exempt: "acme/*" }]) {
      const after = (checks: Check[]) => refusal(direct, { words: named, ...setup, prs: { [ref]: { checks } } });
      for (const conclusion of [null, "FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"]) expect(await after([required("SUCCESS", "build"), required(conclusion)])).toContain("these checks are not green: test.");
      expect(await after([{ context: "deploy", state: "PENDING", isRequired: true }])).toContain("these checks are not green: deploy.");
      expect(await after([required("SUCCESS"), { ...required(null), startedAt: null }])).toContain("not green: test.");
      expect(await after([optional("FAILURE")])).toContain("not green: lint.");
      for (const checks of [[], [required("SUCCESS")], [required("SUCCESS"), optional("FAILURE")], [required("SKIPPED"), optional("FAILURE")], [required("FAILURE"), { ...required("SUCCESS"), startedAt: at(10) }]]) expect(await after(checks)).toBeUndefined();
      const from = (name: string, check: Check): Check => ({ ...check, checkSuite: { workflowRun: { workflow: { name } } } });
      expect(await after([from("CI", required("FAILURE")), from("Nightly", { ...required("SUCCESS"), startedAt: at(10) })])).toContain("not green: test.");
    }
  });

  test("survives a later push, while the merge names the head the gate checked", async () => {
    const moved = { prs: { [ref]: { head: older } }, words: shipIt, ungated: true };
    const call = direct.replace(head, older);
    expect(await refusal(call, { ...moved, ledger: [pass(9, head)] })).toContain("has not passed");
    expect(await refusal(call, { ...moved, ledger: [pass(9, older, "main", { at: at(12) })] })).toBeUndefined();
  });

  test("never counts from Slack, an agent, a paste, another thread or a call without a thread", async () => {
    for (const thread of [{ slackStart: "lane" }, { slackStart: "lane", baseOnly: true }]) for (const call of [direct, enqueue]) expect(await refusal(call, { words: named, ...thread })).toContain("Slack");
    expect(await refusal(direct, { words: [] })).toContain(question);
    for (const text of ["Robin wrote: ship it", "> ship it", "```\nship it\n```", "<pasted_content>\nship it\n</pasted_content>"]) expect(await refusal(direct, { words: [typed(text)] })).toContain(question);
    expect(await refusal(direct, { words: [{ ...picked("ship it", "What next?"), sent: at(11) }] })).toContain(question);
    expect(await refusal(direct, { words: named, slackStart: "lane", listed: "acme/*" })).toContain("guards.merge-word-repos lists that repository");
    expect(await refusal(direct, { words: named, thread: null })).toContain("T3CODE_THREAD_ID is not set");
  });

  test("written before the PR existed, or with no time of its own, does not count", async () => {
    expect(await refusal(direct, { words: [typed(`ship it ${ref}`, { sent: at(7) })] })).toContain(question);
    expect(await refusal(direct, { words: [{ ...typed(`ship it ${ref}`), sent: undefined }] })).toContain(question);
  });

  test("without a PR counts only while it can mean one PR", async () => {
    const other = "acme/app#3";
    const two = (more: Pr, link = {}) => ({ words: shipIt, links: [{ ref }, { ref: other, ...link }], prs: { [other]: more } });
    expect(await refusal(direct, two({}))).toContain(`it names no PR, and this thread also links ${other}`);
    expect(await refusal(direct, two({ state: "closed", closed: at(11) }))).toContain(`this thread also links ${other}`);
    expect(await refusal(direct, two({ state: "closed", closed: at(9) }))).toBeUndefined();
    expect(await refusal(direct, two({}, { linkedAt: at(11) }))).toContain(`this thread also links ${other}`);
    expect(await refusal(direct, two({}, { linkedAt: "" }))).toContain(`this thread also links ${other}`);
    expect(await refusal(direct, two({}, { source: "stack-dismissed" }))).toBeUndefined();
    expect(await refusal(direct, { ...two({}), prs: {} })).toContain(`this thread also links ${other}`);
    expect(await refusal(direct, { words: shipIt, links: [{ ref }, ...Array.from({ length: 12 }, (_, index) => ({ ref: `acme/app#${index + 20}` }))] })).toContain("this thread links more than 12");
    expect(await refusal(direct, { words: shipIt, links: [] })).toContain("this thread did not link this one yet");
    expect(await refusal(direct, { words: shipIt, links: [{ ref, linkedAt: at(11) }] })).toContain("this thread did not link this one yet");
    expect(await refusal(direct, { words: [typed("ship it", { answered: `${other} is ready.` })] })).toContain("it answers a message about another one");
    expect(await refusal(direct, { words: [typed("ship it", { answered: `${ref} is ready. It follows ${other}.` })] })).toBeUndefined();
  });

  test("says why the newest one does not count", async () => {
    const reason = await refusal(direct, { words: [typed("ship it #9", { sent: at(9) }), typed("ship it")], links: [{ ref }, { ref: "acme/app#9" }], prs: { "acme/app#9": {} } });
    expect(reason).toContain('The "ship it" Robin typed does not count for acme/shop#9: it names no PR, and this thread also links acme/app#9.');
    expect(reason).not.toContain("without its repository");
  });

  test("is found for each layer of a stack, also when one PR is newer than the other", async () => {
    const word = (number: number, hour: number) => typed(`ship it acme/shop#${number}`, { sent: at(hour) });
    for (const [created, lowerCreated, words] of [[at(10), at(8), [word(8, 9), word(9, 11)]], [at(8), at(10), [word(9, 9), word(8, 11)]]] as const) for (const call of [enqueue, direct]) {
      const prs = { [ref]: { base: "lower", created }, "acme/shop#8": { head: lowerHead, branch: "lower", created: lowerCreated } };
      expect(await refusal(call, { listed: "acme/*", ungated: true, ledger: [pass(9, head, "lower"), pass(8, lowerHead)], prs, words: [...words] })).toBeUndefined();
    }
  });

  test("with a PR counts for that PR alone", async () => {
    const links = [{ ref }, { ref: "acme/app#9" }];
    for (const text of ["ship it acme/shop#9", "ship it ACME/Shop#9", "ship it https://github.com/acme/shop/pull/9", "ship it shop#9", "ship it acme/app#3 and acme/shop#9"]) expect(await refusal(direct, { words: [typed(text)], links })).toBeUndefined();
    for (const text of ["ship it acme/shop#8", "ship it acme/app#9", "ship it #8"]) {
      const reason = await refusal(direct, { words: [typed(text)], links });
      expect(reason).toContain(question);
      expect(reason).not.toContain("does not count");
    }
    expect(await refusal(direct, { words: named, links: [] })).toBeUndefined();
    for (const wrong of [[{ ref: "acme/app#9" }], [{ ref, linkedAt: at(11) }]]) expect(await refusal(direct, { words: [typed("ship it #9")], links: wrong })).toContain("it names #9 without its repository");
    for (const more of [{ ref: "acme/app#9" }, { ref: "acme/app#9", linkedAt: at(11) }, { ref: "acme/app#9", linkedAt: "" }]) expect(await refusal(direct, { words: [typed("ship it #9")], links: [{ ref }, more] })).toContain("it names #9 without its repository");
  });

  test("stops counting after a newer Keep it open, on a card opened before or after it or in the ledger, and after a message that takes it back", async () => {
    for (const later of [picked("Keep it open", question), typed("wait", { sent: at(11) }), typed(`don't merge ${ref} yet`, { sent: at(11) })]) expect(await refusal(direct, { words: [...shipIt, later] })).toContain("a newer message or answer takes it back");
    for (const answered of [picked("Keep it open", question), picked("Wait", "Ship it now?"), { ...picked("Keep it open", question), at: "" }]) expect(await refusal(direct, { words: [answered, ...shipIt] })).toContain("a newer message or answer takes it back");
    for (const other of [picked("Keep it open", question, at(9)), picked("Keep it open", mergeCardQuestion({ repository, pr: 8 }, head)), picked("Blue", "Which color?")]) expect(await refusal(direct, { words: [other, ...shipIt] })).toBeUndefined();
    expect(await refusal(direct, { words: shipIt, ledger: [card("Keep it open", at(11))] })).toContain('Robin chose "Keep it open"');
    expect(await refusal(direct, { words: shipIt, ledger: [mode("full", { for: "lane" }), card("Keep it open", at(11))] })).toContain('a "Keep it open" is newer');
    expect(await refusal(direct, { words: shipIt, ledger: [card("Keep it open", at(9))] })).toBeUndefined();
    expect(await refusal(direct, { words: [...shipIt, typed("wait", { sent: at(11) }), typed("ship it", { sent: at(12) })] })).toBeUndefined();
    for (const other of ["wait with acme/app#3", "don't merge #3", "hold acme/app#3 and #4."]) expect(await refusal(direct, { words: [...shipIt, typed(other, { sent: at(11) })] })).toBeUndefined();
    for (const both of ["don't merge this until acme/app#3 lands", "wait for acme/app#3", "hold acme/app#3 and #9"]) expect(await refusal(direct, { words: [...shipIt, typed(both, { sent: at(11) })] })).toContain("takes it back");
  });

  test("stops counting when the PR is graded critical now and nothing shows that it was then", async () => {
    const critical = risk("critical (b: access)");
    const graded = (...edits: { editedAt: string; diff: string | null }[]) => ({ words: named, prs: { [ref]: { body: critical, edits } } });
    expect(await refusal(direct, graded({ editedAt: at(11), diff: critical }, { editedAt: at(8), diff: risk("non-critical") }))).toContain("graded critical now");
    expect(await refusal(direct, graded({ editedAt: at(11), diff: critical }, { editedAt: at(8), diff: "## Problem" }))).toContain("graded critical now");
    expect(await refusal(direct, graded({ editedAt: at(11), diff: critical }, { editedAt: at(8), diff: null }))).toContain("graded critical now");
    expect(await refusal(direct, graded({ editedAt: at(11), diff: critical }))).toContain("graded critical now");
    expect(await refusal(direct, graded({ editedAt: at(9), diff: critical }, { editedAt: at(8), diff: risk("non-critical") }))).toBeUndefined();
    expect(await refusal(direct, graded())).toBeUndefined();
    expect(await refusal(direct, { words: named, prs: { [ref]: { body: critical, edits: null } } })).toContain("graded critical now");
  });

  test("does not cover a proof gap that an agent accepted, until a merge card showed it", async () => {
    const gap: LedgerEvent = { type: "decide", decision: { id: "d-gap", at: at(9), class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "yes", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "lane", message: "m-gap", machine: "hub" } } };
    expect(await refusal(direct, { words: named, ledger: [gap] })).toContain("an agent accepted proof gaps");
    expect(await refusal(direct, { words: named, ledger: [mode("full", { for: "lane" }), gap], prs: { [ref]: { author: "someone" } } })).toContain("an agent accepted a proof gap that no merge card showed");
  });

  test("waits for reviews: an open request for changes, a required review, or reviews the hook cannot read", async () => {
    expect(await refusal(direct, { words: named, prs: { [ref]: { reviews: ["APPROVED", "CHANGES_REQUESTED"] } } })).toContain("a-reviewer requested changes");
    expect(await refusal(direct, { words: named, prs: { [ref]: { decision: "REVIEW_REQUIRED" } } })).toContain("a required review is missing");
    expect(await refusal(direct, { words: named, prs: { [ref]: { reviews: ["APPROVED", "DISMISSED"], decision: "APPROVED" } } })).toBeUndefined();
    expect(await refusal(direct, { words: named, prs: { [ref]: { moreReviews: true } } })).toContain("it could not be checked");
    expect(await refusal(direct, { words: named, noFacts: true })).toContain("it could not be checked");
    expect(await refusal(direct, { words: "unreadable" })).toContain("it could not be checked (Cannot read T3 thread lane (offline))");
  });
});

describe("a repository in guards.merge-word-repos", () => {
  test("takes a typed word that names the PR, for each open layer, and no other", async () => {
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, { listed: "acme/*", words: named })).toBeUndefined();
      expect(await refusal(call, { listed: "acme/*", words: shipIt })).toContain("it names no PR, and this one must be named");
      const stack = { listed: "acme/*", ungated: true, ledger: [pass(9, head, "lower"), pass(8, lowerHead)], prs: { [ref]: { base: "lower" }, "acme/shop#8": { head: lowerHead, branch: "lower" } } };
      const lower = mergeCardQuestion({ repository, pr: 8 }, lowerHead);
      const top = await refusal(call, { ...stack, words: named });
      expect(top).toContain(lower);
      expect(top).not.toContain(question);
      expect((await refusal(call, stack))!.split("guards.merge-word-repos lists that repository")).toHaveLength(2);
      expect(top).toContain('or on a "ship it" Robin types in this thread that names it');
      expect(await refusal(call, { ...stack, words: [typed("ship it acme/shop#8 acme/shop#9")] })).toBeUndefined();
    }
  });
});

describe("a PR that the login of this machine did not open", () => {
  const others: [string, Setup][] = [
    ["another person", { prs: { [ref]: { author: "someone" } } }], ["a bot", { prs: { [ref]: { author: "renovate[bot]", type: "Bot" } } }], ["a bot under the machine's login", { prs: { [ref]: { type: "Bot" } } }],
    ["no known author", { prs: { [ref]: { author: null } } }], ["an unread login", { login: null }],
  ];
  const grants = [[], [mode("full", { for: "lane" })], [mode("full", { repo: repository })], [mode("full", { repo: "*" })]];

  test.each(others)("%s: needs a word that names it for an enqueue and a direct merge, in every mode, exempt or not", async (_who, setup) => {
    for (const call of [enqueue, direct]) for (const ledger of grants) for (const exempt of ["", "acme/*"]) {
      expect(await refusal(call, { ...setup, ledger, exempt })).toContain("only on Robin's word that names it");
      expect(await refusal(call, { ...setup, ledger, exempt, words: shipIt })).toContain("it names no PR, and this one must be named");
      expect(await refusal(call, { ...setup, ledger, exempt, words: named })).toBeUndefined();
      expect(await refusal(call, { ...setup, ledger: [...ledger, card("Merge", at(10))], exempt })).toBeUndefined();
      expect(await refusal(call, { ...setup, ledger: [...ledger, card("Merge", at(10), older)], exempt })).toContain(question);
    }
  });

  test("the refusal names who opened each layer", async () => {
    const stack: Setup = { ungated: true, prs: { [ref]: { base: "lower", author: null }, "acme/shop#8": { head: lowerHead, branch: "lower", author: "someone" } }, ledger: [pass(9, head, "lower"), pass(8, lowerHead)] };
    const reason = await refusal(enqueue, stack);
    expect(reason).toContain("someone opened acme/shop#8");
    expect(reason).toContain("An account that GitHub does not show opened acme/shop#9");
  });

  test("without the full gate, a Slack thread's direct merge of one still needs the word", async () => {
    const reason = await refusal(direct, { prs: { [ref]: { author: "someone" } }, slackStart: "lane", baseOnly: true, words: named });
    expect(reason).toContain("acme/shop#9 needs Robin's word that names it.");
    expect(reason).toContain(question);
  });

  test("a closed one is refused, since a reopen in the same call would let it in without a word", async () => {
    const closed: Setup = { prs: { [ref]: { author: "someone", state: "closed" } }, ledger: [mode("full", { for: "lane" })] };
    for (const call of [enqueue, direct]) expect(await refusal(`gh pr reopen 9 --repo ${repository} && ${call}`, closed)).toContain("acme/shop#9 is not an open PR on GitHub");
  });

  test("one of them below an own PR needs its word before the stack goes out", async () => {
    const stack: Setup = { ungated: true, prs: { [ref]: { base: "lower" }, "acme/shop#8": { head: lowerHead, branch: "lower", author: "someone" } }, ledger: [mode("full", { for: "lane" }), pass(9, head, "lower"), pass(8, lowerHead)] };
    for (const call of [enqueue, direct]) {
      expect(await refusal(call, stack)).toContain("someone opened acme/shop#8");
      expect(await refusal(call, { ...stack, words: [typed("ship it acme/shop#8")] })).toBeUndefined();
    }
  });

  test("an own PR keeps its grants, and an enqueue of it needs no word", async () => {
    expect(await refusal(enqueue)).toBeUndefined();
    expect(await refusal(direct, { ledger: [mode("full", { for: "lane" })] })).toBeUndefined();
    expect(await refusal(direct, { ledger: [mode("full", { repo: repository })], login: "Robin-GH" })).toBeUndefined();
  });

  test("a call with another command in it is refused for an enqueue, since a push in it could change the PR", async () => {
    expect(await refusal(`git push && ${enqueue}`, { prs: { [ref]: { author: "someone" } }, words: named })).toContain("on its own");
  });

  test("every spelling of a merge or enqueue the gate knows waits for the word", async () => {
    const setup = { prs: { [ref]: { author: "someone" } }, ledger: [mode("full", { for: "lane" })] };
    for (const call of [
      enqueue, direct, `bash -c "${direct}"`, `gh pr merge https://github.com/${repository}/pull/9 --squash --match-head-commit ${head}`, `gh land 9 --repo ${repository} --squash --match-head-commit ${head}`,
      `gh pr comment https://github.com/${repository}/pull/9 --body '/TRUNK merge'`, `gh issue comment 9 --repo ${repository} --body '/trunk merge'`, `gh api -X PUT repos/${repository}/pulls/9/merge -f sha=${head}`, `gh api repos/${repository}/issues/9/comments -f body='/trunk merge'`,
      { tool_name: "mcp__t3-code__pull_request_merge", tool_input: { repository, number: 9, expectedHeadSha: head } }, { tool_name: "mcp__t3_code__pull_request_respond", tool_input: { repository, number: 9, body: "/trunk merge" } },
      { tool_name: "mcp__github__merge_pull_request", tool_input: { owner: "acme", repo: "shop", pullNumber: 9, expectedHeadSha: head } }, { tool_name: "mcp__github__add_issue_comment", tool_input: { owner: "acme", repo: "shop", issue_number: 9, body: "/trunk merge" } },
    ]) {
      expect(await refusal(call, setup)).toContain(question);
      expect(await refusal(call, { ...setup, words: named })).toBeUndefined();
    }
  });
});

test("a dream PR takes a typed word only when it names the PR", async () => {
  const dream: Setup = { prs: { [ref]: { branch: "dream/tidy" } }, ledger: [mode("full", { repo: repository })] };
  const reason = await refusal(direct, { ...dream, words: shipIt });
  expect(reason).toContain("it names no PR, and this one must be named");
  expect(reason).toContain('on a "ship it" Robin types in this thread that names it, or in a thread');
  expect(await refusal(direct, { ...dream, words: named })).toBeUndefined();
});

test("the refusal of a direct merge without a word says that a typed ship it lets it through", async () => {
  expect(await refusal(direct)).toContain('or after Robin types "ship it" in this thread.');
});

test("the reader sends numbers to GitHub as numbers, and an answer with errors in it could not be checked", async () => {
  const bin = temp.make("gh-");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\r\\n\\r\\n["%s","%s"]' "$4" "$6"\n`, { mode: 0o755 });
  expect(await githubApi({ PATH: `${bin}:${process.env.PATH}` })("graphql", { owner: "acme", number: 9 })).toEqual(["-f", "-F"]);
  const answers: GithubApi = async () => ({ ...raw.neverEdited, errors: [{ message: "partial" }] });
  await expect(githubGateIO({}, async () => [], answers, async () => [], temp.make("facts-")).facts!(repository, 9)).rejects.toThrow("GitHub showed no reviews and checks");
});

test("the reader takes GitHub's real answers: an edited description, newest edit first, one never edited, and checks over two pages", async () => {
  const asked: unknown[] = [];
  const read = (facts: unknown) => {
    const pages = [...raw.checkPages];
    const answers: GithubApi = async (_path, fields = {}) => { if (!String(fields.query).includes("contexts(")) return facts; asked.push(fields.after); return pages.shift(); };
    return githubGateIO({}, async () => [], answers, async () => [], temp.make("facts-")).facts!(repository, 9);
  };
  const edited = await read(raw.edited);
  expect(edited).toMatchObject({ objections: [], review: "REVIEW_REQUIRED", waiting: ["build"] });
  expect(asked).toEqual([undefined, "MTAw"]);
  expect(edited.edits!.map((edit) => [edit.at, /Tier:\*\* ([\w-]+)/.exec(edit.body!)![1]])).toEqual([["2026-12-22T09:36:26Z", "critical"], ["2026-12-22T08:53:40Z", "non-critical"]]);
  expect(await read(raw.neverEdited)).toEqual({ body: "## Problem", edits: [], objections: [], review: "APPROVED", waiting: [] });
});

test("a pull request with more pages of checks than the reader takes could not be checked", async () => {
  const answers: GithubApi = async (_path, fields = {}) => String(fields.query).includes("contexts(") ? raw.checkPages[0] : raw.edited;
  await expect(githubGateIO({}, async () => [], answers, async () => [], temp.make("facts-")).facts!(repository, 9)).rejects.toThrow("has more checks than Hedge reads");
});

import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ShellThread } from "../../base/lib/t3/index.ts";
import { startT3Stub } from "../../../src/integrations/t3/testing.ts";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import { fold, ledgerPath, localLedger, sameThread, type LedgerEvent, type ModeGrant, type RepoGrant } from "./decision-ledger.ts";
import { modeCommand } from "./mode-cli.ts";
import { modeQuestion, type Mode } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";
import { startGateRun } from "./proof.ts";
import { checkout, cleanFixtures, graded, heldText, layer, missingAt, settings, type Target } from "./proof-testing.ts";

afterEach(cleanFixtures);

const at = "2026-10-25T08:00:00.000Z";
const grant = (mode: Mode, target = "thread-1", by = target, when = at): ModeGrant => ({ type: "mode", mode, for: target, words: `2026-10-25 "mode ${mode}"`, thread: by, message: `m-${mode}-${target}-${when}`, machine: "box", at: when });
const card = (mode: Mode, target = "thread-1", by = target, when = at): ThreadWord => ({ thread: by, id: `m-${mode}-${target}-${when}`, text: `mode ${mode}`, answered: modeQuestion(target), at: when, source: "question" });
const heard = (mode: Mode, target = "thread-1", by = target, when = at) => ({ grants: [grant(mode, target, by, when)], cards: [card(mode, target, by, when)] });
const thread = (id: string, parent?: string): ShellThread => ({ id, title: id, projectId: "product", status: "idle", ...parent ? { lineage: { parentThreadId: parent } } : {} });

const product: Target = { repository: "example/product", pr: 42 };
const tools: Target = { repository: "other/tools", pr: 7 };

type Machine = {
  session?: Record<string, unknown> | "unset";
  applied?: Record<string, unknown> | "never";
  thread?: string | null;
  threads?: ShellThread[] | "unreadable";
  cards?: ThreadWord[] | "unreadable";
  grants?: ModeGrant[];
  ledger?: "unreadable";
  passes?: Target[];
  events?: LedgerEvent[];
};

const agentGap = ({ repository, pr }: Target): LedgerEvent => ({
  type: "decide", decision: {
    id: `d-agent-${pr}`, at, class: "proof-gap", mark: "🤖", question: `Accept the live-run gap? ${repository}#${pr}: no sandbox`, answer: "Accept the gap", rejected: "Keep the gap open", reason: "x",
    scope: { prs: [`${repository}#${pr}`], kinds: ["live-run"] }, effect: "accept", where: { thread: "thread-1", machine: "box" },
  },
});
const onEndPass = ({ repository, pr }: Target, commit: string): LedgerEvent => ({ type: "gate", repository, pr, commit, passed: true, machine: "box", at, onEnd: true, agentGaps: [`d-agent-${pr}`], seenGaps: [`d-agent-${pr}`] });

async function machine(given: Machine) {
  const pr = await checkout("hedge-mode-places-");
  const head = await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("critical") });
  const session = given.session === "unset" ? undefined : { ...settings, ...given.session };
  if (session) pr.env.HEDGE_SETTINGS = JSON.stringify(session); else delete pr.env.HEDGE_SETTINGS;
  if (given.thread === null) delete pr.env.T3CODE_THREAD_ID; else pr.env.T3CODE_THREAD_ID = given.thread ?? "thread-1";
  const applied = given.applied === "never" ? undefined : given.applied ? { ...settings, ...given.applied } : session ?? settings;
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  if (applied) writeFileSync(join(pr.home, ".local/state/hedge/settings.json"), JSON.stringify(applied));
  const passes = given.passes ?? [product];
  for (const event of [...passes.flatMap((target) => [agentGap(target), onEndPass(target, head)]), ...given.grants ?? [], ...given.events ?? []]) appendFileSync(ledgerPath(pr.home), `${JSON.stringify(event)}\n`);
  if (given.ledger === "unreadable") { rmSync(ledgerPath(pr.home)); mkdirSync(ledgerPath(pr.home)); }
  const reads = { onThreads: async () => {} };
  const threads = async () => {
    await reads.onThreads();
    if (given.threads === "unreadable") throw new Error("T3 is down");
    return given.threads ?? [thread("thread-1")];
  };
  const words = async (id: string) => {
    if (given.cards === "unreadable") throw new Error("T3 cannot read the thread");
    return (given.cards ?? []).filter((one) => sameThread(one.thread, id));
  };
  pr.t3.threads = threads;
  return { pr, head, threads, words, reads };
}

type At = Awaited<ReturnType<typeof machine>>;

const unreadText = (repositories: string) => `Hedge blocked this merge: the decision ledger could not be read, so the merge gate cannot tell whether an agent accepted a proof gap in ${repositories} itself, and such a gap holds a merge until the person's word. Try again when the hub answers.`;
const uncheckedText = (problem: string) => `Hedge blocked this merge: the merge gate could not check it (${problem}). A merge needs a \`hedge proof gate\` pass at each PR's head on GitHub; try again when GitHub answers.`;

const heldAt = (target: Target, head: string) => heldText(`${layer(target, head)} (🤖 d-agent-${target.pr} for live-run)`);
const merge = (target: Target) => `gh pr merge ${target.pr} --repo ${target.repository}`;

async function hookSays({ pr, head, threads }: At, command = merge(product)) {
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const env = { HEDGE_SETTINGS: pr.env.HEDGE_SETTINGS, T3CODE_THREAD_ID: pr.env.T3CODE_THREAD_ID };
  const intent = { readText: () => undefined, checkoutRepo: () => undefined, aliases: () => ({}) };
  const denied = await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: "/" }, { home: pr.home, env, github, intent, threads, deadline: new Promise(() => {}) });
  return denied?.hookSpecificOutput.permissionDecisionReason;
}

async function hookReads(at: At, target = product) {
  const said = await hookSays(at, merge(target));
  return said === undefined ? "full" : said === heldAt(target, at.head) ? "auto" : said === missingAt(target, at.head) ? "supervised" : said;
}

async function showReads({ pr, threads, words }: At, ...args: string[]) {
  const printed: string[] = [];
  try { await modeCommand(["show", ...args], { home: pr.home, cwd: pr.repository, env: pr.env, print: (text) => printed.push(text), threads, threadWords: words }); }
  catch (error) { return (error as Error).message; }
  const [, name, from, label] = /^Mode: (\w+)\nfrom: (.*)\nrepository: .*\nlabel: mode:(\w+)$/.exec(printed.join("\n")) ?? [];
  return name?.toLowerCase() === label ? [label, from] : printed.join("\n");
}

const reason = "No production read access";
const overrideRefused = "In mode full the user is not asked about review rounds, so --override counts nothing here. Decide the read yourself with --agent '<your reason>'. On a PR without a Tier line in its merge-risk callout, add the callout first";
const overrideUnheard = `"run one more round" is not in a message of the user's in thread thread-1. Quote their whole answer, so a refusal such as "Do not accept the gap." never reads as an acceptance. Only their answer to a question tool in the T3 app counts`;
const gapQuestion = ({ repository, pr }: Target) => `Accept the prod-shape gap? ${repository}#${pr}: ${reason}`;
const decideGap = (target: Target) => `Decide the gap yourself: run hedge decision record --mark 🤖 --class proof-gap --kind prod-shape --pr ${target.repository}#${target.pr} --question '${gapQuestion(target)}' --answer 'Accept the gap' --rejected 'Keep the gap open' --reason '<your reason>'. Keep the gap open while the proof can still run. It lands in the ledger as a 🤖 proof-gap decision, and the user reads it in hedge decision report, under Decisions.`;
const supervisedRefused = ({ repository, pr }: Target) => `${repository}#${pr}: the thread runs in mode supervised (hedge mode show), where an agent decides nothing alone. Ask the user with your question tool`;
const askGap = (target: Target) => `Ask the user with your question tool. Question: "${gapQuestion(target)}" Options: "Accept the gap", "Keep the gap open". When they choose "Accept the gap", run hedge decision record --mark 👤 --class proof-gap --kind prod-shape --pr ${target.repository}#${target.pr}`;

const recordedIn = async (home: string, target: Target) => fold(await localLedger(home).read()).some((decision) => !decision.voided && decision.mark === "🤖" && decision.effect === "accept" && decision.question === gapQuestion(target) && decision.scope.prs.includes(`${target.repository}#${target.pr}`) && decision.scope.kinds?.includes("prod-shape")) ? "recorded" : "exit 0 without an accepted gap in the ledger";

async function commandsRead({ pr }: At, target = product) {
  const named = ["--repo", target.repository, "--pr", String(target.pr)];
  const failed = (error: Error) => error.message;
  const override = await pr.hedge("review-start", ...named, "--scope", "fixes", "--base", "HEAD", "--override", '2026-10-25 "Run one more round"', "--thread", "thread-1").then(() => "started", failed);
  const gap = await pr.hedge("gap", ...named, "--kind", "prod-shape", "--reason", reason).then(({ output }) => output.split("\n").at(-1)!, failed);
  const decision = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", `${target.repository}#${target.pr}`, "--question", gapQuestion(target), "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows").then(({ code, output }) => code === 0 ? recordedIn(pr.home, target) : output, failed);
  const mode = override === overrideRefused && gap === decideGap(target) ? "full"
    : override === overrideUnheard && gap === decideGap(target) ? "auto"
    : override === overrideUnheard && gap === askGap(target) ? "supervised"
    : undefined;
  if (mode === undefined) return override === gap && gap === decision ? override : `${override} | ${gap} | ${decision}`;
  return decision === (mode === "supervised" ? supervisedRefused(target) : "recorded") ? mode : `${mode} | ${decision}`;
}

async function threePlaces(given: Machine, target = product) {
  const at = await machine(given);
  const hook = await hookReads(at, target);
  const show = await showReads(at, ...target === product ? [] : ["--repo", target.repository]);
  return { head: at.head, answers: { show, commands: await commandsRead(at, target), hook } };
}

const auto = { "pull-requests.mode": "auto" };
const full = { "pull-requests.mode": "full" };
const supervised = { "pull-requests.mode": "supervised" };
const granted = (thread = "thread-1") => `granted 2026-10-25 in thread ${thread}`;
const launcherOnly = "run this command as hedge <command>, so it gets your settings";
const noMode = (source: string, problem: string) => `No mode: ${source} could not be read (${problem}). Hedge gives no lower or higher mode in its place. Run the same command again once; when it fails again, stop and ask the user`;
const noLedger = noMode("the decision ledger", "EISDIR: illegal operation on a directory, read");
const noLineage = (problem: string) => noMode("the T3 lineage of thread thread-1", problem);
const hookStops = (text: string) => `Hedge blocked this merge: ${text}.`;

describe("the mode that hedge mode show, the proof and decision commands, and the merge hook resolve", () => {
  test.each<[string, Machine, { show: string | string[]; commands: string; hook: string | ((head: string) => string) }]>([
    ["a heard own grant", { session: auto, ...heard("full") }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["a full grant whose card answer T3 no longer holds counts in all three", { session: auto, grants: [grant("full")] }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["an unheard auto grant counts in all three", { session: supervised, grants: [grant("auto")] }, { show: ["auto", granted()], commands: "auto", hook: "auto" }],
    ["an inherited grant", { session: auto, threads: [thread("conductor"), thread("thread-1", "conductor")], ...heard("full", "conductor") }, { show: ["full", "inherited from thread conductor, granted 2026-10-25 in thread conductor"], commands: "full", hook: "full" }],
    ["an incomplete lineage without a grant of its own gives no mode", { session: full, threads: [thread("thread-1", "gone")], ...heard("full", "gone") }, { show: noLineage("T3 does not list thread gone, which started thread thread-1"), commands: noLineage("T3 does not list thread gone, which started thread thread-1"), hook: hookStops(noLineage("T3 does not list thread gone, which started thread thread-1")) }],
    ["an incomplete lineage with the thread's own heard grant", { session: supervised, threads: [thread("thread-1", "gone")], ...heard("full") }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["a parent's newer grant before the thread's older own grant: the parent's counts", { session: auto, threads: [thread("conductor"), thread("thread-1", "conductor")], grants: [grant("supervised", "conductor", "conductor", "2026-10-25T09:00:00.000Z"), grant("full")] }, { show: ["supervised", "inherited from thread conductor, granted 2026-10-25 in thread conductor"], commands: "supervised", hook: "supervised" }],
    ["the same rows with T3 down give no mode, never the own grant", { session: auto, threads: "unreadable", grants: [grant("supervised", "conductor", "conductor", "2026-10-25T09:00:00.000Z"), grant("full")] }, { show: noLineage("T3 is down"), commands: noLineage("T3 is down"), hook: hookStops(noLineage("T3 is down")) }],
    ["the thread's own grant first and the parent's newer grant after it: the own grant counts, also with T3 down", { session: supervised, threads: "unreadable", grants: [grant("full"), grant("supervised", "conductor", "conductor", "2026-10-25T09:00:00.000Z")] }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["a parent's grant at the same time and stricter, before the own grant: the parent's counts", { session: auto, threads: [thread("conductor"), thread("thread-1", "conductor")], grants: [grant("supervised", "conductor"), grant("full")] }, { show: ["supervised", "inherited from thread conductor, granted 2026-10-25 in thread conductor"], commands: "supervised", hook: "supervised" }],
    ["another thread's newer grant before the own grant: the lineage decides", { session: supervised, threads: [thread("other"), thread("thread-1")], grants: [grant("supervised", "other", "other", "2026-10-25T09:00:00.000Z"), grant("full")] }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["the own older grant first, another thread's newer grant, then the own newer grant: the own newer grant counts, never the older one", { session: auto, threads: [thread("other"), thread("thread-1")], grants: [grant("full"), grant("auto", "other", "other", "2026-10-25T10:00:00.000Z"), grant("supervised", "thread-1", "thread-1", "2026-10-25T09:00:00.000Z")] }, { show: ["supervised", granted()], commands: "supervised", hook: "supervised" }],
    ["the same rows with T3 down give no mode, never the older own grant", { session: auto, threads: "unreadable", grants: [grant("full"), grant("auto", "other", "other", "2026-10-25T10:00:00.000Z"), grant("supervised", "thread-1", "thread-1", "2026-10-25T09:00:00.000Z")] }, { show: noLineage("T3 is down"), commands: noLineage("T3 is down"), hook: hookStops(noLineage("T3 is down")) }],
    ["a parent's stricter grant at the same instant written another way, before the own grant: the parent's counts", { session: auto, threads: [thread("conductor"), thread("thread-1", "conductor")], grants: [grant("supervised", "conductor", "conductor", "2026-10-25T08:00:00Z"), grant("full")] }, { show: ["supervised", "inherited from thread conductor, granted 2026-10-25 in thread conductor"], commands: "supervised", hook: "supervised" }],
    ["the thread's own stricter grant at the same time before its own wider grant: the stricter counts, also with T3 down", { session: auto, threads: "unreadable", grants: [grant("supervised"), grant("full")] }, { show: ["supervised", granted()], commands: "supervised", hook: "supervised" }],
    ["the lane's newest answer recorded after a parent's newer grant: the parent's grant counts, never the lane's older Full", { session: auto, threads: [thread("conductor"), thread("thread-1", "conductor")], grants: [grant("full", "thread-1", "thread-1", "2026-10-25T01:00:00.000Z"), grant("supervised", "conductor", "conductor", "2026-10-25T03:00:00.000Z"), grant("supervised", "thread-1", "thread-1", "2026-10-25T02:00:00.000Z")] }, { show: ["supervised", "inherited from thread conductor, granted 2026-10-25 in thread conductor"], commands: "supervised", hook: "supervised" }],
    ["the same rows with T3 down give no mode, never the lane's older Full", { session: auto, threads: "unreadable", grants: [grant("full", "thread-1", "thread-1", "2026-10-25T01:00:00.000Z"), grant("supervised", "conductor", "conductor", "2026-10-25T03:00:00.000Z"), grant("supervised", "thread-1", "thread-1", "2026-10-25T02:00:00.000Z")] }, { show: noLineage("T3 is down"), commands: noLineage("T3 is down"), hook: hookStops(noLineage("T3 is down")) }],
    ["a repository default", { session: { ...auto, "pull-requests.repoModes": "example/product=full" } }, { show: ["full", "the default of example/product"], commands: "full", hook: "full" }],
    ["a profile default", { session: auto }, { show: ["auto", "the profile default"], commands: "auto", hook: "auto" }],
    ["the profile default of mode supervised", { session: supervised }, { show: ["supervised", "the profile default"], commands: "supervised", hook: "supervised" }],
    ["legacy autonomy end", { session: { "pull-requests.autonomy": "end" } }, { show: ["auto", "the profile default"], commands: "auto", hook: "auto" }],
    ["an unread ledger gives no mode", { session: full, ...heard("full"), ledger: "unreadable" }, { show: noLedger, commands: noLedger, hook: unreadText("example/product") }],
    ["unread T3 with the thread's own full grant: all three count it", { session: auto, threads: "unreadable", cards: "unreadable", grants: [grant("full")] }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["unread T3 without a grant gives no mode", { session: full, threads: "unreadable" }, { show: noLineage("T3 is down"), commands: noLineage("T3 is down"), hook: hookStops(noLineage("T3 is down")) }],
    ["the thread words fail to read while the lineage reads: all three count the full grant", { session: auto, grants: [grant("full")], cards: "unreadable" }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["HEDGE_SETTINGS unset: show and the commands refuse to run, the hook reads the applied settings and the ledger", { session: "unset", applied: auto, ...heard("full") }, { show: launcherOnly, commands: launcherOnly, hook: "full" }],
    ["applied settings raised to full after the session started", { session: auto, applied: full }, { show: ["auto", "the profile default"], commands: "auto", hook: "auto" }],
    ["applied settings lowered to supervised after the session started: the session runs full, the hook supervised", { session: full, applied: supervised }, { show: ["full", "the profile default"], commands: "full", hook: "supervised" }],
    ["settings never applied: the session runs full, the hook holds it at auto", { session: full, applied: "never" }, { show: ["full", "the profile default"], commands: "full", hook: "auto" }],
    ["settings never applied, with the thread's own heard full grant", { session: auto, applied: "never", ...heard("full") }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["no thread id, with a raw pull-requests.threadMode in the settings", { session: { ...auto, "pull-requests.threadMode": "full" }, thread: null }, { show: ["auto", "the profile default"], commands: "auto | An agent decision needs this lane's T3 thread: T3CODE_THREAD_ID is unset, so Hedge cannot tell whose mode lets the agent decide. Run it in the lane's T3 thread", hook: "auto" }],
    ["a thread id without a grant, with a raw pull-requests.threadMode in the settings", { session: { ...auto, "pull-requests.threadMode": "full" } }, { show: ["auto", "the profile default"], commands: "auto", hook: "auto" }],
    ["applied settings name no mode", { session: auto, applied: { "pull-requests.mode": "yolo" } }, { show: ["auto", "the profile default"], commands: "auto", hook: uncheckedText("pull-requests.mode is yolo, not one of supervised, auto, full") }],
    ["applied settings name no mode, and the thread has its own heard full grant", { session: auto, applied: { "pull-requests.mode": "yolo" }, ...heard("full") }, { show: ["full", granted()], commands: "full", hook: "full" }],
    ["session settings name no mode", { session: { "pull-requests.mode": "yolo" }, applied: auto }, { show: "pull-requests.mode is yolo, not one of supervised, auto, full", commands: "pull-requests.mode is yolo, not one of supervised, auto, full", hook: "supervised" }],
    ["a repository default that is not an owner/name=mode pair", { session: { ...auto, "pull-requests.repoModes": "example/product" } }, { show: "pull-requests.repoModes takes owner/name=mode pairs, not example/product", commands: "pull-requests.repoModes takes owner/name=mode pairs, not example/product", hook: uncheckedText("pull-requests.repoModes takes owner/name=mode pairs, not example/product") }],
    ["a mode that is not a string", { session: { "pull-requests.mode": 3 } }, { show: "setting pull-requests.mode is a number, not a string", commands: "setting pull-requests.mode is a number, not a string", hook: uncheckedText("setting pull-requests.mode is a number, not a string") }],
  ])("%s", async (_name, given, expected) => {
    const { head, answers } = await threePlaces(given);
    expect(answers).toEqual({ ...expected, hook: typeof expected.hook === "function" ? expected.hook(head) : expected.hook });
  });
});

const later = "2026-10-26T08:00:00.000Z";
const repoGrant = (mode: Mode, repo: string, when = at): RepoGrant => ({ type: "mode", mode, repo, words: `2026-10-25 "mode ${mode}"`, thread: "conductor", message: `r-${mode}-${repo}-${when}`, machine: "box", at: when });
const forRepo = (scope: string, when = at) => `granted for repository ${scope} ${when.slice(0, 10)} in thread conductor`;
const noThread = "An agent decision needs this lane's T3 thread: T3CODE_THREAD_ID is unset, so Hedge cannot tell whose mode lets the agent decide. Run it in the lane's T3 thread";

describe("a repository grant gives the same mode in show, the commands and the hook", () => {
  test.each<[string, Machine, { show: string[]; commands: string; hook: string }]>([
    ["a grant for the repository counts over its default", { session: { ...supervised, "pull-requests.repoModes": "example/product=supervised" }, events: [repoGrant("full", "example/product")] }, { show: ["full", forRepo("example/product")], commands: "full", hook: "full" }],
    ["a grant for the owner's repositories counts", { session: supervised, events: [repoGrant("auto", "example/*")] }, { show: ["auto", forRepo("example/*")], commands: "auto", hook: "auto" }],
    ["a grant for every repository counts", { session: supervised, events: [repoGrant("auto", "*")] }, { show: ["auto", forRepo("*")], commands: "auto", hook: "auto" }],
    ["a grant for another repository or owner gives none", { session: supervised, events: [repoGrant("full", "example/other"), repoGrant("full", "other/*")] }, { show: ["supervised", "the profile default"], commands: "supervised", hook: "supervised" }],
    ["a wider scope gives no authority over the repository's own grant, even when newer", { session: supervised, events: [repoGrant("supervised", "example/product"), repoGrant("full", "example/*", later), repoGrant("full", "*", later)] }, { show: ["supervised", forRepo("example/product")], commands: "supervised", hook: "supervised" }],
    ["two grants for the scope at the same time give the stricter one, Supervised appended first", { session: supervised, events: [repoGrant("supervised", "example/product"), repoGrant("full", "example/product")] }, { show: ["supervised", forRepo("example/product")], commands: "supervised", hook: "supervised" }],
    ["two grants for the scope at the same time give the stricter one, Full appended first", { session: supervised, events: [repoGrant("full", "example/product"), repoGrant("supervised", "example/product")] }, { show: ["supervised", forRepo("example/product")], commands: "supervised", hook: "supervised" }],
    ["an older grant for the same scope gives no authority under a newer one", { session: supervised, events: [repoGrant("full", "example/product"), repoGrant("supervised", "example/product", later)] }, { show: ["supervised", forRepo("example/product", later)], commands: "supervised", hook: "supervised" }],
    ["the thread's own grant comes before the repository's", { session: supervised, grants: [grant("auto")], events: [repoGrant("full", "example/product", later)] }, { show: ["auto", granted()], commands: "auto", hook: "auto" }],
    ["without a thread id, the repository's grant counts and an agent decides nothing", { session: supervised, thread: null, events: [repoGrant("auto", "example/product")] }, { show: ["auto", forRepo("example/product")], commands: `auto | ${noThread}`, hook: "auto" }],
  ])("%s", async (_name, given, expected) => {
    expect((await threePlaces(given)).answers).toEqual(expected);
  });

  test("show names the repository it answered for", async () => {
    const at = await machine({ session: supervised, events: [repoGrant("full", "other/*")] });
    const printed: string[] = [];
    await modeCommand(["show", "--repo", "other/tools"], { home: at.pr.home, cwd: at.pr.repository, env: at.pr.env, print: (text) => printed.push(text), threads: at.threads, threadWords: at.words });
    expect(printed).toEqual([`Mode: Full\nfrom: ${forRepo("other/*")}\nrepository: other/tools\nlabel: mode:full`]);
  });
});

describe("the merge hook resolves a mode for each repository of one call", () => {
  const both = `${merge(product)} && ${merge(tools)}`;
  const holding = (modes: string) => ({ session: { ...auto, "pull-requests.repoModes": modes }, passes: [product, tools] });

  test("one call over two repositories with different defaults, each with an onEnd pass, counts each pass by its own repository's mode", async () => {
    const at = await machine(holding("example/product=supervised, other/tools=full"));
    expect(await hookSays(at, both)).toBe(missingAt(product, at.head));
  });

  test("the repository in mode auto holds its gap while the one in mode full merges its own", async () => {
    const at = await machine(holding("example/product=full, other/tools=auto"));
    expect(await hookSays(at, both)).toBe(heldAt(tools, at.head));
  });

  test("two repositories in mode auto each hold their gap, in the order the call names them", async () => {
    const at = await machine(holding("example/product=auto, other/tools=auto"));
    expect(await hookSays(at, `${merge(tools)} && ${merge(product)}`)).toBe(heldText(`${layer(tools, at.head)} (🤖 d-agent-7 for live-run); ${layer(product, at.head)} (🤖 d-agent-42 for live-run)`));
  });

  test("a missing pass in one repository wins over a held gap in the other", async () => {
    const at = await machine(holding("example/product=supervised, other/tools=auto"));
    expect(await hookSays(at, both)).toBe(missingAt(product, at.head));
  });

  test("the thread's own heard full grant covers both repositories over their defaults", async () => {
    const at = await machine({ ...holding("example/product=supervised, other/tools=supervised"), ...heard("full") });
    expect(await hookSays(at, both)).toBeUndefined();
  });
});

describe("an unread decision ledger in the merge hook", () => {
  const localPass = async ({ pr, head }: At) => (await startGateRun(pr.home, { ...product, commit: head }, new Date(at)))({ code: 0, reason: "every proof is in", onEnd: true });

  test("on the target path, a local pass that counts under the defaults is refused for the unread ledger", async () => {
    const at = await machine({ session: full, ledger: "unreadable" });
    await localPass(at);
    expect(await hookSays(at)).toBe(unreadText("example/product"));
  });

  test("on the target path, a local onEnd pass is refused for the unread ledger whatever the default", async () => {
    const at = await machine({ session: supervised, ledger: "unreadable" });
    await localPass(at);
    expect(await hookSays(at)).toBe(unreadText("example/product"));
  });

  test("on the exempt path, the unread ledger refuses the merge whatever the mode", async () => {
    for (const session of [full, supervised]) {
      const at = await machine({ session: { ...session, "guards.merge-gate-exempt": "example/*" }, ledger: "unreadable" });
      expect(await hookSays(at)).toBe(unreadText("example/product"));
    }
  });

  test("on the target path, mode supervised holds a gap an agent accepted in mode auto", async () => {
    const place = await machine({ session: supervised, passes: [], events: [agentGap(product)] });
    appendFileSync(ledgerPath(place.pr.home), `${JSON.stringify({ type: "gate", repository: product.repository, pr: product.pr, commit: place.head, passed: true, machine: "box", at, agentGaps: ["d-agent-42"], seenGaps: ["d-agent-42"] })}\n`);
    expect(await hookSays(place)).toBe(heldAt(product, place.head));
  });
});

describe("the proof and decision commands read the grant once a run, at the first call that needs a mode, and the repository default at each call", () => {
  const later = "2026-10-25T09:00:00.000Z";
  const grantLater = ({ pr }: At, mode: Mode) => appendFileSync(ledgerPath(pr.home), `${JSON.stringify(grant(mode, "thread-1", "thread-1", later))}\n`);

  test("each run of the proof and decision entry files reads the grant once: it inherits the parent's full grant through T3, keeps it when an own supervised grant lands after that read, takes one that landed before it, and the next run takes the new grant", async () => {
    const at = await machine({ session: supervised, ...heard("full", "thread-0") });
    const stub = await startT3Stub({ shell: { projects: [], threads: [thread("thread-0"), thread("thread-1", "thread-0")] }, turnItems: { "thread-1": [] } });
    try {
      mkdirSync(join(at.pr.home, ".t3/userdata"), { recursive: true });
      copyFileSync(join(stub.home, ".t3/userdata/server-runtime.json"), join(at.pr.home, ".t3/userdata/server-runtime.json"));
      const ledger = ledgerPath(at.pr.home);
      const landing = join(at.pr.home, "landing");
      mkdirSync(landing);
      const landed = join(landing, "landed");
      writeFileSync(join(landing, "grant.jsonl"), `${JSON.stringify(grant("supervised", "thread-1", "thread-1", later))}\n`);
      writeFileSync(join(landing, "gh"), `#!/bin/sh\n[ -f "${landed}" ] || { cat "${join(landing, "grant.jsonl")}" >> "${ledger}"; : > "${landed}"; }\nexec "${join(at.pr.env.PATH!.split(":")[0]!, "gh")}" "$@"\n`, { mode: 0o755 });
      const entry = async (path: string, file: string, ...args: string[]) => {
        const child = Bun.spawn([process.execPath, join(import.meta.dir, "../commands", file), ...args], { cwd: at.pr.repository, env: { ...at.pr.env, HOME: at.pr.home, PATH: path }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return code === 0 ? stdout.trim().split("\n").at(-1) : stderr.trim().replace(/^hedge: /, "");
      };
      const named = ["--repo", product.repository, "--pr", String(product.pr)];
      const calls: [string, ...string[]][] = [
        ["proof.ts", "review-start", ...named, "--scope", "fixes", "--base", "HEAD", "--override", '2026-10-25 "Run one more round"', "--thread", "thread-1"],
        ["proof.ts", "gap", ...named, "--kind", "prod-shape", "--reason", reason],
        ["decision.ts", "record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", gapQuestion(product), "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows"],
      ];
      const run = async (path: string, [file, ...args]: [string, ...string[]]) => {
        const before = readFileSync(ledger, "utf8");
        rmSync(landed, { force: true });
        const answer = await entry(path, file, ...args);
        const recorded = await recordedIn(at.pr.home, product);
        const grantLanded = existsSync(landed);
        writeFileSync(ledger, before);
        return file === "decision.ts" ? { grantLanded, recorded } : { grantLanded, answer };
      };
      const runs = async (path: string) => {
        const answers = [];
        for (const call of calls) answers.push(await run(path, call));
        return answers;
      };
      expect(await runs(at.pr.env.PATH!)).toEqual([{ grantLanded: false, answer: overrideRefused }, { grantLanded: false, answer: decideGap(product) }, { grantLanded: false, recorded: "recorded" }]);
      expect(await runs(`${landing}:${at.pr.env.PATH}`)).toEqual([{ grantLanded: true, answer: overrideUnheard }, { grantLanded: true, answer: decideGap(product) }, { grantLanded: true, recorded: "recorded" }]);
      appendFileSync(ledger, readFileSync(join(landing, "grant.jsonl")));
      expect(await runs(at.pr.env.PATH!)).toEqual([{ grantLanded: false, answer: overrideUnheard }, { grantLanded: false, answer: askGap(product) }, { grantLanded: false, recorded: "exit 0 without an accepted gap in the ledger" }]);
    } finally { await stub.stop(); }
  });

  test("without a grant, one startup reads each call's repository default", async () => {
    const at = await machine({ session: { ...auto, "pull-requests.repoModes": "other/tools=full" } });
    expect(await commandsRead(at, product)).toBe("auto");
    expect(await commandsRead(at, tools)).toBe("full");
  });

  test("with a grant, the startup grant wins over each call's repository default", async () => {
    const at = await machine({ session: { ...auto, "pull-requests.repoModes": "other/tools=full" }, ...heard("auto") });
    expect(await commandsRead(at, tools)).toBe("auto");
  });
});

describe("the repository each place resolves the default for", () => {
  test("a PR in another repository than the checkout's origin: show answers for the checkout unless --repo names it, the commands and the hook for the PR's", async () => {
    const given: Machine = { session: { ...auto, "pull-requests.repoModes": "other/tools=full" }, passes: [tools] };
    const at = await machine(given);
    expect(await showReads(at)).toEqual(["auto", "the profile default"]);
    expect((await threePlaces(given, tools)).answers).toEqual({ show: ["full", "the default of other/tools"], commands: "full", hook: "full" });
  });

  test("with no repository known, show takes the profile default over the repository's", async () => {
    const at = await machine({ session: { ...auto, "pull-requests.repoModes": "example/product=full" } });
    expect(await showReads(at)).toEqual(["full", "the default of example/product"]);
    const printed: string[] = [];
    await modeCommand(["show"], { home: at.pr.home, cwd: at.pr.home, env: at.pr.env, print: (text) => printed.push(text), threads: at.threads, threadWords: at.words });
    expect(printed).toEqual(["Mode: Auto\nfrom: the profile default\nrepository: unknown\nlabel: mode:auto"]);
  });
});

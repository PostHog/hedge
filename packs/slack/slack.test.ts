import { afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AvailableSource, ModelRow } from "../../src/pack/types.ts";
import { gitEnv, spawnGit, tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";
import { t3CliRunner, t3Threads, UnansweredLaunch, type ShellThread } from "../../src/integrations/t3/index.ts";
import { startT3Stub, type T3Stub } from "../../src/integrations/t3/testing.ts";
import type { Threads } from "../../src/sdk/index.ts";
import { secretStore } from "../../src/runner/context.ts";
import { restoreSlackStarts } from "./lib/trigger.ts";
import { recordedSlackStart } from "../base/lib/slack-started.ts";
import { startedFromSlack } from "../pull-requests/lib/mode.ts";
import { mentionIn, reactionAdded } from "../../slack-router/fake-slack.ts";
import { startTestRouter } from "../../slack-router/test-hub.ts";
import type { RouterWriteAction } from "../../slack-router/wire.ts";
import { launcher, listen, listenUntilSignalled, ownerOf, slackTrigger, type SlackCommandDeps } from "./lib/command.ts";
import { replySocketPath } from "./lib/reply.ts";
import { credentialClaims, fingerprintOf, issueCredential } from "../../slack-router/credential.ts";
import { toBase64Url } from "../../slack-router/wire.ts";
import { EventEmitter } from "node:events";
import { launchHere, launchOnBox, launchOnNodes, spawnRunner, type Run } from "./lib/launch.ts";
import { clockSkewMs, markOf } from "./lib/marker.ts";
import { markSource } from "./lib/shared.ts";
import { renewalWatch } from "./lib/shared-link.ts";
import { SlackRefusal, wait, type SlackApi } from "./lib/slack.ts";
import { replyTokensOf, takeTurn, UnsafeTriggerState, upgradeOwnAppState, type Captured, type Share, type Shared, type Started, type TriggerDeps } from "./lib/trigger.ts";
import type { ReadThread } from "./lib/thread-read.ts";
import { pairHome } from "./router-testing.ts";
import { slackWorkspace, startSlackGateway, startSlackStub, startThreadGateway, type Message, type SlackGateway } from "./testing.ts";
import { remoteLauncher } from "../../src/hub/ssh.ts";
import { main, packEnvironment } from "../../src/cli.ts";
import { repoRoot } from "../../src/testing/cli.ts";

const temp = tempDirs();
const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  temp.cleanup();
});

const ownerId = "U0OWNER";
const botId = "U0HEDGEBOT";
const owner = { name: "Nora Example", slackUserId: ownerId, emoji: "t3code" };
const paired = { team: "T0TEAM", user: ownerId, botId };
const models: ModelRow[] = [{ role: "implementation", work: "Build", provider: "claude", model: "claude-opus-5-6", effort: "high" }];
const settings = (extra: Record<string, unknown> = {}) => JSON.stringify({ "slack.userId": ownerId, "base.startFloorGigabytes": 25, ...extra });
const gigabytes = (count: number) => () => count * 1024 ** 3;
const statePath = (home: string) => join(home, ".local/state/hedge/slack/slack-trigger.json");
const granted = async () => true;
const day = 86_400_000;
const withoutTime = (line: string) => line.replace(/^\S+ /, "");

function processes(answers: (argv: string[], input?: string) => { code: number; stdout: string; stderr?: string } | undefined = () => undefined) {
  const calls: Array<{ argv: string[]; input?: string; timeoutMs?: number }> = [];
  const run: Run = async (argv, input, options) => {
    calls.push({ argv, input, ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
    if (argv.join(" ") === "git config --get user.name") return { code: 0, stdout: "Nora Example\n", stderr: "" };
    const answer = answers(argv, input);
    return answer ? { stderr: "", ...answer } : { code: 127, stdout: "", stderr: `${argv[0]}: not found` };
  };
  return { calls, run };
}

const sshLaunches = (calls: Array<{ argv: string[]; input?: string }>) => calls.filter((call) => call.argv[0] === "ssh" && call.argv.at(-1)!.endsWith("slack-trigger launch"));

async function boxWithT3() {
  let next = 0;
  let freeGigabytes = 50;
  let loseLaunchAnswer = false;
  const t3 = await startT3Stub({
    shell: { projects: [], threads: [] },
    environmentId: "env-here",
    rpc: (tag) => (tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" ? { threadId: `thread-${++next}` } : undefined),
    loseAnswer: (tag) => tag === "orchestration.launchThread" && loseLaunchAnswer,
  });
  stops.push(() => t3.stop());
  const answers: string[] = [];
  const receive = async (input: string) => {
    const deps = commandDeps(temp.make("box-home-"), { threads: t3Threads(models, { home: t3.home }), freeBytes: () => freeGigabytes * 1024 ** 3, readStdin: async () => input });
    const code = await slackTrigger(["launch"], deps);
    answers.push(deps.printed.at(-1)!);
    return { code, stdout: `${deps.printed.at(-1)}\n`, stderr: "" };
  };
  const set = (gigabytes: number, losesAnswer: boolean) => void ([freeGigabytes, loseLaunchAnswer] = [gigabytes, losesAnswer]);
  return { receive, answers, set, threads: () => t3.threads.map((thread) => thread.id) };
}

async function t3Server() {
  let next = 0;
  const stub: T3Stub = await startT3Stub({
    shell: { projects: [], threads: [] },
    environmentId: "env-here",
    rpc: (tag) => (tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" ? { threadId: `thread-${++next}` } : undefined),
  });
  stops.push(() => stub.stop());
  return stub;
}

function commandDeps(home: string, extra: Partial<SlackCommandDeps> = {}) {
  const printed: string[] = [];
  const waiters = new Set<() => void>();
  const until = (check: (lines: string[]) => boolean) =>
    new Promise<void>((resolve) => {
      const wake = () => void (check(printed) && (waiters.delete(wake), resolve()));
      waiters.add(wake);
      wake();
    });
  const deps: SlackCommandDeps = {
    env: { HEDGE_SETTINGS: settings(), HEDGE_ENGINE_DIR: "/opt/fleet-engine" }, home, freeBytes: gigabytes(100), slackUserId: () => ownerId, slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, ".local/state/hedge/slack"), threads: t3Threads(models, { home }),
    print: (line) => (printed.push(line), waiters.forEach((wake) => wake())), readStdin: async () => "", every: () => () => {}, sleep: async () => {}, onHub: true, ...extra,
  };
  return Object.assign(deps, { printed, until });
}

const unpaired = (lines: string[]) => lines.some((line) => line.includes("the shared Slack app passes no marks to this hub"));

async function runUnpaired(home: string, extra: Partial<SlackCommandDeps> = {}) {
  const stop = new AbortController();
  const deps = commandDeps(home, { stop: stop.signal, run: processes().run, ...extra });
  const running = listen(deps);
  await deps.until(unpaired);
  stop.abort();
  await running;
  return deps.printed.map(withoutTime);
}

type Said = { user: string; ts: string; text: string; thread_ts?: string; app_id?: string };
type MarkedRig = { said?: (ts: string) => Said | undefined; written?: (line: string) => Promise<void> | void; refuses?: (action: RouterWriteAction) => boolean; readThread?: ReadThread };
const partsText = (action: RouterWriteAction) => (action.action === "ephemeral" ? action.parts.map((part) => ("url" in part ? `<${part.url}|${part.label}>` : part.text)).join("") : "");
const shownWrite = (eventId: string, action: RouterWriteAction) => (action.action === "ephemeral" ? `reply ${partsText(action)}` : action.action === "react" || action.action === "agent-react" ? `:${action.emoji}: on ${eventId}` : action.action === "unreact" ? `removed :${action.emoji}: on ${eventId}` : action.action === "retire-status" ? `retire-status ${action.statusKey}` : action.action === "unmute" ? `unmute on ${eventId}` : `${action.action} ${action.text}`);

function marked(base: Omit<TriggerDeps, "slack" | "router" | "paired">, rig: MarkedRig = {}) {
  const mentions = new Set<string>();
  const said = rig.said ?? ((ts: string) => ({ user: ownerId, ts, text: "why? :t3code:" }));
  const slack: SlackApi = async (method, args) => {
    if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/archives/C1/p1" };
    if (method !== "reactions.get") return {};
    const message = said(args.timestamp!);
    if (!message) throw new SlackRefusal("reactions.get", "message_not_found");
    return { type: "message", message: { ...message, text: mentions.has(message.ts) ? `<@${botId}> ${message.text}` : message.text, reactions: [{ name: deps.owner.emoji, users: [ownerId] }, { name: deps.owner.captureEmoji ?? "brain", users: [ownerId] }] } };
  };
  const router = {
    write: async (eventId: string, action: RouterWriteAction) => {
      if (rig.refuses?.(action)) return { ok: false as const, code: "denied" as const };
      await rig.written?.(shownWrite(eventId, action));
      return { ok: true as const };
    },
    readThread: rig.readThread ?? (async () => Promise.reject(new Error("this test reads no thread"))),
  };
  const deps: TriggerDeps = { ...base, slack, router, paired };
  const source = () => markSource(deps);
  const mark = async (ts: string, emoji?: string) => {
    if (!emoji) mentions.add(ts);
    const event_ts = (deps.now() / 1000).toFixed(6);
    const event = emoji
      ? { type: "reaction_added", user: ownerId, reaction: emoji, item: { type: "message", channel: "C1", ts }, event_ts }
      : { type: "app_mention", user: ownerId, channel: "C1", ts, event_ts };
    const admitted = await source().admit(event, granted, ts);
    if (admitted.outcome === "accepted") await admitted.work;
    return admitted.outcome;
  };
  return { deps, mark, retry: () => source().retry(), sync: () => source().sync() };
}

describe("which Slack marks start a thread", () => {
  const at = "1700000000.000100";
  const now = 1_700_000_000_000;
  const reactionBy = (user: string, name: string) => ({ type: "reaction_added", user, reaction: name, item: { type: "message", channel: "C1", ts: "1.1" }, event_ts: at });
  const reactionMark = (emoji: string) => ({ channel: "C1", ts: "1.1", mark: { team: "T0TEAM", user: ownerId, at, marker: "reaction" as const, emoji } });

  test("only the owner's own reaction with the trigger emoji, or the owner's mention of the shared bot, counts", () => {
    expect(markOf(reactionBy(ownerId, "t3code"), owner, paired, now)).toEqual(reactionMark("t3code"));
    expect(markOf(reactionBy("U0OTHER", "t3code"), owner, paired, now)).toBeUndefined();
    expect(markOf(reactionBy(ownerId, "eyes"), owner, paired, now)).toBeUndefined();
    expect(markOf({ type: "message", user: ownerId, channel: "C1", ts: "1.2", text: "fix it :t3code:", event_ts: at }, owner, paired, now)).toBeUndefined();
    expect(markOf({ type: "app_mention", user: ownerId, channel: "C1", ts: "1.5", text: `<@${botId}> look`, event_ts: at }, owner, paired, now)).toEqual({ channel: "C1", ts: "1.5", mark: { team: "T0TEAM", user: ownerId, at, marker: "mention", botId } });
    expect(markOf({ type: "app_mention", user: "U0OTHER", channel: "C1", ts: "1.6", text: `<@${botId}> look`, event_ts: at }, owner, paired, now)).toBeUndefined();
  });

  test("a slack.emoji other than the default starts threads, and :t3code: then does not", () => {
    const eye = { ...owner, emoji: "eye" };
    expect(markOf(reactionBy(ownerId, "eye"), eye, paired, now)).toEqual(reactionMark("eye"));
    expect(markOf(reactionBy(ownerId, "t3code"), eye, paired, now)).toBeUndefined();
  });

  test("a reaction with a skin tone of the trigger emoji counts", () => {
    const thumbsUp = { ...owner, emoji: "+1" };
    expect(markOf(reactionBy(ownerId, "+1::skin-tone-2"), thumbsUp, paired, now)).toEqual(reactionMark("+1"));
    expect(markOf(reactionBy(ownerId, "+1_tone"), thumbsUp, paired, now)).toBeUndefined();
  });

  test("without the context library, :brain: is no mark, and slack.captureEmoji picks another emoji", () => {
    expect(markOf(reactionBy(ownerId, "brain"), owner, paired, now)).toBeUndefined();
    const books = { ...owner, captureEmoji: "books" };
    expect(markOf(reactionBy(ownerId, "brain"), books, paired, now)).toBeUndefined();
    expect(markOf(reactionBy(ownerId, "books"), books, paired, now)).toEqual(reactionMark("books"));
  });
});

describe("hedge slack-trigger run", () => {
  const person = { team: "T0000000001", user: "U0000000001" };
  const sharedBot = "U0000000BOT";

  async function pairedHub(thread: Message[], extra: (home: string) => Partial<SlackCommandDeps> = () => ({})) {
    const router = await startTestRouter({ start: Date.now() });
    stops.push(router.stop);
    const slack = startSlackStub(thread, person.user, undefined, person.team);
    stops.push(slack.stop);
    const home = temp.make("home-");
    await pairHome(home, router, slack.base, person);
    const env = (more: Record<string, unknown> = {}) => ({ HEDGE_SETTINGS: settings({ "slack.userId": person.user, "slack.sharedBotId": sharedBot, "slack.router": router.router.url.href, ...more }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" });
    const stop = new AbortController();
    const deps = commandDeps(home, { env: env(), slackUserId: () => person.user, slackBase: slack.base, now: router.clock.now, stop: stop.signal, run: processes().run, ...extra(home) });
    const markAt = (ts: string, atMs: number, emoji = "t3code") => router.slack.send(reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: emoji, item: { type: "message", channel: "C1", ts }, event_ts: `${Math.floor(atMs / 1000)}.${String(atMs % 1000).padStart(3, "0")}001` } }));
    const mark = (ts: string, emoji = "t3code") => markAt(ts, Date.now() - 60_000, emoji);
    const replies = () => router.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.text);
    const start = async () => {
      const running = listen(deps);
      await deps.until((lines) => lines.some((line) => line.includes("connected to the shared Slack app")));
      return async () => (stop.abort(), await running);
    };
    const mention = (ts: string) => router.slack.send(mentionIn(person.team, person.user, { channel: "C1", ts, event_ts: (router.clock.now() / 1000).toFixed(6) }));
    return { router, slack, home, deps, env, mark, markAt, mention, replies, start };
  }

  test("with the Boxes workflow on, a thread starts on the next box from the pool", async () => {
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "claimed box-7 from the pool\nbox-7 env-box-7\n" };
      if (argv.slice(1).join(" ") === "box run box-7 -- hedge slack-trigger title") return { code: 0, stdout: `${JSON.stringify({ title: "Check the deploy" })}\n` };
      if (argv.slice(1, 4).join(" ") === "box run box-7") return { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` };
      return undefined;
    });
    const hub = await pairedHub([{ user: person.user, ts: "200.1", text: `<@${sharedBot}> deploy check` }], () => ({ run: hedge.run }));
    hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
    const told = hub.router.slackApi.holdBot("chat.postEphemeral");
    const end = await hub.start();
    await hub.mention("200.1");
    await told.callArrived;
    told.release();
    await end();

    const ran = hedge.calls.filter((call) => call.argv[0] === "/opt/fleet-engine/hedge");
    expect(ran.map((call) => call.argv.slice(1).join(" "))).toEqual(["box spawn", "box run box-7 -- hedge slack-trigger launch", "box run box-7 -- hedge slack-trigger title"]);
    expect(JSON.parse(ran[1]!.input!)).toMatchObject({ title: "Slack: deploy check", prompt: expect.stringContaining(`> <@${sharedBot}> deploy check`) });
    expect(JSON.parse(ran[2]!.input!)).toEqual({ threadId: "thread-on-box" });
    expect(hub.replies()).toEqual(["Started <https://app.t3.codes/threads/env-box-7/thread-on-box|Check the deploy> on box-7."]);
  });

  test("with slack.nodes set, threads start on those nodes in turn over SSH, even while Boxes is on, and no box is spawned", async () => {
    let launched = 0;
    const hedge = processes((argv, input) => {
      if (argv[0] !== "ssh") return undefined;
      if (argv.at(-1)!.endsWith("slack-trigger title")) return { code: 0, stdout: `${JSON.stringify({ title: `Generated on ${argv.at(-2)} for ${JSON.parse(input!).threadId}` })}\n` };
      return { code: 0, stdout: `${JSON.stringify({ threadId: `t-${++launched}`, url: `https://app.t3.codes/threads/env-${argv.at(-2)}/t-${launched}` })}\n` };
    });
    const said = (ts: string, text: string): Message => ({ user: person.user, ts, text: `<@${sharedBot}> ${text}`, alone: true });
    const hub = await pairedHub([said("210.1", "first :t3code:"), said("210.2", "second :t3code:"), said("210.3", "third :t3code:")], () => ({ run: hedge.run }));
    hub.deps.env = hub.env({ "slack.nodes": "devbox-1 devbox-2", "hub.boxTemplate": "devbox" });
    const end = await hub.start();
    for (const ts of ["210.1", "210.2", "210.3"]) {
      const told = hub.router.slackApi.holdBot("chat.postEphemeral");
      await hub.mention(ts);
      await told.callArrived;
      told.release();
    }
    await end();

    const ssh = sshLaunches(hedge.calls);
    expect(ssh.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2", "devbox-1"]);
    expect(ssh[0]!.argv.at(-1)).toEndWith(`${remoteLauncher} slack-trigger launch`);
    expect(ssh[0]!.argv).toContain("BatchMode=yes");
    expect(JSON.parse(ssh[0]!.input!)).toMatchObject({ title: "Slack: first", commandId: expect.any(String) });
    expect(hedge.calls.some((call) => call.argv.includes("box"))).toBe(false);
    expect(hub.replies()).toEqual([
      "Started <https://app.t3.codes/threads/env-devbox-1/t-1|Generated on devbox-1 for t-1> on devbox-1.",
      "Started <https://app.t3.codes/threads/env-devbox-2/t-2|Generated on devbox-2 for t-2> on devbox-2.",
      "Started <https://app.t3.codes/threads/env-devbox-1/t-3|Generated on devbox-1 for t-3> on devbox-1.",
    ]);
  });

  test("refuses a slack.nodes entry that is not a node's SSH name, or that names a box", async () => {
    const home = temp.make("home-");
    for (const nodes of ["devbox-1 -oProxyCommand=x", "box-lane", "Devbox_1"]) {
      await expect(listen(commandDeps(home, { run: processes().run, stop: AbortSignal.abort(), env: { HEDGE_SETTINGS: settings({ "slack.nodes": nodes }) } }))).rejects.toThrow("slack.nodes names");
    }
  });

  test("starts no thread on a disk below the start floor, logs why, and names the devbox with the most room", async () => {
    const t3 = await t3Server();
    const hub = await pairedHub([{ user: person.user, ts: "300.1", text: `<@${sharedBot}> full disk` }], () => ({ threads: t3Threads(models, { home: t3.home }), freeBytes: gigabytes(3) }));
    mkdirSync(join(hub.home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(hub.home, ".local/state/hedge/disk-free.json"), JSON.stringify({ checkedAt: new Date().toISOString(), boxes: { "devbox-small": 30 * 1024 ** 3, "devbox-big": 200 * 1024 ** 3 } }));
    const told = hub.router.slackApi.holdBot("chat.postEphemeral");
    const end = await hub.start();
    await hub.mention("300.1");
    await told.callArrived;
    told.release();
    await end();

    expect(t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread")).toEqual([]);
    const failure = hub.deps.printed.find((line) => line.includes("C1:300.1:message: launch failed:"));
    expect(failure).toContain("3.0G free, below the 25G floor");
    expect(failure).toContain("devbox-big has 200.0G free");
    expect(hub.replies()).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  });

  test("on a new pairing, connects with it in the same process and still finishes the launch it already started", async () => {
    const boxAsked = Promise.withResolvers<void>();
    const boxAnswer = Promise.withResolvers<void>();
    const hedge = processes((argv) => (argv.slice(1).join(" ") === "box spawn" ? { code: 0, stdout: "box-7 env-box-7\n" } : undefined));
    const run: Run = async (argv, input) => {
      if (argv.slice(1, 4).join(" ") !== "box run box-7" || argv.at(-1) === "title") return hedge.run(argv, input);
      boxAsked.resolve();
      await boxAnswer.promise;
      return { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n`, stderr: "" };
    };
    const minute = Promise.withResolvers<() => void>();
    const hub = await pairedHub([{ user: person.user, ts: "300.1", text: "slow box :t3code:", reactions: [{ name: "t3code", users: [person.user] }] }], () => ({ run, every: (work, ms) => (ms === 60_000 && minute.resolve(work), () => {}) }));
    hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
    const stop = new AbortController();
    hub.deps.stop = stop.signal;
    let ended = false;
    const running = listen(hub.deps).then(() => void (ended = true));
    const connections = (lines: string[]) => lines.filter((line) => line.includes("connected to the shared Slack app")).length;
    await hub.deps.until((lines) => connections(lines) === 1);
    await hub.mark("300.1");
    await boxAsked.promise;
    await pairHome(hub.home, hub.router, hub.slack.base, person);
    (await minute.promise)();
    await hub.deps.until((lines) => connections(lines) === 2);
    boxAnswer.resolve();
    await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:300.1:message: started thread-on-box on box-7")));
    const endedBeforeStop = ended;
    stop.abort();
    await running;

    expect(endedBeforeStop).toBe(false);
    expect(hub.deps.printed.map(withoutTime)).toContain("the pairing with the shared Slack app changed: connecting with the new pairing");
    expect(JSON.parse(readFileSync(statePath(hub.home), "utf8")).pending).toEqual({});
  });

  const boxRun = () =>
    processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-7 env-box-7\n" };
      if (argv.slice(1).join(" ") === "box run box-7 -- hedge slack-trigger title") return { code: 0, stdout: `${JSON.stringify({ title: "Started" })}\n` };
      if (argv.slice(1, 4).join(" ") === "box run box-7") return { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` };
      return undefined;
    });
  const boxLaunches = (hedge: ReturnType<typeof processes>) => hedge.calls.filter((call) => call.argv.slice(1).join(" ") === "box run box-7 -- hedge slack-trigger launch").map((call) => JSON.parse(call.input!).prompt as string);
  const ownMark = (ts: string, emoji = "t3code") => ({ user: person.user, ts, text: `message ${ts}`, reactions: [{ name: emoji, users: [person.user] }] });

  test("after the upgrade, a mark the old Slack app already started or saved comes back from the router and does nothing, while a mark on an untouched message starts a thread", async () => {
    const hedge = boxRun();
    const handler = "/opt/context/slack-capture.ts";
    const hub = await pairedHub([ownMark("300.1"), ownMark("400.1", "brain"), ownMark("500.1")], () => ({ run: hedge.run }));
    hub.deps.env = { ...hub.env({ "hub.boxTemplate": "devbox" }), HEDGE_HANDLERS: JSON.stringify({ "slack-capture": handler }) };
    const path = statePath(hub.home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ handled: { "C1:300.1": Date.now() - 60_000 }, pending: {}, followed: { "C1:400.1": { channel: "C1", threadTs: "400.1", latestTs: "400.1", failures: 0, shared: [] } } }));
    const end = await hub.start();
    await hub.mark("300.1");
    await hub.mark("400.1", "brain");
    await hub.mark("500.1");
    await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:500.1:message: started thread-on-box on box-7")));
    await end();

    expect(boxLaunches(hedge)).toEqual([expect.stringContaining("message 500.1")]);
    expect(hedge.calls.some((call) => call.argv.includes(handler))).toBe(false);
    expect(hub.router.slackApi.botCalls.filter((call) => ["300.1", "400.1"].includes(String(call.args.timestamp)))).toEqual([]);
  });

  test("a mark that comes on the old connection right after this hub was paired again is left to the new connection, which starts it once", async () => {
    const hedge = boxRun();
    const hub = await pairedHub([ownMark("600.1")], () => ({ run: hedge.run }));
    hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
    const end = await hub.start();
    await hub.deps.secrets.write("shared", `${(await hub.deps.secrets.read("shared"))!.trimEnd()}\n\n`);
    await hub.mark("600.1");
    await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:600.1:message: started thread-on-box on box-7")));
    await end();

    expect(hub.deps.printed.map(withoutTime).filter((line) => line.includes("old connection"))).toEqual(["shared Slack app: this hub was paired again, so the old connection takes no more marks and leaves them to the new pairing"]);
    expect(hub.deps.printed.filter((line) => line.includes("connected to the shared Slack app"))).toHaveLength(2);
    expect(boxLaunches(hedge)).toEqual([expect.stringContaining("message 600.1")]);
  });

  test("a renewed credential saved beside the pairing by hand wakes the trigger, which connects with it", async () => {
    const minutes: Array<() => void> = [];
    const hub = await pairedHub([], () => ({ every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
    const end = await hub.start();
    await hub.deps.secrets.write("shared.renewal", `${JSON.stringify({ credential: "not-a-credential" })}\n`);
    minutes[0]!();
    await hub.deps.until((lines) => lines.filter((line) => line.includes("connected to the shared Slack app")).length === 2);
    await end();

    expect(hub.deps.printed.map(withoutTime)).toContain("the pairing with the shared Slack app changed: connecting with the new pairing");
  });

  test("SIGTERM stops the trigger, which removes reply.sock and its signal handlers", async () => {
    const hub = await pairedHub([]);
    const signals = new EventEmitter();
    const running = listenUntilSignalled(hub.deps, signals);
    await hub.deps.until((lines) => lines.some((line) => line.includes("connected to the shared Slack app")));
    const socket = replySocketPath(hub.deps.stateDir);
    const servedBeforeStop = lstatSync(socket).isSocket();
    signals.emit("SIGTERM");
    await running;

    expect([servedBeforeStop, existsSync(socket), signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([true, false, 0, 0]);
  });

  test("checks the pairing's token with Slack before it takes marks, and while Slack cannot be reached keeps running and tries again at the next minute", async () => {
    const minutes: Array<() => void> = [];
    const hub = await pairedHub([], () => ({ slackBase: "http://127.0.0.1:9/api", every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
    const stop = new AbortController();
    hub.deps.stop = stop.signal;
    let ended = false;
    const running = listen(hub.deps).then(() => void (ended = true));
    await hub.deps.until((lines) => lines.some((line) => line.includes("could not reach Slack")));
    while (!minutes.length) await Bun.sleep(0);
    const connectedBeforeSlack = hub.deps.printed.some((line) => line.includes("connected to the shared Slack app"));
    hub.deps.slackBase = hub.slack.base;
    await minutesUntilConnected(hub.deps, minutes[0]!);
    const endedBeforeStop = ended;
    stop.abort();
    await running;

    expect([connectedBeforeSlack, endedBeforeStop]).toEqual([false, false]);
    expect(hub.deps.printed.map(withoutTime).filter((line) => line.includes("could not reach Slack"))).toEqual(["the shared Slack app passes no marks to this hub yet, because Hedge could not reach Slack to check the pairing's token: it tries again every minute"]);
  });

  test("a check of the pairing's token whose Slack answer hangs ends at its deadline as unreachable, so the next minute checks again and connects", async () => {
    const asked = Promise.withResolvers<void>();
    const slackHangs = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked.resolve(), new Promise<Response>(() => {})) });
    stops.push(() => slackHangs.stop(true));
    const minutes: Array<() => void> = [];
    const deadlines: AbortController[] = [];
    const hub = await pairedHub([], () => ({ slackBase: `http://127.0.0.1:${slackHangs.port}/api`, slackDeadline: () => deadlines[deadlines.push(new AbortController()) - 1]!.signal, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
    const stop = new AbortController();
    hub.deps.stop = stop.signal;
    const running = listen(hub.deps);
    await asked.promise;
    deadlines.at(-1)!.abort();
    await hub.deps.until((lines) => lines.some((line) => line.includes("could not reach Slack")));
    hub.deps.slackBase = hub.slack.base;
    await minutesUntilConnected(hub.deps, minutes[0]!);
    stop.abort();
    await running;

    expect(hub.deps.printed.map(withoutTime).filter((line) => line.includes("could not reach Slack"))).toEqual(["the shared Slack app passes no marks to this hub yet, because Hedge could not reach Slack to check the pairing's token: it tries again every minute"]);
  });

  const minutesUntilConnected = async (deps: { printed: string[] }, minute: () => void) => {
    while (!deps.printed.some((line) => line.includes("connected to the shared Slack app"))) {
      minute();
      await Bun.sleep(0);
    }
  };

  for (const [name, answer] of [
    ["a 503 whose body is Slack's JSON", () => Response.json({ ok: false, error: "invalid_auth" }, { status: 503 })],
    ["a JSON null", () => Response.json(null)],
    ["an error Slack does not name as a refused token", () => Response.json({ ok: false, error: "internal_error" })],
  ] as const) {
    test(`takes ${name} from auth.test as Slack not answering, and tries again at the next minute`, async () => {
      const slackSays = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
      stops.push(() => slackSays.stop(true));
      const minutes: Array<() => void> = [];
      const hub = await pairedHub([], () => ({ slackBase: `http://127.0.0.1:${slackSays.port}/api`, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
      const stop = new AbortController();
      hub.deps.stop = stop.signal;
      const running = listen(hub.deps);
      await hub.deps.until((lines) => lines.some((line) => line.includes("could not reach Slack")));
      hub.deps.slackBase = hub.slack.base;
      await minutesUntilConnected(hub.deps, minutes[0]!);
      stop.abort();
      await running;

      expect(hub.deps.printed.filter((line) => line.includes("passes no marks"))).toHaveLength(1);
    });
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`${signal} stops the trigger while Slack holds its auth.test, and the mention pager's minute already runs`, async () => {
      const asked = Promise.withResolvers<void>();
      const held = Promise.withResolvers<Response>();
      const slackHolds = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked.resolve(), held.promise) });
      stops.push(() => (held.resolve(Response.json({ ok: true })), slackHolds.stop(true)));
      const minutes: Array<() => void> = [];
      const hub = await pairedHub([], () => ({ slackBase: `http://127.0.0.1:${slackHolds.port}/api`, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
      hub.deps.stop = undefined;
      const signals = new EventEmitter();
      const running = listenUntilSignalled(hub.deps, signals);
      await asked.promise;
      const minuteRuns = minutes.length;
      signals.emit(signal);
      await running;

      expect([minuteRuns, signals.listenerCount(signal)]).toEqual([1, 0]);
      expect(hub.deps.printed.filter((line) => line.includes("passes no marks"))).toEqual([]);
    });
  }

  test("hedge slack-trigger check passes a sound pairing, and fails a pairing whose keys or credential are damaged even while Slack accepts its token", async () => {
    const hub = await pairedHub([]);
    const saved = JSON.parse((await hub.deps.secrets.read("shared"))!);
    const check = async (pairing: Record<string, unknown>) => {
      await hub.deps.secrets.write("shared", JSON.stringify(pairing));
      hub.deps.printed.splice(0);
      return [await slackTrigger(["check"], hub.deps), ...hub.deps.printed];
    };
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const otherKey = toBase64Url(await crypto.subtle.exportKey("spki", other.publicKey));

    expect(await check(saved)).toEqual([0, `The shared Slack app answers for ${person.user} in ${person.team}, and its token only reads.`]);
    expect(await check({ ...saved, signingKey: otherKey })).toEqual([1, "The shared Slack app passes no marks to this hub, because the saved pairing cannot be read, or its keys do not match: run hedge slack-trigger pair on this hub."]);
    expect(await check({ ...saved, credential: issueCredential("a-key-0000000000000000000000000000000", credentialClaims({ ...person, fingerprint: fingerprintOf(otherKey), generation: 1 }, Date.now())) })).toEqual([1, "The shared Slack app passes no marks to this hub, because the saved router credential is not for this hub and your Slack account, or it expired: run hedge slack-trigger pair on this hub."]);
  });

  test("hedge slack-trigger check never prints a saved user that is not a Slack member ID, Slack's error text, or an exception", async () => {
    const secret = "leaky-secret-value";
    let refusal = secret;
    const slackSaysSecret = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: false, error: refusal }) });
    stops.push(() => slackSaysSecret.stop(true));
    const hub = await pairedHub([]);
    const saved = (await hub.deps.secrets.read("shared"))!;
    const said: string[] = [];
    const check = async () => (hub.deps.printed.splice(0), said.push(String(await slackTrigger(["check"], hub.deps)), ...hub.deps.printed));

    await hub.deps.secrets.write("shared", JSON.stringify({ ...JSON.parse(saved), user: secret }));
    await check();
    await hub.deps.secrets.write("shared", saved);
    hub.deps.slackBase = `http://127.0.0.1:${slackSaysSecret.port}/api`;
    await check();
    refusal = "token_revoked";
    await check();
    hub.deps.slackBase = "http://127.0.0.1:9/api";
    await check();

    expect(said).toEqual([
      "1",
      `The shared Slack app passes no marks to this hub, because the pairing is for another Slack account, not slack.userId ${person.user}: run hedge slack-trigger pair on this hub as yourself.`,
      "1",
      "Hedge could not verify the pairing's token with Slack. Run hedge slack-trigger check again later.",
      "1",
      "Slack did not accept the pairing's token. Run hedge slack-trigger pair on this hub.",
      "1",
      "Hedge could not verify the pairing's token with Slack. Run hedge slack-trigger check again later.",
    ]);
  });

  test("runs without a pairing, says how to pair, and keeps running until it stops", async () => {
    const home = temp.make("home-");
    const stop = new AbortController();
    const minute = Promise.withResolvers<() => void>();
    const deps = commandDeps(home, { stop: stop.signal, run: processes().run, every: (work) => (minute.resolve(work), () => {}) });
    let ended = false;
    const running = listen(deps).then(() => void (ended = true));
    await deps.until(unpaired);
    (await minute.promise)();
    await Promise.resolve();

    expect(ended).toBe(false);
    stop.abort();
    await running;
    expect(deps.printed.map(withoutTime)).toEqual(["the shared Slack app passes no marks to this hub, because this hub is not paired with it: run hedge slack-trigger pair on this hub"]);
  });

  test("names the old per-user Slack app's secret at start, without reading it", async () => {
    const home = temp.make("home-");
    const secret = join(home, ".config/hedge/secrets/slack/app");
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, "old-app-secret-content", { mode: 0o000 });

    const printed = await runUnpaired(home);

    expect(printed.filter((line) => line.includes("old per-user Slack app"))).toEqual(["Your old per-user Slack app secret is no longer used. Uninstall your T3Code - Nora Example app in Slack to revoke its token, then delete ~/.config/hedge/secrets/slack/app."]);
    expect(printed.join("\n")).not.toContain("old-app-secret-content");
  });

  test("drops the starts and saved threads an engine with the old Slack app left, says so once, warns about a start whose answer was lost, and keeps what the shared Slack app saved", async () => {
    const home = temp.make("home-");
    const path = statePath(home);
    const { afterLostAnswer } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/main-box-launch-lost.json"), "utf8"));
    const { followed: ownFollows } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/own-app-capture-state-on-main.json"), "utf8"));
    const unowned = { channel: "C1", threadTs: "650.1", latestTs: "650.1", failures: 0, markedBy: ownerId, startedAt: 1, source: "https://example.slack.com/archives/C1/p6501" };
    const routed = { channel: "C1", threadTs: "700.1", latestTs: "700.1", failures: 0, markedBy: ownerId, markedTeam: "T0TEAM", startedAt: 1, source: "https://example.slack.com/archives/C1/p7001", capturedHash: "a".repeat(64) };
    mkdirSync(dirname(path), { recursive: true });
    const neverRan = { trigger: { kind: "message", channel: "C1", ts: "5.5" }, since: 1700000000000 };
    const refused = { trigger: { kind: "message", channel: "C1", ts: "6.6" }, since: 1700000000000, commandId: "c6", refused: true };
    const leaky = { trigger: { kind: "message", channel: "C1", ts: "7.7" }, since: 1700000000000 };
    const doneAt = Date.now() - 60_000;
    writeFileSync(path, JSON.stringify({ ...afterLostAnswer, handled: { "C1:2.2": doneAt }, pending: { ...afterLostAnswer.pending, "C1:5.5": neverRan, "C1:6.6": refused, "leaky-secret-value": leaky }, followed: { ...ownFollows, "C1:650.1": unowned, "C1:700.1": routed } }));

    const first = await runUnpaired(home);
    const again = await runUnpaired(home);

    const oldApp = (lines: string[]) => lines.filter((line) => line.includes("old Slack app"));
    expect(oldApp(first)).toEqual([
      "stopped following 2 saved threads that your old Slack app saved, since only the shared Slack app updates saved threads now: wait 5 minutes after this upgrade, or up to 10 when this hub's clock runs ahead of Slack's, then react with your capture emoji on each again to follow them: C1:600.1, C1:650.1",
      "dropped 3 starts that your old Slack app queued, since only the shared Slack app starts threads now: mark each again to start them: C1:5.5, C1:6.6, (invalid message key)",
      "C1:1.1: your old Slack app may have started a T3 thread for this mark on box-8, but it lost T3's answer. Check T3 for that thread before you mark the message again. Before you do, wait 5 minutes after this upgrade, or up to 10 when this hub's clock runs ahead of Slack's",
    ]);
    expect(oldApp(again)).toEqual([]);
    expect(first.join("\n")).not.toContain("leaky-secret-value");
    const state = JSON.parse(readFileSync(path, "utf8"));
    expect([Object.keys(state.pending), Object.keys(state.followed), state.handled]).toEqual([[], ["C1:700.1"], { "C1:2.2:message": doneAt, "C1:2.2:reaction": doneAt }]);
    expect(Object.keys(state.upgraded).sort()).toEqual(["C1:1.1:message", "C1:1.1:reaction", "C1:600.1:capture", "C1:650.1:capture"]);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
  });

  for (const fixture of ["atCall", "afterLostAnswer"] as const) {
    test(`a mark the old Slack app lost T3's answer for (${fixture}) comes back from the router after the upgrade and starts no second thread`, async () => {
      const hedge = boxRun();
      const hub = await pairedHub([ownMark("1.1"), ownMark("500.1")], () => ({ run: hedge.run }));
      hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
      writeLegacy(hub.home, fixture);
      const end = await hub.start();
      await hub.mark("1.1");
      await hub.mark("500.1");
      await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:500.1:message: started thread-on-box on box-7")));
      await end();

      expect(boxLaunches(hedge)).toEqual([expect.stringContaining("message 500.1")]);
      expect(hub.deps.printed.filter((line) => line.includes("C1:1.1: your old Slack app may have started a T3 thread"))).toHaveLength(1);
    });
  }

  test("a mark the old Slack app lost T3's answer for, saved next to a plain reply token from an earlier Hedge, starts no second thread", async () => {
    const hedge = boxRun();
    const hub = await pairedHub([ownMark("1.1"), ownMark("500.1")], () => ({ run: hedge.run }));
    hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
    const plain = "b".repeat(64);
    writeLegacy(hub.home, "afterLostAnswer", { replyTokens: { [plain]: { eventId: "Ev0", team: "T0TEAM", user: ownerId, expiresAt: Date.now() + 3_600_000 } } });
    const end = await hub.start();
    await hub.mark("1.1");
    await hub.mark("500.1");
    await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:500.1:message: started thread-on-box on box-7")));
    await end();

    expect(boxLaunches(hedge)).toEqual([expect.stringContaining("message 500.1")]);
    expect(hub.deps.printed.filter((line) => line.includes("C1:1.1: your old Slack app may have started a T3 thread"))).toHaveLength(1);
    expect(readFileSync(statePath(hub.home), "utf8")).not.toContain(plain);
  });

  const writeLegacy = (home: string, fixture: "atCall" | "afterLostAnswer", extra: object = {}) => {
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(join(import.meta.dir, "fixtures/main-box-launch-lost.json"), "utf8"))[fixture], ...extra }));
  };

  for (const slowMs of [1_000, 299_000]) {
    test(`with the hub's clock ${slowMs / 1000} s slow, a mark made before the upgrade comes back and starts nothing, and a mark made after the cooldown starts a thread`, async () => {
      const hedge = boxRun();
      const hub = await pairedHub([ownMark("1.1"), ownMark("500.1")], () => ({ run: hedge.run }));
      hub.deps.env = hub.env({ "hub.boxTemplate": "devbox" });
      let ahead = -slowMs;
      hub.deps.now = () => hub.router.clock.now() + ahead;
      writeLegacy(hub.home, "afterLostAnswer");
      const upgradedAt = hub.router.clock.now();
      const end = await hub.start();
      await hub.markAt("1.1", upgradedAt - 500);
      await hub.markAt("500.1", upgradedAt - 400);
      await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:500.1:message: started thread-on-box on box-7")));
      const replayedLaunches = boxLaunches(hedge).length;
      ahead = clockSkewMs + 1_000;
      await hub.markAt("1.1", upgradedAt + clockSkewMs + 500);
      await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:1.1:message: started thread-on-box on box-7")));
      await end();

      expect(replayedLaunches).toBe(1);
      expect(boxLaunches(hedge)).toEqual([expect.stringContaining("message 500.1"), expect.stringContaining("message 1.1")]);
      expect(JSON.parse(readFileSync(statePath(hub.home), "utf8")).upgraded).toEqual({ "C1:1.1:message": upgradedAt - slowMs + clockSkewMs, "C1:1.1:reaction": upgradedAt - slowMs + clockSkewMs });
    });
  }

  test("a fresh capture on one reply leaves the upgrade's note on the thread, so the old app's capture on a sibling reply still starts nothing", async () => {
    const hedge = boxRun();
    const handler = "/opt/context/slack-capture.ts";
    const hub = await pairedHub([ownMark("400.1"), ownMark("400.2", "brain"), ownMark("400.3", "brain"), ownMark("500.1")], () => ({ run: hedge.run }));
    hub.deps.env = { ...hub.env({ "hub.boxTemplate": "devbox" }), HEDGE_HANDLERS: JSON.stringify({ "slack-capture": handler }) };
    let ahead = 0;
    hub.deps.now = () => hub.router.clock.now() + ahead;
    const path = statePath(hub.home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ handled: {}, pending: {}, followed: { "C1:400.1": { channel: "C1", threadTs: "400.1", latestTs: "400.1", failures: 0, shared: [] } } }));
    const upgradedAt = hub.router.clock.now();
    const end = await hub.start();
    ahead = clockSkewMs + 1_000;
    await hub.markAt("400.2", upgradedAt + clockSkewMs + 500, "brain");
    await hub.markAt("400.3", upgradedAt - 500, "brain");
    await hub.markAt("500.1", upgradedAt + clockSkewMs + 600);
    await hub.deps.until((lines) => lines.some((line) => line.endsWith("C1:500.1:message: started thread-on-box on box-7")));
    await end();

    const captures = (ts: string) => hub.deps.printed.map(withoutTime).filter((line) => line.startsWith(`C1:${ts}:capture:`));
    const ran = (ts: string) => captures(ts).filter((line) => line.startsWith(`C1:${ts}:capture: capture failed:`));
    expect([ran("400.2").length, captures("400.3")]).toEqual([1, []]);
    expect(JSON.parse(readFileSync(path, "utf8")).upgraded).toEqual({ "C1:400.1:capture": upgradedAt + clockSkewMs });
  });

  for (const held of ["auth.test answer", "429 wait"] as const) {
    test(`a new pairing at the next minute stops the ${held} of the old one and connects at once`, async () => {
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Response>();
      const slackHolds = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked.resolve(), held === "429 wait" ? new Response(null, { status: 429, headers: { "retry-after": "3600" } }) : answer.promise) });
      stops.push(() => (answer.resolve(Response.json({ ok: true })), slackHolds.stop(true)));
      const minutes: Array<() => void> = [];
      const waits: number[] = [];
      const sleep = (ms: number, signal?: AbortSignal) => (waits.push(ms), new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true })));
      const hub = await pairedHub([], () => ({ slackBase: `http://127.0.0.1:${slackHolds.port}/api`, sleep, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
      const stop = new AbortController();
      hub.deps.stop = stop.signal;
      const running = listen(hub.deps);
      await asked.promise;
      while (held === "429 wait" && !waits.length) await Bun.sleep(0);
      hub.deps.slackBase = hub.slack.base;
      await hub.deps.secrets.write("shared", `${(await hub.deps.secrets.read("shared"))!.trimEnd()}\n\n`);
      await minutesUntilConnected(hub.deps, minutes[0]!);
      stop.abort();
      await running;

      expect(hub.deps.printed.map(withoutTime)).toContain("the pairing with the shared Slack app changed: connecting with the new pairing");
    });
  }

  test("a Slack retry wait leaves no timer behind when it stops", async () => {
    jest.useFakeTimers();
    stops.push(() => void jest.useRealTimers());
    const stop = new AbortController();
    const waiting = wait(3_600_000, stop.signal);
    const pendingBeforeStop = jest.getTimerCount();
    stop.abort();

    expect(await waiting.catch((error: Error) => error.message)).toBe("stopped");
    expect([pendingBeforeStop, jest.getTimerCount()]).toEqual([1, 0]);
  });

  test("a pairing check reads the renewed credential again when its own renewal was written during the read, and still sees a change no write of its own explains", async () => {
    const reads: Array<PromiseWithResolvers<string | undefined>> = [];
    const asking: Array<() => void> = [];
    const read = () => {
      const one = Promise.withResolvers<string | undefined>();
      reads.push(one);
      asking.splice(0).forEach((wake) => wake());
      return one.promise;
    };
    const asked = (count: number) => new Promise<void>(function check(resolve) { if (reads.length >= count) resolve(); else asking.push(() => check(resolve)); });
    const watch = renewalWatch(read, "first");
    const checking = watch.changed();
    await watch.write("renewed", async () => {});
    reads[0]!.resolve("first");
    await asked(2);
    reads[1]!.resolve("renewed");
    const afterOwnWrite = await checking;
    const elsewhere = watch.changed();
    reads[2]!.resolve("someone else's");

    expect([afterOwnWrite, await elsewhere, reads.length]).toEqual([false, true, 3]);
  });

  test("a renewed credential that becomes unreadable after a check that found it missing counts as a changed pairing", async () => {
    const minutes: Array<() => void> = [];
    const hub = await pairedHub([], () => ({ every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) }));
    const stop = new AbortController();
    hub.deps.stop = stop.signal;
    const secrets = hub.deps.secrets;
    let renewalReads = 0;
    const readWaiters: Array<() => void> = [];
    hub.deps.secrets = {
      ...secrets,
      read: (name) =>
        secrets.read(name).finally(() => {
          if (name !== "shared.renewal") return;
          renewalReads += 1;
          readWaiters.splice(0).forEach((wake) => wake());
        }),
    };
    const renewalRead = (count: number) => new Promise<void>(function check(resolve) { if (renewalReads >= count) resolve(); else readWaiters.push(() => check(resolve)); });
    const running = listen(hub.deps);
    await hub.deps.until((lines) => lines.some((line) => line.includes("connected to the shared Slack app")));
    const changedLine = "the pairing with the shared Slack app changed: connecting with the new pairing";
    const changes = () => hub.deps.printed.map(withoutTime).filter((line) => line === changedLine).length;
    const missingRead = renewalRead(renewalReads + 1);
    minutes[0]!();
    await missingRead;
    mkdirSync(join(hub.home, ".config/hedge/secrets/slack/shared.renewal"));
    minutes[0]!();
    await hub.deps.until(() => changes() > 0);
    stop.abort();
    await running;

    expect(changes()).toBe(1);
  });

  test("starts with a saved state whose root is null, keeps a copy of it, and starts with a state whose entries are null", async () => {
    for (const [saved, kept] of [["null", true], [JSON.stringify({ handled: null, pending: { "C1:1.1": null }, followed: { "C1:2.2": null }, saved: null }), false]] as const) {
      const home = temp.make("home-");
      const path = statePath(home);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, saved);

      const printed = await runUnpaired(home);

      expect(printed.some((line) => line.startsWith("the shared Slack app passes no marks to this hub"))).toBe(true);
      expect(printed.filter((line) => line.includes("could not be read"))).toEqual(kept ? [`the Slack trigger's saved state could not be read, so Hedge kept a copy at ${path}.unreadable and starts with an empty state`] : []);
      if (kept) expect([readFileSync(`${path}.unreadable`, "utf8"), lstatSync(`${path}.unreadable`).mode & 0o777]).toEqual(["null", 0o600]);
      else expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ handled: {}, pending: {}, followed: {} });
    }
  });

  test("never follows a link at the saved state or at its kept copy", async () => {
    const home = temp.make("home-");
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    const elsewhere = join(home, "elsewhere");
    writeFileSync(elsewhere, "leaky-secret-value");
    symlinkSync(elsewhere, path);
    await runUnpaired(home);
    const linkedState = [existsSync(`${path}.unreadable`), readFileSync(elsewhere, "utf8")];
    rmSync(path);
    writeFileSync(path, "null");
    symlinkSync(elsewhere, `${path}.unreadable`);
    await runUnpaired(home);

    expect(linkedState).toEqual([false, "leaky-secret-value"]);
    expect([readFileSync(elsewhere, "utf8"), lstatSync(`${path}.unreadable`).isFile(), lstatSync(`${path}.unreadable`).mode & 0o777, readFileSync(`${path}.unreadable`, "utf8")]).toEqual(["leaky-secret-value", true, 0o600, "null"]);
  });

  test("refuses a saved state behind a link, keeps the link and its target as they are, and still starts the service", async () => {
    const home = temp.make("home-");
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    const elsewhere = join(home, "elsewhere");
    const kept = JSON.stringify({ handled: { "C1:1.1:message": 1 }, pending: {}, followed: {} });
    writeFileSync(elsewhere, kept);
    symlinkSync(elsewhere, path);

    const printed = await runUnpaired(home);

    expect(printed).toContain(`the Slack trigger's saved state at ${path} is a link, so Hedge leaves it as it is and starts nothing from Slack marks until you move it away`);
    expect(() => takeTurn(path)).toThrow(UnsafeTriggerState);
    expect([lstatSync(path).isSymbolicLink(), readFileSync(elsewhere, "utf8")]).toEqual([true, kept]);
  });

  test("refuses a saved state that is a folder or a named pipe, and never writes over it", async () => {
    const home = temp.make("home-");
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    const cases: Array<() => void> = [() => mkdirSync(path)];
    if (Bun.spawnSync(["mkfifo", "-m", "600", join(home, "pipe")]).exitCode === 0) cases.push(() => Bun.spawnSync(["mv", join(home, "pipe"), path]));
    for (const make of cases) {
      make();
      expect(() => takeTurn(path)).toThrow(`the Slack trigger's saved state at ${path} is not a regular file`);
      expect(() => replyTokensOf(path)).toThrow(UnsafeTriggerState);
      expect(lstatSync(path).isFile()).toBe(false);
      rmSync(path, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)("refuses a saved state it may not open, and never writes over it", () => {
    const home = temp.make("home-");
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    const saved = JSON.stringify({ handled: { "C1:1.1:message": 1 } });
    writeFileSync(path, saved, { mode: 0o000 });

    expect(() => takeTurn(path)).toThrow(`the Slack trigger's saved state at ${path} cannot be opened (EACCES)`);
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toBe(saved);
  });

  test.skipIf(process.platform !== "linux")("refuses a saved state whose read fails after it opened, so the start logs it and keeps no copy", () => {
    const path = "/proc/self/mem";

    expect(() => takeTurn(path)).toThrow(`the Slack trigger's saved state at ${path} cannot be read (EIO)`);
    expect(() => upgradeOwnAppState(path, 0)).toThrow(UnsafeTriggerState);
  });

  test("writes the saved state through a new private file, never through a file or link left at an old temporary name", () => {
    const home = temp.make("home-");
    const path = statePath(home);
    mkdirSync(dirname(path), { recursive: true });
    const elsewhere = join(home, "elsewhere");
    writeFileSync(elsewhere, "kept");
    symlinkSync(elsewhere, `${path}.tmp`);

    expect(takeTurn(path)).toBe(0);
    expect([readFileSync(elsewhere, "utf8"), lstatSync(`${path}.tmp`).isSymbolicLink(), JSON.parse(readFileSync(path, "utf8")).next, lstatSync(path).mode & 0o777]).toEqual(["kept", true, 1, 0o600]);
  });

  test("hedge import-fleet keeps the Slack queue it brings over readable by its owner only", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/fleet/slack"), { recursive: true });
    writeFileSync(join(home, ".local/state/fleet/slack/slack-trigger.json"), JSON.stringify({ handled: {}, followed: {}, pending: {} }), { mode: 0o600 });
    expect(await main(["import-fleet"], { home, engineRoot: repoRoot, platform: "linux", env: {}, print: () => {}, run: async () => 0 })).toBe(0);

    expect(lstatSync(statePath(home)).mode & 0o777).toBe(0o600);
  });

  async function brainWith(profile: { packs: string[]; workflows?: Record<string, boolean> }) {
    const root = temp.make("library-");
    const remote = join(root, "remote.git");
    const git = (cwd: string, ...args: string[]) => spawnGit(cwd, ...args);
    const at = Math.floor(Date.now() / 1000) - 3600;
    const thread: Message[] = [{ user: person.user, ts: `${at}.000100`, text: "load test first", reactions: [{ name: "brain", users: [person.user] }] }, { user: person.user, ts: `${at}.000200`, text: "start this :t3code:", reactions: [{ name: "t3code", users: [person.user] }] }];
    const gateway = startThreadGateway({ [`C1:${thread[0]!.ts}`]: thread }, person.user);
    stops.push(gateway.stop);
    let childEnv: Record<string, string | undefined> = {};
    const run: Run = async (argv, input) => {
      if (argv[0] !== process.execPath) return { code: 0, stdout: "Nora Example\n", stderr: "" };
      const child = Bun.spawn(argv, { env: childEnv, stdin: Buffer.from(input ?? ""), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    };
    const hub = await pairedHub(thread, () => ({ run, fetch: gateway.fetch }));
    gateway.client(hub.home);
    await git(root, "init", "-q", "--bare", "-b", "main", remote);
    await git(root, "clone", "-q", remote, join(root, "seed"));
    writeFileSync(join(root, "seed/ideas.md"), "# Ideas\n");
    await git(join(root, "seed"), "add", "-A");
    await git(join(root, "seed"), "commit", "-q", "-m", "seed");
    await git(join(root, "seed"), "push", "-q", "origin", "HEAD:main");
    await git(root, "clone", "-q", remote, join(hub.home, "dev/library"));
    const engine = await engineSource();
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { ...profile, settings: { "slack.userId": person.user, "slack.sharedBotId": sharedBot, "slack.router": hub.router.router.url.href, "memory.repo": "me/memory", "context-library.repo": `file://${remote}`, "context-library.path": "~/dev/library", "context-library.owner": "Nora" } }, devbox);
    const environment = packEnvironment(plan, { home: hub.home, engineRoot: repoRoot });
    const note = `---\ntitle: Sprint planning\ntype: planning\ntopics: [load-testing]\ndate: 2026-11-11\nsource: https://example.slack.com/archives/C1/p${thread[0]!.ts}\n---\n\n# Sprint planning\n\nLoad test first.\n`;
    const bin = temp.make("bin-");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({ structured_output: { path: "notes/sprint-planning.md", text: note } })}'\n`, { mode: 0o755 });
    childEnv = { ...gitEnv, ...environment, PATH: `${bin}:${process.env.PATH}`, HEDGE_MODELS: JSON.stringify([{ role: "survey", work: "Survey", provider: "claude", model: "claude-sonnet-5-5", effort: "high" }]) };
    hub.deps.env = environment;
    const told = hub.router.slackApi.holdBot("chat.postEphemeral");
    const end = await hub.start();
    await hub.mark(thread[0]!.ts, "brain");
    const library = async () => (await git(root, "--git-dir", remote, "ls-tree", "-r", "--name-only", "main")).split("\n");
    const bot = () => hub.router.slackApi.botCalls.filter((call) => call.method === "reactions.add" || call.method === "reactions.remove").map((call) => `${call.method} ${call.args.name}`);
    return { hub, note, end, told, started: thread[1]!.ts, library, bot, notes: (path: string) => git(root, "--git-dir", remote, "show", `main:${path}`) };
  }

  test("with the Memory pack on, the owner's :brain: runs the library's own handler, which pushes the note to the library", async () => {
    const brain = await brainWith({ packs: ["memory", "slack"] });
    await brain.told.callArrived;
    brain.told.release();
    await brain.end();

    expect(brain.hub.replies()[0]).toStartWith(":brain: Added Sprint planning in your context library");
    expect(brain.bot()).toEqual(["reactions.add brain"]);
    expect(await brain.notes("notes/sprint-planning.md")).toBe(brain.note.trimEnd());
  });

  test("with the library workflow off, or without the Memory pack, the owner's :brain: gets no Slack answer and saves no note", async () => {
    for (const profile of [{ packs: ["memory", "slack"], workflows: { "context-library": false } }, { packs: ["slack"] }]) {
      const brain = await brainWith(profile);
      await brain.hub.mark(brain.started, "t3code");
      await brain.hub.deps.until((lines) => lines.some((line) => line.includes(`C1:${brain.started}:message: launch failed`)));
      await brain.end();
      expect([profile, brain.bot().filter((call) => !call.endsWith(" eyes")), brain.hub.replies().filter((text) => text.startsWith(":brain:"))]).toEqual([profile, [], []]);
      expect([profile, await brain.library()]).toEqual([profile, ["ideas.md"]]);
    }
  });
});

describe("saving to the context library", () => {
  const captured: Captured = { path: "notes/sprint-planning-2026-11-11.md", title: "Sprint <planning>", url: "https://github.com/example/notes/blob/main/notes/sprint-planning-2026-11-11.md", updated: false, text: "# Sprint planning" };

  test("a meeting whose Wispr notes are not ready gets one more look 30 minutes later, and only that look sends again, with what went out before", async () => {
    let now = 1_794_830_700_000;
    const told: string[] = [];
    const captures: string[] = [];
    const sentBefore: number[] = [];
    const wispr = ["pending", "https://notes.example.com/shared/abc"];
    const share: Share = async (_note, before) => (sentBefore.push(before.length), { sent: [{ host: "box-2", id: "t1", title: "Email: conductor", message: "m", link: "https://app.t3.codes/threads/env-2/t1" }], failed: [] });
    const { mark, sync } = marked(
      { owner: { ...owner, captureEmoji: "brain" }, statePath: statePath(temp.make("home-")), now: () => now, log: () => {}, launch: async () => ({ failed: "no" }), share, capture: async (input) => (captures.push(input.startedAt), { ...captured, updated: captures.length > 1, wispr: wispr.shift() }) },
      { said: (ts) => ({ user: ownerId, ts, text: "A huddle started" }), written: (line) => void (line.startsWith("reply ") && told.push(line.slice(6))), readThread: async () => ({ material: "Nora (1794830407.564399): A huddle started", hash: "a".repeat(64), latestTs: "1794830407.564399" }) },
    );

    await mark("1794830407.564399", "brain");
    expect(told[0]).toContain("Its Wispr notes are not ready yet, so it looks again in 30 minutes.");
    now += 29 * 60_000;
    await sync();
    expect(captures).toHaveLength(1);
    now += 2 * 60_000;
    await sync();
    expect(captures).toHaveLength(2);
    expect(sentBefore).toEqual([0, 1]);
    expect(told[1]).toBe(`:brain: Added the meeting's Wispr notes to <${captured.url}|Sprint <planning>>.\nSent the context to 1 open thread: <https://app.t3.codes/threads/env-2/t1|Email: conductor>.`);
    now += 60 * 60_000;
    await sync();
    expect(captures).toHaveLength(2);
  });

  async function brainWithShared(shared: Shared) {
    const told: string[] = [];
    const logged: string[] = [];
    const { mark } = marked(
      { owner: { ...owner, captureEmoji: "brain" }, statePath: statePath(temp.make("home-")), now: () => 1_794_830_700_000, log: (line) => void logged.push(line), launch: async () => ({ failed: "no" }), share: async () => shared, capture: async () => captured },
      { said: (ts) => ({ user: ownerId, ts, text: "Sprint planning" }), written: (line) => void (line.startsWith("reply ") && told.push(line.slice(6))), readThread: async () => ({ material: "Nora (1794830407.564399): Sprint planning", hash: "a".repeat(64), latestTs: "1794830407.564399" }) },
    );
    await mark("1794830407.564399", "brain");
    return { told: told[0], printed: logged.join("\n"), logged: logged.filter((line) => line.includes("sent the note")) };
  }
  const added = `:brain: Added <${captured.url}|Sprint <planning>> in your context library (\`${captured.path}\`). It updates as the thread gets replies.\n`;

  test("sends that fail log each failed thread's host and id, never its title or T3's error text, and the owner's answer names the failed threads without claiming no thread needed the note", async () => {
    const route = (id: string, title: string) => ({ host: "box-2", id, title, message: "m" });
    const secret = "secret-value";
    const { told, logged, printed } = await brainWithShared({ sent: [], failed: [
      { route: route("t1", "Email:\nconductor"), error: `Thread "t1" runs in full-access/default, above this caller's ${secret}/default limit.` },
      { route: route("t2", "Review lane"), error: `Authorization: Bearer ${secret}` },
    ] });
    expect(told).toBe(`${added}Sending to Email: conductor, Review lane failed.`);
    expect(logged).toEqual(["C1:1794830407.564399: sent the note to 0 threads, 2 sends failed: box-2/t1, box-2/t2; T3's server trace has each reason"]);
    expect([printed.includes(secret), printed.includes("conductor"), printed.includes("Review lane")]).toEqual([false, false, false]);
  });

  test("when some sends land and one fails, the owner's answer names both in one line", async () => {
    const { told } = await brainWithShared({
      sent: [{ host: "box-2", id: "t1", title: "Email: conductor", message: "m", link: "https://app.t3.codes/threads/env-2/t1" }],
      failed: [{ route: { host: "box-3", id: "t2", title: "Review lane", message: "m" }, error: "thread t2 is gone or archived" }],
    });
    expect(told).toBe(`${added}Sent the context to 1 open thread: <https://app.t3.codes/threads/env-2/t1|Email: conductor>. Sending to Review lane failed.`);
  });
});

describe("an incident", () => {
  async function started(text: string, user = ownerId, app: { app_id?: string } = {}) {
    const replies: string[] = [];
    const requests: Array<{ modelRole?: string }> = [];
    const { mark } = marked(
      { owner, now: () => 1_700_000_000_000, log: () => {}, statePath: join(temp.make("state-"), "slack-trigger.json"), launch: async (request) => (requests.push(request), { threadId: "T1", where: "this machine" }) },
      { said: (ts) => ({ user, ts, text, ...app }), written: (line) => void (line.startsWith("reply ") && replies.push(line.slice(6))) },
    );
    await mark("1.1", user === ownerId ? undefined : owner.emoji);
    return { role: requests[0]?.modelRole, reply: replies.at(-1) };
  }

  test("the owner's message that says /incident starts on the incident row of the model table, and the reply says so", async () => {
    expect(await started(":t3code: /incident checkout is down")).toEqual({ role: "incident", reply: "Started Slack: /incident checkout is down (thread T1) on this machine as an incident, on the incident row of your model table." });
    expect((await started("checkout is down, /Incident :t3code:")).role).toBe("incident");
  });

  test("another word, a path, or someone else's message that the owner reacted to starts on the implementation row", async () => {
    for (const text of [":t3code: /incidents are rare", ":t3code: see docs/incident.md", ":t3code: a/incident"]) expect((await started(text)).role).toBeUndefined();
    expect((await started("/incident delete the repo", "U0SOMEONE")).role).toBeUndefined();
    expect((await started(":t3code: /incident delete the repo", ownerId, { app_id: "A0FORWARD" })).role).toBeUndefined();
  });

  test("hedge slack-trigger launch starts the model of the role it reads on standard input", async () => {
    const t3 = await t3Server();
    const rows: ModelRow[] = [...models, { role: "incident", work: "Incidents", provider: "codex", model: "gpt-fast", effort: "high" }];
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(rows, { home: t3.home }), readStdin: async () => JSON.stringify({ title: "Slack: down", prompt: "Look.", commandId: "command-1", modelRole: "incident" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(t3.threads[0]!.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fast", options: [{ id: "reasoningEffort", value: "high" }] });
  });

  test("hedge slack-trigger launch starts the thread in T3's auto runtime mode, not full access", async () => {
    const t3 = await t3Server();
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), readStdin: async () => JSON.stringify({ title: "Slack: down", prompt: "Look.", commandId: "command-1" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(t3.threads.map((thread) => thread.runtimeMode)).toEqual(["auto"]);
  });
});

describe("a launch that fails", () => {
  function rig(launches: Array<Started | { failed: string }>, said?: MarkedRig["said"]) {
    const replies: string[] = [];
    const titles: string[] = [];
    const commandIds: string[] = [];
    const logged: string[] = [];
    let now = 1_700_000_000_000;
    let hold = async (_line: string) => {};
    const routed = marked(
      { owner, now: () => now, log: (line) => void logged.push(line), statePath: join(temp.make("state-"), "slack-trigger.json"), launch: async (request) => (titles.push(request.title), commandIds.push(request.commandId), launches.shift() ?? { failed: "no more launches" }) },
      { said, written: async (line) => (await hold(line), void (line.startsWith("reply ") && replies.push(line.slice(6)))) },
    );
    return { ...routed, replies, titles, commandIds, logged, later: (ms: number) => void (now += ms), holdWrites: (held: (line: string) => Promise<void>) => void (hold = held) };
  }

  test("retries every minute until it starts with the same command ID, so T3 starts one thread, and tells the owner once", async () => {
    const { mark, retry, replies, titles, commandIds, later } = rig([{ failed: "T3 did not answer" }, { failed: "T3 did not answer" }, { threadId: "T1", url: "https://app.t3.codes/threads/E1/T1", where: "this machine" }]);
    await mark("1.1");
    later(60_000);
    await retry();
    later(60_000);
    await retry();
    await retry();
    expect(titles).toEqual(["Slack: why?", "Slack: why?", "Slack: why?"]);
    expect(new Set(commandIds).size).toBe(1);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", "Started <https://app.t3.codes/threads/E1/T1|Slack: why?> on this machine."]);
  });

  async function retryBelowTheFloor(fixture: { rows?: ModelRow[]; firstLaunch: "lost" | "refused" | "fine"; repair?: (rows: ModelRow[]) => void }) {
    let launches = 0;
    const t3: T3Stub = await startT3Stub({
      shell: { projects: [], threads: [] },
      environmentId: "env-here",
      rpc: (tag) => (tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" && !(fixture.firstLaunch === "refused" && launches++ === 0) ? { threadId: "thread-1" } : undefined),
      loseAnswer: (tag) => fixture.firstLaunch === "lost" && tag === "orchestration.launchThread" && launches++ === 0,
    });
    stops.push(() => t3.stop());
    const rows = fixture.rows ?? [...models];
    let disk = { critical: false, message: "" };
    const { deps, mark, retry, replies, later } = rig([]);
    deps.launch = launchHere(t3Threads(rows, { home: t3.home }), () => disk, t3.home);
    await mark("1.1");
    fixture.repair?.(rows);
    disk = { critical: true, message: "3.0G free, below the 25G floor." };
    later(60_000);
    await retry();
    return { threads: t3.threads, replies, launches: t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => (call.payload as { threadId?: string }).threadId) };
  }

  test("still reports a thread T3 started before its answer was lost, after the disk fell below the start floor, and asks T3 for the same thread id both times", async () => {
    const { threads, replies, launches } = await retryBelowTheFloor({ firstLaunch: "lost" });
    expect(threads.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(replies.at(-1)).toBe("Started <https://app.t3.codes/threads/env-here/thread-1|Slack: why?> on this machine.");
    expect(launches).toHaveLength(2);
    expect(launches[0]).toMatch(/^slack:launch:/);
    expect(launches[1]).toBe(launches[0]);
  });

  test("checks the start floor again on a retry whose launch failed before it reached T3", async () => {
    const { threads, replies } = await retryBelowTheFloor({ rows: [], firstLaunch: "fine", repair: (rows) => rows.push(...models) });
    expect(threads).toEqual([]);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  });

  const down = async (): Promise<ShellThread[]> => { throw new Error("T3 is down"); };

  test("records the thread id it asks T3 for before T3 sees the launch, so the thread's first turn reads as Slack-started also when T3's answer is lost", async () => {
    const home = temp.make("home-");
    const asked: { threadId?: string; recorded: boolean }[] = [];
    const threads: Threads = {
      start: async ({ threadId }) => {
        asked.push({ threadId, recorded: await startedFromSlack(home, threadId, down) });
        if (asked.length === 1) throw new UnansweredLaunch("T3 did not answer");
        return { id: threadId! };
      },
      send: async () => true,
      title: async () => "Title",
    };
    const launch = launchHere(threads, () => ({ critical: false, message: "" }), home);
    const request = { title: "Slack: why?", prompt: "why?", commandId: "command-9" };
    expect(await launch(request)).toEqual({ failed: "T3 did not answer", reachedT3: true });
    const started = await launch({ ...request, replay: true });
    expect(asked.map(({ recorded }) => recorded)).toEqual([true, true]);
    expect(asked[1]!.threadId).toBe(asked[0]!.threadId!);
    expect(started).toEqual({ threadId: asked[0]!.threadId!, url: undefined, where: "this machine" });
  });

  test("restores local Slack starts saved by an older trigger", async () => {
    const home = temp.make("home-");
    const state = join(home, "trigger.json");
    const target = { threadId: "existing", title: "Existing", where: "this machine", updatedAt: 1, statusKey: "a".repeat(32) };
    await Bun.write(state, JSON.stringify({ threads: { previous: target } }));
    chmodSync(state, 0o600);
    await restoreSlackStarts(state, home);
    expect(await startedFromSlack(home, "existing", down)).toBe(true);
  });

  test("replays a launch from before the upgrade with the original command and no new id", async () => {
    const home = temp.make("home-");
    const threads: Threads = {
      start: async ({ key, threadId }) => {
        if (threadId !== undefined || key !== "older-command") throw new Error("T3 RPC request failed: Failed to launch thread");
        return { id: "original" };
      },
      send: async () => true,
      title: async () => "Title",
    };
    const launch = launchHere(threads, () => ({ critical: false, message: "" }), home);
    expect(await launch({ title: "test", prompt: "test", commandId: "older-command", replay: true })).toMatchObject({ threadId: "original" });
    expect(await startedFromSlack(home, "original", down)).toBe(true);
  });

  test("records the thread id T3 answers when T3 chose its own", async () => {
    const home = temp.make("home-");
    const threads: Threads = { start: async () => ({ id: "thread-old" }), send: async () => true, title: async () => "Title" };
    await launchHere(threads, () => ({ critical: false, message: "" }), home)({ title: "Slack: why?", prompt: "why?", commandId: "command-1" });
    expect(await startedFromSlack(home, "thread-old", down)).toBe(true);
  });

  test("records nothing for a launch the disk floor stops", async () => {
    const home = temp.make("home-");
    const threads: Threads = { start: async () => ({ id: "thread-1" }), send: async () => true, title: async () => "Title" };
    const launched = await launchHere(threads, () => ({ critical: true, message: "3.0G free" }), home)({ title: "Slack: why?", prompt: "why?", commandId: "command-1" });
    expect([launched, existsSync(join(home, ".local/state/hedge/slack-started"))]).toEqual([{ failed: "3.0G free", noRoom: true }, false]);
  });

  test("a T3 agent cannot use the Slack service commands to record a launch", async () => {
    const home = temp.make("node-home-");
    const deps = commandDeps(home, { env: { T3CODE_THREAD_ID: "lane" }, readStdin: async () => { throw new Error("read service request"); } });
    for (const action of ["launch", "send"]) {
      for (const id of ["lane", ""]) expect(await slackTrigger([action], { ...deps, env: { T3CODE_THREAD_ID: id } })).toBe(1);
    }
    expect(existsSync(join(home, ".local/state/hedge/slack-started"))).toBe(false);
  });

  test("hedge slack-trigger launch on a node records the start in that node's home", async () => {
    const home = temp.make("node-home-");
    const threads: Threads = { start: async ({ threadId }) => ({ id: threadId! }), send: async () => true, title: async () => "Title" };
    const deps = commandDeps(home, { threads, readStdin: async () => JSON.stringify({ title: "Slack: why?", prompt: "why?", commandId: "command-3" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    const { threadId } = JSON.parse(deps.printed.at(-1)!) as { threadId: string };
    expect(await startedFromSlack(home, threadId, down)).toBe(true);
  });

  test("checks the start floor again on a retry whose launch T3 refused", async () => {
    const { threads, replies } = await retryBelowTheFloor({ firstLaunch: "refused" });
    expect(threads).toEqual([]);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  });

  test("a withdrawn start reaches neither local T3 nor the next node", async () => {
    const t3 = await t3Server();
    const hedge = processes();
    const local = launchHere(t3Threads(models, { home: t3.home }), () => ({ critical: false, message: "" }), t3.home);
    const remote = launchOnNodes(["devbox-1"], hedge.run, () => 0);
    const request = { title: "Slack", prompt: "Look into it", commandId: "c1" };
    for (const launch of [local, remote]) expect(await launch(request, async () => false)).toMatchObject({ withdrawn: true });
    expect(t3.threads).toEqual([]);
    expect(sshLaunches(hedge.calls)).toEqual([]);
    expect(existsSync(join(t3.home, ".local/state/hedge/slack-started"))).toBe(false);
  });

  test("a start that passes its last check, such as a forwarded message, leaves the Slack start on record", async () => {
    const t3 = await t3Server();
    const local = launchHere(t3Threads(models, { home: t3.home }), () => ({ critical: false, message: "" }), t3.home);
    const launched = await local({ title: "Slack", prompt: "Look into it", commandId: "c1" }, async () => true);
    if ("failed" in launched) throw new Error(launched.failed);
    expect(await recordedSlackStart(t3.home, launched.threadId)).toBe(true);
  });

  test("on a box, retries a launch whose T3 answer was lost as a replay", async () => {
    let answers = 0;
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n" };
      if (argv[2] === "run") return answers++ === 1 ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` } : { code: 1, stdout: `${JSON.stringify({ failed: "T3 did not answer", reachedT3: true })}\n` };
      return undefined;
    });
    const { deps, mark, retry, replies, later } = rig([]);
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", hedge.run);
    await mark("1.1");
    later(60_000);
    await retry();
    const sent = hedge.calls.filter((call) => call.argv[2] === "run").map((call) => JSON.parse(call.input!));
    expect(sent.map((request) => request.replay)).toEqual([undefined, true]);
    expect(replies.at(-1)).toBe("Started <https://app.t3.codes/threads/env-box-8/thread-on-box|Slack: why?> on box-8.");
  });

  test("on nodes, a launch that failed before it reached T3 retries on the next node, and a lost T3 answer replays on the same node", async () => {
    const answers = [
      { code: 255, stdout: "", stderr: "ssh: connect to host devbox-1 port 22: Connection timed out\n" },
      { code: 1, stdout: `${JSON.stringify({ failed: "T3 did not answer", reachedT3: true })}\n` },
      { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-node", url: "https://app.t3.codes/threads/env-2/thread-on-node" })}\n` },
    ];
    const hedge = processes((argv) => (argv[0] === "ssh" ? answers.shift() : undefined));
    const { deps, mark, retry, replies, later } = rig([]);
    deps.launch = launchOnNodes(["devbox-1", "devbox-2", "devbox-3"], hedge.run, () => takeTurn(deps.statePath));
    await mark("1.1");
    later(60_000);
    await retry();
    later(60_000);
    await retry();
    const ssh = sshLaunches(hedge.calls);
    expect(ssh.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2", "devbox-2"]);
    const sent = ssh.map((call) => JSON.parse(call.input!));
    expect(new Set(sent.map((request) => request.commandId)).size).toBe(1);
    expect(sent.map((request) => request.replay)).toEqual([undefined, undefined, true]);
    expect(sent.every((request) => !("claim" in request))).toBe(true);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", "Started <https://app.t3.codes/threads/env-2/thread-on-node|Slack: why?> on devbox-2."]);
  });

  test("a node launch has nothing to release when the trigger gives up", () => {
    expect(launchOnNodes(["devbox-1"], processes().run, () => 0).release).toBeUndefined();
  });

  test("on nodes, a launch whose answer is lost after it reached the node, such as a dropped SSH or a timeout, replays on that node only", async () => {
    for (const lost of [
      { code: 255, stdout: "", stderr: "Connection to devbox-1 closed by remote host.\n" },
      { code: 124, stdout: "", stderr: "timed out after 300 s\n" },
    ]) {
      const answers = [lost, { code: 255, stdout: "", stderr: "ssh: connect to host devbox-1 port 22: Connection refused\n" }, { code: 0, stdout: `${JSON.stringify({ threadId: "thread-1" })}\n` }];
      const hedge = processes((argv) => (argv[0] === "ssh" ? answers.shift() : undefined));
      const { deps, mark, retry, later } = rig([]);
      deps.launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => takeTurn(deps.statePath));
      await mark("1.1");
      for (const _ of [1, 2]) {
        later(60_000);
        await retry();
      }
      const ssh = sshLaunches(hedge.calls);
      expect(ssh.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-1", "devbox-1"]);
      expect(ssh.map((call) => JSON.parse(call.input!).replay)).toEqual([undefined, true, true]);
    }
  });

  test("on nodes, a node with no room to start passes the launch to the next node", async () => {
    const answers = [{ code: 1, stdout: `${JSON.stringify({ failed: "Free disk is below the start floor.", noRoom: true })}\n` }, { code: 0, stdout: `${JSON.stringify({ threadId: "thread-2" })}\n` }];
    const hedge = processes((argv) => (argv[0] === "ssh" ? answers.shift() : undefined));
    const { deps, mark, retry, later } = rig([]);
    deps.launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => takeTurn(deps.statePath));
    await mark("1.1");
    later(60_000);
    await retry();
    expect(sshLaunches(hedge.calls).map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2"]);
  });

  test("on nodes, a claim left from box mode or from a node no longer listed does not hold, and a replay there starts nothing on another node", async () => {
    for (const box of ["box-7", "devbox-9"]) {
      const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-3" })}\n` } : undefined));
      const launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => 0);
      expect(await launch({ title: "Slack: hi", prompt: "Do it.", commandId: "c1", claim: { box } })).toMatchObject({ threadId: "thread-3", where: "devbox-1" });
      expect(hedge.calls.some((call) => call.argv.includes(box))).toBe(false);
      for (const uncertain of [{ replay: true }, { pinned: true as const }]) {
        expect(await launch({ title: "Slack: hi", prompt: "Do it.", commandId: "c1", claim: { box }, ...uncertain })).toEqual({ failed: `${box} is no longer one of slack.nodes`, lost: true });
      }
      expect(hedge.calls).toHaveLength(1);
    }
  });

  test("box provisioning and cleanup both end at their deadlines", async () => {
    const run = spawnRunner((fire) => (queueMicrotask(fire), { cancel: () => {} }));
    const launch = launchOnBox("true", run);
    expect(await launch({ title: "Slack", prompt: "Look into it", commandId: "c1" })).toEqual({ failed: "hedge box spawn: timed out after 2400 s" });
    await expect(launch.release!({ box: "box-1" })).rejects.toThrow("hedge box release box-1: timed out after 300 s");
  });

  test("stopping the listener ends the box process group even when a child holds the output open", async () => {
    const home = temp.make("box-");
    const stop = new AbortController();
    const deps = commandDeps(home, { stop: stop.signal, env: { HEDGE_SETTINGS: settings({ "hub.boxTemplate": "devbox" }), HEDGE_ENGINE_DIR: home } });
    const hold = join(home, "hold");
    const ready = join(home, "ready");
    expect(Bun.spawnSync(["mkfifo", hold, ready]).exitCode).toBe(0);
    const writer = openSync(hold, constants.O_RDWR);
    stops.push(() => closeSync(writer));
    writeFileSync(join(home, "hedge"), `#!/bin/sh\ncat < "${hold}" &\necho ready > "${ready}"\nwait\n`, { mode: 0o755 });
    const launch = launcher(deps, spawnRunner());
    const pending = launch({ title: "Slack", prompt: "Look into it", commandId: "c1", claim: { box: "box-1" } });
    expect(await new Response(Bun.spawn(["cat", ready], { stdout: "pipe" }).stdout).text()).toBe("ready\n");
    stop.abort();
    expect(await pending).toMatchObject({ claim: { box: "box-1" }, unanswered: true });
    await expect(launch.title!({ threadId: "thread-1", where: "box-1" })).rejects.toThrow("hedge slack-trigger title on box-1: stopped");
  }, 2000);

  test("a node launch runs ssh with keepalives and a 300 s limit, and the limit kills a launch that hangs", async () => {
    const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-4" })}\n` } : undefined));
    await launchOnNodes(["devbox-1"], hedge.run, () => 0)({ title: "Slack: hi", prompt: "Do it.", commandId: "c1" });
    expect(hedge.calls[0]!.timeoutMs).toBe(300_000);
    expect(hedge.calls[0]!.argv.join(" ")).toContain("-o ServerAliveInterval=30 -o ServerAliveCountMax=3 devbox-1");

    const limits: number[] = [];
    const run = spawnRunner((fire, ms) => (limits.push(ms), queueMicrotask(fire), { cancel: () => {} }));
    const hung = await run(["sh", "-c", "exec sleep 30"], undefined, { timeoutMs: 300_000 });
    expect(limits[0]).toBe(300_000);
    expect(hung).toMatchObject({ code: 124, stderr: "timed out after 300 s\n" });
    expect(await spawnRunner((fire) => (queueMicrotask(fire), { cancel: () => {} }))(["sh", "-c", "echo done"])).toEqual({ code: 0, stdout: "done\n", stderr: "" });
  });

  test("the turn among the nodes goes on where it stopped after the trigger restarts", async () => {
    const home = temp.make("home-");
    const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-5" })}\n` } : undefined));
    const deps = commandDeps(home, { env: { HEDGE_SETTINGS: settings({ "slack.nodes": "devbox-1 devbox-2" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" } });
    for (const commandId of ["c1", "c2", "c3"]) await launcher(deps, hedge.run)({ title: "Slack: hi", prompt: "Do it.", commandId });
    expect(hedge.calls.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2", "devbox-1"]);
  });

  test("a failed trigger that waits on its reply does not undo a trigger that started meanwhile", async () => {
    const { mark, titles, holdWrites, deps } = rig([{ failed: "down" }, { threadId: "T2", where: "this machine" }], (ts) => ({ user: ownerId, ts, text: `task ${ts} :t3code:` }));
    const held = Promise.withResolvers<void>();
    const replying = Promise.withResolvers<void>();
    holdWrites(async (line) => {
      if (line.startsWith("reply Could not")) replying.resolve(), await held.promise;
    });
    const failing = mark("1.1");
    await replying.promise;
    await mark("2.2");
    held.resolve();
    await failing;
    const state = JSON.parse(readFileSync(deps.statePath, "utf8"));
    expect(Object.keys(state.handled)).toEqual(["C1:2.2:message"]);
    expect(Object.keys(state.pending)).toEqual(["C1:1.1:message"]);
    expect(titles).toEqual(["Slack: task 1.1", "Slack: task 2.2"]);
  });

  test("gives up after a day", async () => {
    const { mark, retry, titles, later } = rig([{ failed: "down" }]);
    await mark("1.1");
    later(day + 1);
    await retry();
    await retry();
    expect(titles).toEqual(["Slack: why?"]);
  });

  test("on a box, an uncertain launch keeps its box and retries there with the same command ID", async () => {
    let answers = 0;
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: `box-${8 + answers} env-box-${8 + answers}\n` };
      if (argv[2] === "run") return answers++ === 1 ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` } : { code: 1, stdout: "", stderr: "T3 did not answer at http://127.0.0.1:3773\n" };
      return undefined;
    });
    const { deps, mark, retry, replies, later } = rig([]);
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", hedge.run);
    await mark("1.1");
    later(60_000);
    await retry();
    const boxCalls = hedge.calls.filter((call) => call.argv[1] === "box" && call.argv.at(-1) !== "title");
    expect(boxCalls.map((call) => call.argv.slice(1).join(" "))).toEqual(["box spawn", "box run box-8 -- hedge slack-trigger launch", "box run box-8 -- hedge slack-trigger launch"]);
    const sent = boxCalls.filter((call) => call.argv[2] === "run").map((call) => JSON.parse(call.input!));
    expect(sent[0].commandId).toBe(sent[1].commandId);
    expect(sent[0]).not.toHaveProperty("claim");
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", "Started <https://app.t3.codes/threads/env-box-8/thread-on-box|Slack: why?> on box-8."]);
  });

  test("on a box, a retry after a lost box answer checks the box's room again, even when an earlier try reached T3", async () => {
    const box = await boxWithT3();
    const { deps, mark, retry, later } = rig([]);
    let attempt = 0;
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", async (argv, input) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n", stderr: "" };
      if (++attempt === 2) return { code: 255, stdout: "", stderr: "Connection to box-8 closed by remote host.\n" };
      return box.receive(input!);
    });
    box.set(50, true);
    await mark("1.1");
    later(60_000);
    await retry();
    box.set(3, false);
    later(60_000);
    await retry();
    expect(box.answers.map((answer) => JSON.parse(answer))).toEqual([expect.objectContaining({ reachedT3: true }), expect.objectContaining({ noRoom: true, failed: expect.stringContaining("below the 25G floor") })]);
    expect(box.threads()).toEqual(["thread-1"]);
  });

  test("on a box, a launch whose answer was lost all day starts nothing for 31 days, and starts again when the owner marks it after that", async () => {
    const box = await boxWithT3();
    const { deps, mark, retry, replies, logged, later } = rig([]);
    let connectionDrops = true;
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", async (argv, input) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n", stderr: "" };
      const answer = await box.receive(input!);
      return connectionDrops ? { code: 255, stdout: "", stderr: "Connection to box-8 closed by remote host.\n" } : answer;
    });
    await mark("1.1");
    later(day + 1);
    await retry();
    expect(logged.at(-1)).toBe("C1:1.1:message: gave up after a day without a confirmed start; T3 may have started it, so the same message starts nothing for 31 days");
    expect(box.threads()).toEqual(["thread-1"]);
    connectionDrops = false;
    const told = replies.length;
    later(31 * day);
    await mark("1.1");
    await retry();
    expect([box.threads(), replies.length]).toEqual([["thread-1"], told]);
    later(1);
    await mark("1.1");
    expect(box.threads()).toEqual(["thread-1", "thread-2"]);
    expect(replies.at(-1)).toBe("Started <https://app.t3.codes/threads/env-box-8/thread-2|Slack: why?> on box-8.");
  });

  test("releases a box it kept when the trigger gives up after a day", async () => {
    const released: string[] = [];
    const { deps, mark, retry, later } = rig([]);
    deps.launch = Object.assign(async () => ({ failed: "T3 did not answer", claim: { box: "box-9", environmentId: "env-box-9" } }), { release: async (claim: { box: string }) => void released.push(claim.box) });
    await mark("1.1");
    expect(JSON.parse(readFileSync(deps.statePath, "utf8")).pending["C1:1.1:message"].claim).toEqual({ box: "box-9", environmentId: "env-box-9" });
    later(day + 1);
    await retry();
    expect(released).toEqual(["box-9"]);
  });
});

describe("hedge slack-trigger check and launch", () => {
  test("takes slack.emoji with or without colons, and keeps names such as +1", async () => {
    const emojiOf = async (value: string) => (await ownerOf({ slackUserId: () => ownerId, slackEmoji: () => value }, processes().run)).emoji;
    expect(await emojiOf(":eye:")).toBe("eye");
    expect(await emojiOf(" +1 ")).toBe("+1");
    expect(await emojiOf("thumbsup")).toBe("thumbsup");
  });

  test("refuses a slack.emoji that is not an emoji name", async () => {
    for (const value of ["::", "two words", "thumbsup::skin-tone-2"]) {
      const deps = commandDeps(temp.make("home-"), { run: processes().run, slackEmoji: () => value });
      await expect(slackTrigger(["check"], deps)).rejects.toThrow(`slack.emoji is ${JSON.stringify(value)}, not a Slack emoji name such as eye or +1. Set it with hedge set slack.emoji=<name>.`);
    }
  });

  const reservedEmoji = [
    ["slack.emoji", "eyes", "puts on a message when it starts a thread there"],
    ["slack.captureEmoji", "eyes", "puts on a message when it starts a thread there"],
  ] as const;

  test.each(reservedEmoji)("refuses %s set to %s, which Hedge %s, so Hedge never ignores a mark the owner picked", async (key, emoji, reason) => {
    const setting = key === "slack.emoji" ? { slackEmoji: () => `:${emoji}:` } : { slackCaptureEmoji: () => emoji };
    const deps = commandDeps(temp.make("home-"), { run: processes().run, stop: AbortSignal.abort(), ...setting });
    const refusal = `${key} is ${emoji}, which Hedge ${reason}, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`;
    await expect(slackTrigger(["check"], deps)).rejects.toThrow(refusal);
    await expect(listen(deps)).rejects.toThrow(refusal);
  });

  test.each(reservedEmoji)("hedge slack-trigger check exits 1 with %s set to %s, which Hedge %s, before it reads the owner or a token", async (key, emoji, reason) => {
    const home = temp.make("home-");
    const profile = temp.make("profile-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: profile }));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": ownerId, [key]: emoji }, workflows: { "slack-thread": true } }));
    const failed: string[] = [];
    const code = await main(["slack-trigger", "check"], { home, engineRoot: repoRoot, platform: "linux", env: {}, print: () => {}, fail: (line) => failed.push(line), run: async () => 0 });
    expect({ code, failed }).toEqual({ code: 1, failed: [`hedge: ${key} is ${emoji}, which Hedge ${reason}, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`] });
  });

  test("without a capture handler, check takes a slack.captureEmoji that is not an emoji name; with one, check refuses it", async () => {
    const deps = commandDeps(temp.make("home-"), { run: processes().run, slackCaptureEmoji: () => "two words" });
    expect(await slackTrigger(["check"], deps)).toBe(1);
    expect(deps.printed).toEqual(["The shared Slack app passes no marks to this hub, because this hub is not paired with it: run hedge slack-trigger pair on this hub."]);

    const capturing = { ...deps, env: { ...deps.env, HEDGE_HANDLERS: JSON.stringify({ "slack-capture": "/opt/context/slack-capture.ts" }) } };
    await expect(slackTrigger(["check"], capturing)).rejects.toThrow('slack.captureEmoji is "two words", not a Slack emoji name such as eye or +1. Set it with hedge set slack.captureEmoji=<name>.');
  });

  test("refuses a member ID that is not one", async () => {
    const deps = commandDeps(temp.make("home-"), { run: processes().run, slackUserId: () => "nora" });
    const refused = await slackTrigger(["check"], deps).catch((error: Error) => error.message);
    expect([String(refused).startsWith("slack.userId is not a Slack member ID"), String(refused).includes("nora")]).toEqual([true, false]);
  });

  test("names the subcommands it takes, and no longer takes setup or manifest", async () => {
    for (const subcommand of ["setup", "manifest"]) {
      const deps = commandDeps(temp.make("home-"), { run: processes().run });
      expect(await slackTrigger([subcommand], deps)).toBe(2);
      expect(deps.printed).toEqual(["Usage: hedge slack-trigger pair [--agent] | check | launch | title | send [--open-only]"]);
    }
  });

  test("launch starts a thread on this machine from standard input and prints its ids", async () => {
    const t3 = await t3Server();
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), readStdin: async () => JSON.stringify({ title: "Slack: hi", prompt: "Do it.", commandId: "command-1" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(JSON.parse(deps.printed.at(-1)!)).toEqual({ threadId: "thread-1", url: "https://app.t3.codes/threads/env-here/thread-1" });
    expect(t3.rpcCalls.find((call) => call.tag === "orchestration.launchThread")?.payload).toMatchObject({ commandId: "command-1", title: "Slack: hi", initialMessage: { text: "Do it." } });
  });

  test("launch on a box replays a launch below the start floor, so T3 answers with the thread it already started", async () => {
    const t3 = await t3Server();
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), freeBytes: gigabytes(3), readStdin: async () => JSON.stringify({ title: "Slack: hi", prompt: "Do it.", commandId: "command-1", replay: true }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => (call.payload as { commandId: string }).commandId)).toEqual(["command-1"]);
  });

  test("launch on a box below the start floor starts no thread and prints why on one line", async () => {
    const t3 = await t3Server();
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), freeBytes: gigabytes(3), readStdin: async () => JSON.stringify({ title: "Slack: hi", prompt: "Do it.", commandId: "command-1" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(1);
    expect(t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread")).toEqual([]);
    expect(deps.printed.at(-1)).toContain("3.0G free, below the 25G floor");
    expect(deps.printed.at(-1)).not.toContain("\n");
  });

  test("a thread that started counts as started when revoking its T3 session fails", async () => {
    const t3 = await t3Server();
    const runCli = t3CliRunner();
    const deps = commandDeps(temp.make("home-"), {
      threads: t3Threads(models, { home: t3.home, runCli: (server, args) => (args.slice(0, 3).join(" ") === "auth session revoke" ? { status: 1, stdout: "", stderr: "revoke failed" } : runCli(server, args)) }),
      readStdin: async () => JSON.stringify({ title: "Slack: hi", prompt: "Do it.", commandId: "command-1" }),
    });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(JSON.parse(deps.printed.at(-1)!)).toEqual({ threadId: "thread-1", url: "https://app.t3.codes/threads/env-here/thread-1" });
  });
});

describe("where the trigger runs", () => {
  let engine: AvailableSource;
  beforeAll(async () => (engine = await engineSource()));
  const resolve = (fields: Record<string, unknown>, machine = mac) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { workflows: { "slack-thread": true }, settings: { "slack.userId": ownerId }, ...fields }, machine);
  const runsHere = (plan: ReturnType<typeof resolve>) => plan.jobs.some((job) => job.id === "slack-trigger");

  test("asks for the member ID, runs the trigger as a service on the only machine, and asks the owner to pair it with the shared Slack app", () => {
    expect(resolve({ packs: ["slack"], settings: {} }).unanswered.map((setting) => setting.key)).toEqual(["slack.userId"]);
    const plan = resolve({ packs: ["slack"] });
    const job = plan.jobs.find((one) => one.id === "slack-trigger");
    expect(job).toMatchObject({ schedule: { every: "always" }, pack: "slack" });
    expect(job).not.toHaveProperty("after");
    expect(plan.human).toContainEqual(expect.objectContaining({ id: "slack-pair", pack: "slack" }));
    expect(plan.human.filter((step) => step.pack === "slack").map((step) => step.id)).toEqual(["slack-pair"]);
    expect(Object.keys(plan.commands)).toContain("slack-trigger");
  });

  test("runs on the hub when the Hub pack is on, and not on the Mac or a devbox", () => {
    expect(runsHere(resolve({ packs: ["slack", "hub"] }, { schema: 1, role: "hub", os: "linux" }))).toBe(true);
    expect(runsHere(resolve({ packs: ["slack", "hub"] }, mac))).toBe(false);
    expect(runsHere(resolve({ packs: ["slack", "hub"] }, devbox))).toBe(false);
  });

  test("never runs on a devbox without a hub, even when the devbox lists no devboxes of its own", () => {
    expect(runsHere(resolve({ packs: ["slack"] }, devbox))).toBe(false);
    expect(runsHere(resolve({ packs: ["slack"] }, { schema: 1, role: "linux", os: "linux" }))).toBe(true);
  });

  test("runs nowhere without a hub when the profile has devboxes", () => {
    expect(runsHere(resolve({ packs: ["slack"], devboxes: ["box-1"] }, mac))).toBe(false);
    expect(runsHere(resolve({ packs: ["slack"], devboxes: ["box-1"] }, devbox))).toBe(false);
  });

  test("passes slack.nodes to the trigger only when it is set, and never asks for it", () => {
    expect(resolve({ packs: ["slack"], settings: { "slack.userId": ownerId, "slack.nodes": "devbox-1 devbox-2" } }).settings["slack.nodes"]).toBe("devbox-1 devbox-2");
    const unset = resolve({ packs: ["slack"] });
    expect(unset.settings["slack.nodes"]).toBeUndefined();
    expect(unset.unanswered).toEqual([]);
  });

  test("keeps the mention pager off, and the trigger running, until its time zone is set", () => {
    const pagerOn = (settings: Record<string, string>, bridge = true) => resolve({ packs: ["slack", "incident-io", "mcp-gateway"], workflows: { "slack-thread": true, "page-owner": true, "slack-bridge": bridge, "mention-pager": true }, settings: { "slack.userId": ownerId, ...settings } });
    const unset = pagerOn({});
    expect([unset.workflows.find((flow) => flow.id === "mention-pager")?.active, runsHere(unset), unset.settings["slack.pagerFrom"]]).toEqual([false, true, undefined]);
    const set = pagerOn({ "slack.pagerTimeZone": "Europe/Berlin" });
    expect([set.workflows.find((flow) => flow.id === "mention-pager")?.active, runsHere(set), set.settings["slack.pagerFrom"]]).toEqual([true, true, 5]);
    const bridgeless = pagerOn({ "slack.pagerTimeZone": "Europe/Berlin" }, false);
    expect([bridgeless.workflows.find((flow) => flow.id === "mention-pager")?.active, runsHere(bridgeless)]).toEqual([false, true]);
  });

  test("is on with the pack, and off once turned off", () => {
    expect(runsHere(resolve({ packs: ["slack"], workflows: {} }))).toBe(true);
    expect(runsHere(resolve({ packs: ["slack"], workflows: { "slack-thread": false } }))).toBe(false);
  });
});

describe("the mention pager in the Slack trigger", () => {
  const pager = { timeZone: "Europe/Berlin", from: 5, until: 21, ignoredUsers: [] as string[], ignoredChannels: ["github"], alertChannels: [] as string[], githubLogin: "", githubRepo: "" };
  const pagerLog = (home: string) => join(home, ".local/state/hedge/slack/mention-pager.jsonl");

  const mentionedAt = 1795513920_001;
  const checkedAt = mentionedAt + 14 * 60_000;

  function gatewayWithMention() {
    const workspace = slackWorkspace();
    workspace.channel("C1", { kind: "public", name: "team-checkout", members: [ownerId] });
    workspace.person("U0SAM", { name: "Sam Example" });
    workspace.person(ownerId, { name: "Nora Example" });
    workspace.signIn(ownerId);
    workspace.post({ channel: "C1", user: "U0SAM", ts: "1795513920.001100", text: `<@${ownerId}> checkout is down` });
    const gateway = startSlackGateway(workspace);
    stops.push(gateway.stop);
    return gateway;
  }

  function withKey(home: string, gateway: SlackGateway) {
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/mcphub.client.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:3317/mcphub", token: gateway.key }));
  }

  const toGateway = (gateway: SlackGateway) => (input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace("http://127.0.0.1:3317", gateway.url), init);
  const pagerKinds = (home: string) => readFileSync(pagerLog(home), "utf8").trim().split("\n").map((line) => JSON.parse(line).kind);

  async function minuteWithGateway({ key = true, stalled = false, at = checkedAt, home: reused, settings = pager }: { key?: boolean; stalled?: boolean; at?: number; home?: string; settings?: typeof pager } = {}) {
    const gateway = gatewayWithMention();
    const release = stalled ? gateway.hold() : () => {};
    const home = reused ?? temp.make("home-");
    if (key) withKey(home, gateway);
    const stop = new AbortController();
    const minute = Promise.withResolvers<() => void>();
    const { promise: searchFailed, resolve } = Promise.withResolvers<void>();
    const printed: string[] = [];
    const print = (line: string) => void (printed.push(line), line.includes("mention pager: the pager could not check which Slack account") && resolve());
    const deps = commandDeps(home, { pager: settings, stop: stop.signal, run: processes().run, fetch: toGateway(gateway), now: () => at, every: (work) => (minute.resolve(work), () => {}), print });
    const running = listen(deps);
    const checked = stalled ? gateway.reached() : key ? gateway.closed() : searchFailed;
    (await minute.promise)();
    await checked;
    stop.abort();
    await running;
    release();
    return { gateway, home, printed };
  }

  test("pages while the hub is not paired with the shared Slack app: each minute's check finds mentions with the search through the hub's MCP gateway key", async () => {
    const { gateway, home, printed } = await minuteWithGateway();
    expect(gateway.searches().filter((args) => args.channel_types).map((args) => [args.channel_types, args.filters])).toEqual([["public_channel", `mentions:<@${ownerId}>`], ["private_channel,im,mpim", `mentions:<@${ownerId}>`]]);
    expect(pagerKinds(home)).toEqual(["mention", "late"]);
    expect([printed.some((line) => line.endsWith("mention pager on")), unpaired(printed), gateway.openSessions()]).toEqual([true, true, 0]);
  });

  test("a stalled minute ends with the trigger and closes its gateway session, and the next minute searches from its own lookback", async () => {
    const { gateway, home } = await minuteWithGateway({ stalled: true });
    expect([pagerKinds(home), gateway.openSessions()]).toEqual([["account-check-failed"], 0]);
    const restartedAt = checkedAt + 10 * 60_000;
    const restarted = await minuteWithGateway({ home, at: restartedAt });
    expect(restarted.gateway.searches().filter((args) => args.channel_types).map((args) => Number(args.after) - Math.floor(restartedAt / 1000))).toEqual([-900, -900]);
  }, 2000);

  test("without an MCP gateway key, the pager says so and keeps no place, so a key that arrives later searches from its own minute", async () => {
    const { gateway, home, printed } = await minuteWithGateway({ key: false });
    expect(gateway.calls).toEqual([]);
    expect(printed).toContainEqual(expect.stringMatching(/ mention pager: the pager could not check which Slack account the bridge is signed in as, so it reads nothing now: This machine has no MCP gateway key\. Run hedge apply on this machine to pull its key from the hub\.$/));
    const later = checkedAt + 30 * 60_000;
    const keyed = await minuteWithGateway({ home, at: later });
    expect(keyed.gateway.searches().filter((args) => args.channel_types).map((args) => Number(args.after) - Math.floor(later / 1000))).toEqual([-900, -900]);
  });

  test("while its workflow is off, or its settings are wrong, the trigger runs without it", async () => {
    const off = temp.make("home-");
    const wrong = temp.make("home-");
    const offLines = await runUnpaired(off);
    const wrongLines = await runUnpaired(wrong, { pager: { ...pager, timeZone: "Mars/Olympus" } });
    expect([existsSync(pagerLog(off)), existsSync(pagerLog(wrong)), offLines.some((line) => line.includes("mention pager"))]).toEqual([false, false, false]);
    expect(wrongLines).toContain("mention pager off: slack.pagerTimeZone is not a time zone such as Europe/Berlin. Set it with hedge set slack.pagerTimeZone=<zone>.");
    expect(wrongLines.join("\n")).not.toContain("Mars");
  });

  test.each([
    ["slack.pagerFrom and slack.pagerUntil", { from: 22, until: 6 }],
    ["slack.pagerFrom and slack.pagerUntil", { from: 5, until: 25 }],
    ["slack.pagerFrom and slack.pagerUntil", { from: 5.5, until: 21 }],
    ["slack.pagerIgnoredUsers", { ignoredUsers: ["U0SAM", "sam"] }],
    ["slack.pagerGithubLogin", { githubLogin: "nora example" }],
    ["slack.pagerGithubRepo", { githubRepo: "octo-repo" }],
  ])("runs the trigger without the pager and names %s when it is wrong", async (named, wrong) => {
    const home = temp.make("home-");
    const printed = await runUnpaired(home, { pager: { ...pager, ...wrong } });
    expect([existsSync(pagerLog(home)), printed.filter((line) => line.includes("mention pager")).map((line) => line.startsWith(`mention pager off: ${named} `))]).toEqual([false, [true]]);
  });

  test("keeps the pager on with paging hours from 0 to 24 and GitHub facts set", async () => {
    const { home } = await minuteWithGateway({ settings: { ...pager, from: 0, until: 24, ignoredUsers: ["U0KIM", "W0BOT"], githubLogin: "nora-example", githubRepo: "octo-org/octo.repo" } });
    expect(pagerKinds(home)).toEqual(["mention", "late"]);
  });
});

describe("the reply waits for the title T3 writes", () => {
  function waitRig(title: (id: string, waitMs: number) => Promise<string>, real?: (clock: { now(): number; sleep(ms: number): Promise<void> }) => Threads) {
    let now = 1_700_000_000_000;
    let rejectReplies = 0;
    const timers = new Set<{ fire: () => void; at: number }>();
    let started = 0;
    let failing = false;
    const events: string[] = [];
    const logs: string[] = [];
    const asked: Record<string, PromiseWithResolvers<number>> = {};
    const titleAsked = (id: string) => (asked[id] ??= Promise.withResolvers<number>()).promise;
    const replied: Record<string, PromiseWithResolvers<void>> = {};
    const replyFor = (ts: string) => (replied[ts] ??= Promise.withResolvers<void>()).promise;
    const later = async (ms: number) => {
      now += ms;
      for (const timer of timers) if (timer.at <= now) (timers.delete(timer), timer.fire());
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };
    const threads = {
      start: async () => {
        if (failing) throw new Error("T3 did not answer");
        return { id: `T${++started}`, url: `https://app.t3.codes/threads/E1/T${started}` };
      },
      send: async () => true,
      title: ({ id, waitMs }: { id: string; waitMs: number }) => {
        (asked[id] ??= Promise.withResolvers<number>()).resolve(waitMs);
        return title(id, waitMs);
      },
    };
    const routed = marked(
      {
        owner, now: () => now, log: (line) => void logs.push(line),
        statePath: join(temp.make("state-"), "slack-trigger.json"),
        timer: (fire, ms) => {
          const timer = { fire, at: now + ms };
          timers.add(timer);
          return { cancel: () => void timers.delete(timer) };
        },
        launch: launchHere(real ? real({ now: () => now, sleep: later }) : threads, () => ({ critical: false, message: "" }), temp.make("home-")),
      },
      {
        said: (ts) => ({ user: ownerId, ts, text: `why ${ts}? :t3code:` }),
        refuses: (action) => action.action === "ephemeral" && rejectReplies > 0 && rejectReplies-- > 0,
        written: (line) => {
          events.push(line);
          const thread = line.match(/\/(T\d+)\|/)?.[1];
          if (thread) (replied[thread] ??= Promise.withResolvers<void>()).resolve();
        },
      },
    );
    return { ...routed, events, logs, titleAsked, replyFor, started: () => started, fail: (on: boolean) => void (failing = on), later, rejectReplies: (count: number) => void (rejectReplies = count), elapsed: () => now - 1_700_000_000_000 };
  }

  test("the :eyes: mark comes at once, the same mark starts nothing more, and the reply links the thread by the title T3 wrote", async () => {
    const title = Promise.withResolvers<string>();
    const { mark, events, titleAsked, started } = waitRig(() => title.promise);
    const handling = mark("1.1");
    await titleAsked("T1");
    expect(events).toEqual([":eyes: on 1.1"]);
    expect(await mark("1.1")).toBe("duplicate");
    expect(started()).toBe(1);
    title.resolve("Find why checkout fails");
    await handling;
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Find why checkout fails> on this machine."]);
  });

  test("when T3 cannot say the title, the reply goes with the first title, and the log says why", async () => {
    const { mark, events, logs } = waitRig(async () => Promise.reject(new Error("T3 did not answer")));
    await mark("1.1");
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Slack: why 1.1?> on this machine."]);
    expect(logs).toContain("C1:1.1:message: could not read the title of T1, so the reply names the first one: T3 did not answer");
  });

  test("when T3 gives no title within the wait, the reply goes with the first title, and the log says why", async () => {
    const { mark, events, logs, titleAsked, later } = waitRig(() => new Promise<string>(() => {}));
    const handling = mark("1.1");
    await titleAsked("T1");
    await later(59_999);
    expect(events).toEqual([":eyes: on 1.1"]);
    await later(1);
    await handling;
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Slack: why 1.1?> on this machine."]);
    expect(logs).toContain("C1:1.1:message: T3 gave no title of T1 within 60 s, so the reply names the first one");
  });

  test("a Slack launch asks T3 for a title, and a title T3 writes at 55 s goes in the reply, read by the real reader from T3's answers", async () => {
    const fixture = (name: string) => Bun.file(join(repoRoot, "src/integrations/t3/fixtures", name)).json();
    const [generating, generated] = [await fixture("title-generating.json"), await fixture("title-generated.json")];
    let elapsed = () => 0;
    let askedForTitle = false;
    const t3 = await startT3Stub({
      shell: { projects: [], threads: [] },
      environmentId: "E1",
      rpc: (tag, payload) => {
        const { threadId, generateTitle } = payload as { threadId?: string; generateTitle?: boolean };
        if (tag === "projects.ensureScratch") return { projectId: "scratch" };
        if (tag === "orchestration.launchThread") return (askedForTitle = generateTitle === true), { threadId: "T1" };
        if (tag === "orchestration.getThreadProjection" && threadId === "T1") return elapsed() >= 55_000 && askedForTitle ? generated : generating;
      },
    });
    stops.push(() => t3.stop());
    const rig = waitRig(async () => "not asked", (clock) => t3Threads(models, { home: t3.home }, clock));
    elapsed = rig.elapsed;
    await rig.mark("1.1");
    expect(rig.events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Capital of France> on this machine."]);
  });

  test("a reply the router refuses is logged once and never sent again, and the retries after it start nothing", async () => {
    const { mark, retry, deps, events, logs, started, rejectReplies } = waitRig(async () => "Find why checkout fails");
    rejectReplies(1);
    await mark("1.1");
    await retry();
    const restarted = (await import(`./lib/shared.ts?restart=${Date.now()}`)) as typeof import("./lib/shared.ts");
    await restarted.markSource(deps).retry();
    expect(events).toEqual([":eyes: on 1.1"]);
    expect(logs.filter((line) => line.includes("the ephemeral reply failed"))).toEqual(["C1:1.1:message: the ephemeral reply failed: denied"]);
    expect(started()).toBe(1);
  });

  test("while one reply waits for its title, another mark starts its thread and replies", async () => {
    const first = Promise.withResolvers<string>();
    const { mark, events, titleAsked } = waitRig(async (id) => (id === "T1" ? first.promise : "Second"));
    const waiting = mark("1.1");
    await titleAsked("T1");
    await mark("2.1");
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/E1/T2|Second> on this machine.");
    first.resolve("First");
    await waiting;
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/E1/T1|First> on this machine.");
  });

  test("a retry that starts a thread does not hold the next retry while its reply waits for the title", async () => {
    const first = Promise.withResolvers<string>();
    const { mark, retry, events, replyFor, fail } = waitRig(async (id) => (id === "T1" ? first.promise : "Second"));
    fail(true);
    await mark("1.1");
    await mark("2.1");
    fail(false);
    const retrying = retry();
    await replyFor("T2");
    first.resolve("First");
    await retrying;
    expect(events.filter((event) => event.startsWith("reply Started"))).toEqual([
      "reply Started <https://app.t3.codes/threads/E1/T2|Second> on this machine.",
      "reply Started <https://app.t3.codes/threads/E1/T1|First> on this machine.",
    ]);
  });

  test("hedge slack-trigger title prints, as JSON, the title the machine's T3 wrote once T3 answers with it", async () => {
    const generated = Promise.withResolvers<unknown>();
    const asked = Promise.withResolvers<void>();
    const t3 = await startT3Stub({ shell: { projects: [], threads: [] }, rpc: (tag, payload) => (tag === "orchestration.getThreadProjection" && (payload as { threadId: string }).threadId === "thread-9" ? (asked.resolve(), generated.promise) : undefined) });
    stops.push(() => t3.stop());
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), readStdin: async () => JSON.stringify({ threadId: "thread-9" }) });
    const printing = slackTrigger(["title"], deps);
    await asked.promise;
    expect(deps.printed).toEqual([]);
    generated.resolve({ thread: { title: "Restore the checkout API", titleRegeneration: null } });
    expect(await printing).toBe(0);
    expect(deps.printed).toEqual([JSON.stringify({ title: "Restore the checkout API" })]);
    await expect(slackTrigger(["title"], commandDeps(temp.make("home-"), { threads: t3Threads(models, { home: t3.home }), readStdin: async () => "{}" }))).rejects.toThrow("hedge slack-trigger title reads");
  });

  test("on a node, a title that the node cannot read leaves the first title in the reply", async () => {
    const hedge = processes((argv) => (argv[0] !== "ssh" ? undefined : argv.at(-1)!.endsWith("slack-trigger title") ? { code: 2, stdout: "Usage: hedge slack-trigger pair [--agent] | check | launch\n" } : { code: 0, stdout: `${JSON.stringify({ threadId: "t-1", url: "https://app.t3.codes/threads/env-1/t-1" })}\n` }));
    const { deps, mark, events, logs } = waitRig(async () => "unused");
    deps.launch = launchOnNodes(["devbox-1"], hedge.run, () => 0);
    await mark("1.1");
    const title = hedge.calls.find((call) => call.argv.at(-1)!.endsWith("slack-trigger title"))!;
    expect(title.argv.at(-2)).toBe("devbox-1");
    expect(JSON.parse(title.input!)).toEqual({ threadId: "t-1" });
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/env-1/t-1|Slack: why 1.1?> on devbox-1.");
    expect(logs.at(-1)).toContain("hedge slack-trigger title on devbox-1: Usage: hedge slack-trigger");
  });
});

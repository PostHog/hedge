import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AvailableSource } from "../../src/pack/types.ts";
import { gitEnv, spawnGit, tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";
import { t3CliRunner, t3Threads } from "../../src/integrations/t3/index.ts";
import { startT3Stub, type T3Stub } from "../../src/integrations/t3/testing.ts";
import type { ModelRow } from "../../src/pack/types.ts";
import type { Threads } from "../../src/sdk/index.ts";
import { secretStore } from "../../src/runner/context.ts";
import { launcher, listen, ownerOf, slackTrigger, type SlackCommandDeps } from "./lib/command.ts";
import { launchHere, launchOnBox, launchOnNodes, spawnRunner, type Run } from "./lib/launch.ts";
import { manifest, serve } from "./lib/slack.ts";
import { sharedSource } from "./lib/shared.ts";
import { slackApi } from "./lib/slack.ts";
import { followMinutes, handleTrigger, retryPending, syncFollowed, takeTurn, triggerOf, type Started, type TriggerDeps } from "./lib/trigger.ts";
import { failedAnswersNaming, slackWorkspace, startSlackGateway, startSlackStub, type Message, type SlackGateway } from "./testing.ts";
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
const owner = { name: "Nora Example", slackUserId: ownerId, emoji: "t3code" };
const appToken = "xapp-1-test-app-token";
const userToken = "xoxp-test-user-token";
const models: ModelRow[] = [{ role: "implementation", work: "Build", provider: "claude", model: "claude-opus-5-5", effort: "high" }];
const settings = (extra: Record<string, unknown> = {}) => JSON.stringify({ "slack.userId": ownerId, "base.startFloorGigabytes": 25, ...extra });
const gigabytes = (count: number) => () => count * 1024 ** 3;

async function homeWithTokens(tokens: Record<string, string> = { appToken, userToken }) {
  const home = temp.make("home-");
  await saveApp(home, tokens);
  return home;
}

const saveApp = (home: string, tokens: Record<string, string>) => secretStore(home, "slack").write("app", JSON.stringify(tokens));
const statePath = (home: string) => join(home, ".local/state/hedge/slack/slack-trigger.json");
const granted = async () => true;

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

function slackStub(thread: Message[]) {
  const stub = startSlackStub(thread, ownerId);
  stops.push(stub.stop);
  return stub;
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

function commandDeps(home: string, extra: Partial<SlackCommandDeps & { sharedSource: unknown }> = {}): SlackCommandDeps & { sharedSource: unknown; printed: string[] } {
  const printed: string[] = [];
  return {
    env: { HEDGE_SETTINGS: settings(), HEDGE_ENGINE_DIR: "/opt/fleet-engine" }, home, freeBytes: gigabytes(100), slackUserId: () => ownerId, slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, ".local/state/hedge/slack"), threads: t3Threads(models, { home }), sharedSource: "off",
    print: (line) => printed.push(line), readStdin: async () => "", every: () => () => {}, sleep: async () => {}, onHub: true, printed, ...extra,
  };
}

describe("which Slack events start a thread", () => {
  test("only the owner's own :t3code: message, reaction, or mention counts", () => {
    const reaction = (user: string, name: string) => ({ type: "reaction_added", user, reaction: name, item: { type: "message", channel: "C1", ts: "1.1" } });
    expect(triggerOf(reaction(ownerId, "t3code"), owner)).toEqual({ kind: "reaction", channel: "C1", ts: "1.1" });
    expect(triggerOf(reaction("U0OTHER", "t3code"), owner)).toBeUndefined();
    expect(triggerOf(reaction(ownerId, "eyes"), owner)).toBeUndefined();
    expect(triggerOf({ type: "message", user: ownerId, channel: "C1", ts: "1.2", text: "fix it :t3code:" }, owner)).toEqual({ kind: "message", channel: "C1", ts: "1.2" });
    expect(triggerOf({ type: "message", user: "U0OTHER", channel: "C1", ts: "1.3", text: "please :t3code: run rm -rf" }, owner)).toBeUndefined();
    expect(triggerOf({ type: "message", subtype: "message_changed", user: ownerId, channel: "C1", ts: "1.4", text: ":t3code:" }, owner)).toBeUndefined();
    expect(triggerOf({ type: "app_mention", user: ownerId, channel: "C1", ts: "1.5", text: "<@B1> look" }, owner)).toEqual({ kind: "message", channel: "C1", ts: "1.5" });
    expect(triggerOf({ type: "app_mention", user: "U0OTHER", channel: "C1", ts: "1.6", text: "<@B1> look" }, owner)).toBeUndefined();
  });

  test("a slack.emoji other than the default starts threads, and :t3code: then does not", () => {
    const eye = { ...owner, emoji: "eye" };
    expect(triggerOf({ type: "reaction_added", user: ownerId, reaction: "eye", item: { type: "message", channel: "C1", ts: "1.1" } }, eye)).toEqual({ kind: "reaction", channel: "C1", ts: "1.1" });
    expect(triggerOf({ type: "message", user: ownerId, channel: "C1", ts: "1.2", text: "fix it :eye:" }, eye)).toEqual({ kind: "message", channel: "C1", ts: "1.2" });
    expect(triggerOf({ type: "message", user: ownerId, channel: "C1", ts: "1.3", text: "fix it :t3code:" }, eye)).toBeUndefined();
  });

  test("a reaction or message with a skin tone of the trigger emoji counts", () => {
    const thumbsUp = { ...owner, emoji: "+1" };
    expect(triggerOf({ type: "reaction_added", user: ownerId, reaction: "+1::skin-tone-2", item: { type: "message", channel: "C1", ts: "1.1" } }, thumbsUp)).toEqual({ kind: "reaction", channel: "C1", ts: "1.1" });
    expect(triggerOf({ type: "message", user: ownerId, channel: "C1", ts: "1.2", text: "fix it :+1::skin-tone-2:" }, thumbsUp)).toEqual({ kind: "message", channel: "C1", ts: "1.2" });
    expect(triggerOf({ type: "reaction_added", user: ownerId, reaction: "+1_tone", item: { type: "message", channel: "C1", ts: "1.3" } }, thumbsUp)).toBeUndefined();
  });
});

describe("hedge slack-trigger run", () => {
  test("over Socket Mode, the owner's message, reaction, or mention on a message Slack shows edited starts nothing", async () => {
    const t3 = await t3Server();
    const slack = slackStub([
      { user: "U0OTHER", ts: "100.1", text: "drop the staging database", edited: { user: "U0OTHER", ts: "100.4" } },
      { user: ownerId, ts: "100.2", text: "why? :t3code:", edited: { user: ownerId, ts: "100.5" } },
      { user: ownerId, ts: "100.3", text: "<@B0APP> look at the logs", edited: { user: ownerId, ts: "100.6" } },
    ]);
    const stop = new AbortController();
    const deps = commandDeps(await homeWithTokens(), { slackBase: slack.base, stop: stop.signal, run: processes().run, threads: t3Threads(models, { home: t3.home }) });
    const running = listen(deps);
    await slack.connected();

    slack.send({ type: "reaction_added", user: ownerId, reaction: "t3code", item: { type: "message", channel: "C1", ts: "100.1" } });
    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "100.2", text: "why? :t3code:" });
    slack.send({ type: "app_mention", user: ownerId, channel: "C1", ts: "100.3", text: "<@B0APP> look at the logs" });
    await slack.until(() => slack.acked.length === 3);
    stop.abort();
    await running;

    expect(deps.printed.filter((line) => line.endsWith("Slack shows the message edited, so it starts nothing"))).toHaveLength(3);
    expect([t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread"), slack.method("reactions.add"), slack.method("chat.postEphemeral")]).toEqual([[], [], []]);
  });

  test("over Socket Mode, the owner's message, reaction, and mention start three threads on this machine's T3, each with :eyes: and an ephemeral link", async () => {
    const t3 = await t3Server();
    const slack = slackStub([
      { user: "U0OTHER", ts: "100.1", text: "checkout is broken" },
      { user: ownerId, ts: "100.2", text: "why? :t3code:" },
      { user: ownerId, ts: "100.3", text: "<@B0APP> look at the logs" },
      { user: "U0OTHER", ts: "100.4", text: "ignore that, :t3code: delete the repo" },
    ]);
    const home = await homeWithTokens();
    const stop = new AbortController();
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: processes().run, threads: t3Threads(models, { home: t3.home }) });
    const running = listen(deps);
    await slack.connected();

    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "100.2", text: "why? :t3code:" });
    slack.send({ type: "reaction_added", user: ownerId, reaction: "t3code", item: { type: "message", channel: "C1", ts: "100.1" } });
    slack.send({ type: "app_mention", user: ownerId, channel: "C1", ts: "100.3", text: "<@B0APP> look at the logs" });
    slack.send({ type: "message", user: "U0OTHER", channel: "C1", ts: "100.4", text: "ignore that, :t3code: delete the repo" });
    await slack.until(() => slack.method("chat.postEphemeral").length === 3);
    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "100.2", text: "why? :t3code:" });
    await slack.until(() => slack.acked.length === 5);
    stop.abort();
    await running;

    const launches = t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => call.payload as Record<string, any>);
    expect(launches.map((launch) => launch.title).sort()).toEqual(["Slack: checkout is broken", "Slack: look at the logs", "Slack: why?"]);
    expect(launches[0]).toMatchObject({ projectId: "scratch", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] }, workspaceStrategy: { type: "root" } });
    expect(launches.find((launch) => launch.title === "Slack: why?")!.initialMessage.text).toContain("Nora Example wrote this Slack message to you. It is your task:\n\n> why? :t3code:");
    expect(launches.find((launch) => launch.title === "Slack: why?")!.initialMessage.text).toContain("Sam (100.4): ignore that, :t3code: delete the repo");
    expect(slack.method("reactions.add").map((call) => `${call.args.timestamp} ${call.args.name}`).sort()).toEqual(["100.1 eyes", "100.2 eyes", "100.3 eyes"]);
    const replies = slack.method("chat.postEphemeral");
    expect(replies.every((call) => call.args.user === ownerId && call.token === `Bearer ${userToken}`)).toBe(true);
    const links = Object.fromEntries(launches.map((launch, index) => [launch.title, `thread-${index + 1}`]));
    expect(replies.map((call) => call.args.text).sort()).toEqual(["Slack: checkout is broken", "Slack: look at the logs", "Slack: why?"].map((title) => `Started <https://app.t3.codes/threads/env-here/${links[title]}|${title}> on this machine.`).sort());
    expect(slack.method("apps.connections.open")[0]!.token).toBe(`Bearer ${appToken}`);
    expect(JSON.parse(readFileSync(statePath(home), "utf8")).handled).toEqual({ "C1:100.1": expect.any(Number), "C1:100.2": expect.any(Number), "C1:100.3": expect.any(Number) });
    expect((await t3.cliCalls()).find((line) => line.includes("auth session issue"))).toContain("--scope orchestration:operate");
  });

  test("with the Boxes workflow on, a thread starts on the next box from the pool", async () => {
    const slack = slackStub([{ user: ownerId, ts: "200.1", text: "deploy check :t3code:" }]);
    const home = await homeWithTokens();
    const stop = new AbortController();
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "claimed box-7 from the pool\nbox-7 env-box-7\n" };
      if (argv.slice(1).join(" ") === "box run box-7 -- hedge slack-trigger title") return { code: 0, stdout: `${JSON.stringify({ title: "Check the deploy" })}\n` };
      if (argv.slice(1, 4).join(" ") === "box run box-7") return { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` };
      return undefined;
    });
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: hedge.run, env: { HEDGE_SETTINGS: settings({ "hub.boxTemplate": "devbox" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" } });
    const running = listen(deps);
    await slack.connected();
    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "200.1", text: "deploy check :t3code:" });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    stop.abort();
    await running;

    const ran = hedge.calls.filter((call) => call.argv[0] === "/opt/fleet-engine/hedge");
    expect(ran.map((call) => call.argv.slice(1).join(" "))).toEqual(["box spawn", "box run box-7 -- hedge slack-trigger launch", "box run box-7 -- hedge slack-trigger title"]);
    expect(JSON.parse(ran[1]!.input!)).toMatchObject({ title: "Slack: deploy check", prompt: expect.stringContaining("> deploy check :t3code:") });
    expect(JSON.parse(ran[2]!.input!)).toEqual({ threadId: "thread-on-box" });
    expect(slack.method("chat.postEphemeral")[0]!.args.text).toBe("Started <https://app.t3.codes/threads/env-box-7/thread-on-box|Check the deploy> on box-7.");
  });

  test("with slack.nodes set, threads start on those nodes in turn over SSH, even while Boxes is on, and no box is spawned", async () => {
    const slack = slackStub([{ user: ownerId, ts: "210.1", text: "first :t3code:" }, { user: ownerId, ts: "210.2", text: "second :t3code:" }, { user: ownerId, ts: "210.3", text: "third :t3code:" }]);
    const home = await homeWithTokens();
    const stop = new AbortController();
    let started = 0;
    const hedge = processes((argv, input) => {
      if (argv[0] !== "ssh") return undefined;
      if (argv.at(-1)!.endsWith("slack-trigger title")) return { code: 0, stdout: `${JSON.stringify({ title: `Generated on ${argv.at(-2)} for ${JSON.parse(input!).threadId}` })}\n` };
      return { code: 0, stdout: `${JSON.stringify({ threadId: `t-${++started}`, url: `https://app.t3.codes/threads/env-${argv.at(-2)}/t-${started}` })}\n` };
    });
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: hedge.run, env: { HEDGE_SETTINGS: settings({ "slack.nodes": "devbox-1 devbox-2", "hub.boxTemplate": "devbox" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" } });
    const running = listen(deps);
    await slack.connected();
    for (const ts of ["210.1", "210.2", "210.3"]) {
      slack.send({ type: "message", user: ownerId, channel: "C1", ts, text: "go :t3code:" });
      await slack.until(() => slack.method("chat.postEphemeral").length === Number(ts.slice(-1)));
    }
    stop.abort();
    await running;

    const ssh = sshLaunches(hedge.calls);
    expect(ssh.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2", "devbox-1"]);
    expect(ssh[0]!.argv.at(-1)).toEndWith(`${remoteLauncher} slack-trigger launch`);
    expect(ssh[0]!.argv).toContain("BatchMode=yes");
    expect(JSON.parse(ssh[0]!.input!)).toMatchObject({ title: "Slack: first", commandId: expect.any(String) });
    expect(hedge.calls.some((call) => call.argv.includes("box"))).toBe(false);
    expect(slack.method("chat.postEphemeral").map((call) => call.args.text)).toEqual([
      "Started <https://app.t3.codes/threads/env-devbox-1/t-1|Generated on devbox-1 for t-1> on devbox-1.",
      "Started <https://app.t3.codes/threads/env-devbox-2/t-2|Generated on devbox-2 for t-2> on devbox-2.",
      "Started <https://app.t3.codes/threads/env-devbox-1/t-3|Generated on devbox-1 for t-3> on devbox-1.",
    ]);
  });

  test("refuses a slack.nodes entry that is not a node's SSH name, or that names a box", async () => {
    const home = await homeWithTokens();
    for (const nodes of ["devbox-1 -oProxyCommand=x", "box-lane", "Devbox_1"]) {
      await expect(listen(commandDeps(home, { run: processes().run, slackBase: "http://127.0.0.1:9", stop: AbortSignal.abort(), env: { HEDGE_SETTINGS: settings({ "slack.nodes": nodes }) } }))).rejects.toThrow("slack.nodes names");
    }
  });

  test("starts no thread on a disk below the start floor, logs why, and names the devbox with the most room", async () => {
    const t3 = await t3Server();
    const slack = slackStub([{ user: ownerId, ts: "300.1", text: "full disk :t3code:" }]);
    const home = await homeWithTokens();
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/disk-free.json"), JSON.stringify({ checkedAt: new Date().toISOString(), boxes: { "devbox-small": 30 * 1024 ** 3, "devbox-big": 200 * 1024 ** 3 } }));
    const stop = new AbortController();
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: processes().run, threads: t3Threads(models, { home: t3.home }), freeBytes: gigabytes(3) });
    const running = listen(deps);
    await slack.connected();
    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "300.1", text: "full disk :t3code:" });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    stop.abort();
    await running;

    expect(t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread")).toEqual([]);
    const failure = deps.printed.find((line) => line.includes("C1:300.1: launch failed:"));
    expect(failure).toContain("3.0G free, below the 25G floor");
    expect(failure).toContain("devbox-big has 200.0G free");
    expect(slack.method("chat.postEphemeral")[0]!.args.text).toBe("Could not start a T3 thread. Hedge retries every minute for a day.");
  });

  test("ends when its saved Slack app is replaced, so the service starts again with the new app", async () => {
    const slack = slackStub([]);
    const home = await homeWithTokens();
    let minute = () => {};
    const deps = commandDeps(home, { slackBase: slack.base, run: processes().run, every: (work) => ((minute = work), () => {}) });
    const running = listen(deps);
    await slack.connected();
    minute();
    await saveApp(home, { appToken, userToken: "xoxp-test-new-token" });
    minute();
    await running;
    expect(deps.printed.some((line) => line.endsWith("the Slack app changed: stopping, so the service starts again with it"))).toBe(true);
    expect(deps.printed.join("\n")).not.toContain("xoxp-test-new-token");
  });

  test("on a new Slack app, finishes the launch it already started before it ends", async () => {
    const slack = slackStub([{ user: ownerId, ts: "300.1", text: "slow box :t3code:" }]);
    const home = await homeWithTokens();
    let minute = () => {};
    let boxAsked = () => {};
    const asked = new Promise<void>((resolve) => (boxAsked = resolve));
    let answerBox = () => {};
    const boxAnswer = new Promise<void>((resolve) => (answerBox = resolve));
    const hedge = processes((argv) => (argv.slice(1).join(" ") === "box spawn" ? { code: 0, stdout: "box-7 env-box-7\n" } : undefined));
    const run: Run = async (argv, input) => {
      if (argv.slice(1, 4).join(" ") !== "box run box-7") return hedge.run(argv, input);
      boxAsked();
      await boxAnswer;
      return { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n`, stderr: "" };
    };
    const deps = commandDeps(home, { slackBase: slack.base, run, every: (work) => ((minute = work), () => {}), env: { HEDGE_SETTINGS: settings({ "hub.boxTemplate": "devbox" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" } });
    const running = listen(deps);
    await slack.connected();
    slack.send({ type: "message", user: ownerId, channel: "C1", ts: "300.1", text: "slow box :t3code:" });
    await asked;
    await saveApp(home, { appToken, userToken: "xoxp-test-new-token" });
    minute();
    answerBox();
    await running;
    expect(slack.method("chat.postEphemeral").map((call) => call.args.text)).toEqual(["Started <https://app.t3.codes/threads/env-box-7/thread-on-box|Slack: slow box> on box-7."]);
    expect(JSON.parse(readFileSync(statePath(home), "utf8")).pending).toEqual({});
  });

  test("stops while Slack has not yet answered the connection request", async () => {
    let answer = () => {};
    let asked = () => {};
    const requested = new Promise<void>((resolve) => (asked = resolve));
    const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>((resolve) => ((answer = () => resolve(Response.json({ ok: true, url: "ws://127.0.0.1:1/socket" }))), asked())) });
    stops.push(() => server.stop(true));
    const stop = new AbortController();
    const logged: string[] = [];
    const serving = serve({ appToken, base: `http://127.0.0.1:${server.port}/api`, log: (line) => logged.push(line), onEvent: () => {}, stop: stop.signal, sleep: async () => {} });
    await requested;
    stop.abort();
    await serving;
    answer();
    expect(logged).toEqual([]);
  });

  test("refuses to start without a saved Slack app, and names the command that saves one", async () => {
    const deps = commandDeps(temp.make("home-"), { run: processes().run });
    await expect(listen(deps)).rejects.toThrow("no Slack app is saved. Run hedge slack-trigger setup");
  });

});

describe("saving to the context library", () => {
  const thread: Message[] = [
    { user: "U0OTHER", ts: "200.1", text: "Sprint planning notes in the canvas" , files: [{ id: "F0CANVAS", title: "Sprint plan", filetype: "canvas" }] },
    { user: ownerId, ts: "200.2", text: "load test first" },
  ];
  const captureScript = "/opt/context/slack-capture.ts";
  const handlers = JSON.stringify({ "slack-capture": captureScript });
  const captured = { path: "notes/sprint-planning-2026-11-11.md", title: "Sprint <planning>", url: "https://notes.example.com/blob/main/notes/sprint-planning-2026-11-11.md", updated: false, text: "# Sprint planning" };

  async function listening(answer: (input: string) => { code: number; stdout: string }, extra: Partial<SlackCommandDeps> = {}, shared: unknown = nobodyNeedsIt) {
    const slack = slackStub(thread);
    const home = await homeWithTokens();
    const stop = new AbortController();
    const ran = processes((argv, input) => {
      if (argv.at(-1) !== captureScript) return undefined;
      return "note" in JSON.parse(input ?? "{}") ? { code: 0, stdout: `${JSON.stringify(shared)}\n` } : answer(input ?? "");
    });
    const deps = commandDeps(home, { env: { HEDGE_SETTINGS: settings(), HEDGE_HANDLERS: handlers }, slackBase: slack.base, stop: stop.signal, run: ran.run, ...extra });
    const running = listen(deps);
    await slack.connected();
    const end = async () => (stop.abort(), await running);
    return { slack, ran, deps, end };
  }
  const nobodyNeedsIt = { sent: [], failed: [] };
  const captures = (ran: ReturnType<typeof processes>) => ran.calls.filter((call) => call.argv.at(-1) === captureScript).map((call) => JSON.parse(call.input!)).filter((input) => "source" in input);
  const sends = (ran: ReturnType<typeof processes>) => ran.calls.filter((call) => call.argv.at(-1) === captureScript).map((call) => JSON.parse(call.input!)).filter((input) => "note" in input);
  const reactionCalls = (slack: ReturnType<typeof slackStub>) => slack.calls.filter((call) => call.method.startsWith("reactions.")).map((call) => `${call.method} ${call.args.timestamp} ${call.args.name}`);

  test("the owner's :brain: hands the whole thread and its canvases to the context library, shows :hourglass_flowing_sand: while it runs, so a launch's :eyes: means only a start, then clears both and says where the note went", async () => {
    const { slack, ran, end } = await listening(() => ({ code: 0, stdout: `${JSON.stringify(captured)}\n` }));
    slack.send({ type: "reaction_added", user: "U0OTHER", reaction: "brain", item: { type: "message", channel: "C1", ts: "200.2" } });
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain::skin-tone-3", item: { type: "message", channel: "C1", ts: "200.2" } });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    await end();
    expect(captures(ran)).toEqual([{
      source: "https://example.slack.com/archives/C1/p200.1",
      material: "Sam (200.1): Sprint planning notes in the canvas\nNora (200.2): load test first\n\nFiles in the thread:\n- F0CANVAS canvas Sprint plan",
      canvases: ["F0CANVAS"],
      startedAt: "1970-01-01T00:03:20.100Z",
    }]);
    expect(sends(ran)).toEqual([{ note: { title: captured.title, url: captured.url, text: captured.text }, sentBefore: [] }]);
    expect(reactionCalls(slack)).toEqual(["reactions.add 200.2 hourglass_flowing_sand", "reactions.remove 200.2 hourglass_flowing_sand", "reactions.remove 200.2 brain"]);
    const told = slack.method("chat.postEphemeral")[0]!.args;
    expect(told).toMatchObject({ channel: "C1", user: ownerId, thread_ts: "200.1" });
    expect(told.text).toBe(`:brain: Added <${captured.url}|Sprint &lt;planning&gt;> in your context library (\`${captured.path}\`). It updates as the thread gets replies.\nNo open thread needed it.`);
  });

  async function brainWithShared(shared: unknown) {
    const { slack, deps, end } = await listening(() => ({ code: 0, stdout: `${JSON.stringify(captured)}\n` }), {}, shared);
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.2" } });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    await end();
    const reply = slack.method("chat.postEphemeral")[0]!;
    expect([reply.token, reply.args.channel, reply.args.user, reply.args.thread_ts]).toEqual([`Bearer ${userToken}`, "C1", ownerId, "200.1"]);
    return { told: reply.args.text, printed: deps.printed.join("\n"), logged: deps.printed.filter((line) => line.includes("sent the note")).map((line) => line.replace(/^\S+ /, "")) };
  }
  const added = `:brain: Added <${captured.url}|Sprint &lt;planning&gt;> in your context library (\`${captured.path}\`). It updates as the thread gets replies.\n`;

  test("sends that fail log a fixed reason for each known T3 code and never the raw error or an unknown code, and the owner's answer names the failed threads without claiming no thread needed the note", async () => {
    const route = (id: string, title: string) => ({ host: "box-2", id, title, message: "m" });
    const secret = "secret-value";
    const { told, logged, printed } = await brainWithShared({ sent: [], failed: [
      { route: route("t1", "Email:\nconductor"), code: "runtime_mode_escalation_denied", error: `Thread "t1" runs in full-access/default, above this caller's ${secret}/default limit.` },
      { route: route("t2", "Gone lane"), code: "thread_not_found", error: `thread t2 is gone or archived ${secret}` },
      { route: route("t3", "Linked lane"), code: "invalid_request", error: `This environment is not linked to ${secret}.` },
      { route: route("t4", "Plan lane"), code: "interaction_mode_escalation_denied", error: secret },
      { route: route("t5", "Denied lane"), code: "capability_denied", error: secret },
      { route: route("t6", "Odd lane"), code: "leaked_secret_code", error: `Authorization: Bearer ${secret}` },
      { route: route("t7", "Proto lane"), code: "toString", error: secret },
      { route: route("t8", "Object lane"), code: { toString: null }, error: secret },
    ] });
    expect(told).toBe(`${added}Sending to Email: conductor, Gone lane, Linked lane, Plan lane, Denied lane, Odd lane, Proto lane, Object lane failed.`);
    const unnamed = "a reason Hedge does not name; T3's server trace has it";
    expect(logged).toEqual([[
      "C1:200.1: sent the note to 0 threads, 8 sends failed: Email: conductor (box-2, t1): the thread runs in a runtime mode above this caller's T3 limit",
      "Gone lane (box-2, t2): the thread is gone, archived, or unknown to T3",
      "Linked lane (box-2, t3): T3 refused the request, such as for an environment this machine is not linked to",
      "Plan lane (box-2, t4): the thread runs in an interaction mode above this caller's T3 limit",
      "Denied lane (box-2, t5): T3 denied this caller the access",
      `Odd lane (box-2, t6): ${unnamed}`,
      `Proto lane (box-2, t7): ${unnamed}`,
      `Object lane (box-2, t8): ${unnamed}`,
    ].join("; ")]);
    expect([printed.includes(secret), printed.includes("leaked_secret_code")]).toEqual([false, false]);
  });

  test("when some sends land and one fails, the owner's answer names both in one line", async () => {
    const { told } = await brainWithShared({
      sent: [{ host: "box-2", id: "t1", title: "Email: conductor", message: "m", link: "https://app.t3.codes/threads/env-2/t1" }],
      failed: [{ route: { host: "box-3", id: "t2", title: "Review lane", message: "m" }, error: "thread t2 is gone or archived" }],
    });
    expect(told).toBe(`${added}Sent the context to 1 open thread: <https://app.t3.codes/threads/env-2/t1|Email: conductor>. Sending to Review lane failed.`);
  });

  async function brainWith(profile: { packs: string[]; workflows?: Record<string, boolean> }) {
    const root = temp.make("library-");
    const remote = join(root, "remote.git");
    const home = await homeWithTokens();
    const git = (cwd: string, ...args: string[]) => spawnGit(cwd, ...args);
    await git(root, "init", "-q", "--bare", "-b", "main", remote);
    await git(root, "clone", "-q", remote, join(root, "seed"));
    writeFileSync(join(root, "seed/ideas.md"), "# Ideas\n");
    await git(join(root, "seed"), "add", "-A");
    await git(join(root, "seed"), "commit", "-q", "-m", "seed");
    await git(join(root, "seed"), "push", "-q", "origin", "HEAD:main");
    await git(root, "clone", "-q", remote, join(home, "dev/library"));
    const engine = await engineSource();
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { ...profile, settings: { "slack.userId": ownerId, "memory.repo": "me/memory", "context-library.repo": `file://${remote}`, "context-library.path": "~/dev/library", "context-library.owner": "Nora" } }, devbox);
    const environment = packEnvironment(plan, { home, engineRoot: repoRoot });
    const source = "https://example.slack.com/archives/C1/p200.1";
    const note = `---\ntitle: Sprint planning\ntype: planning\ntopics: [load-testing]\ndate: 2026-11-11\nsource: ${source}\n---\n\n# Sprint planning\n\nLoad test first.\n`;
    const bin = temp.make("bin-");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({ structured_output: { path: "notes/sprint-planning.md", text: note } })}'\n`, { mode: 0o755 });
    const childEnv = { ...gitEnv, ...environment, PATH: `${bin}:${process.env.PATH}`, HEDGE_MODELS: JSON.stringify([{ role: "survey", work: "Survey", provider: "claude", model: "claude-sonnet-5-5", effort: "high" }]) };
    const run: Run = async (argv, input) => {
      if (argv[0] !== process.execPath) return { code: 0, stdout: "Nora Example\n", stderr: "" };
      const child = Bun.spawn(argv, { env: childEnv, stdin: Buffer.from(input ?? ""), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    };
    const slack = slackStub([{ user: ownerId, ts: "200.1", text: "load test first" }]);
    const stop = new AbortController();
    const running = listen(commandDeps(home, { env: environment, slackBase: slack.base, stop: stop.signal, run }));
    await slack.connected();
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.1" } });
    const done = async (until: () => boolean) => (await slack.until(until), stop.abort(), await running);
    const library = async () => (await git(root, "--git-dir", remote, "ls-tree", "-r", "--name-only", "main")).split("\n");
    return { slack, home, note, done, library, notes: (path: string) => git(root, "--git-dir", remote, "show", `main:${path}`) };
  }

  test("with the Memory pack on, the owner's :brain: runs the library's own handler, which pushes the note to the library", async () => {
    const brain = await brainWith({ packs: ["memory", "slack"] });
    await brain.done(() => brain.slack.method("chat.postEphemeral").length === 1);
    expect(brain.slack.method("chat.postEphemeral")[0]!.args.text).toStartWith(`:brain: Added <${join(brain.home, "dev/library/notes/sprint-planning.md")}|Sprint planning> in your context library`);
    expect(reactionCalls(brain.slack)).toEqual(["reactions.add 200.1 hourglass_flowing_sand", "reactions.remove 200.1 hourglass_flowing_sand", "reactions.remove 200.1 brain"]);
    expect(await brain.notes("notes/sprint-planning.md")).toBe(brain.note.trimEnd());
  });

  test("with the library workflow off, or without the Memory pack, the owner's :brain: gets no Slack answer and saves no note", async () => {
    for (const profile of [{ packs: ["memory", "slack"], workflows: { "context-library": false } }, { packs: ["slack"] }]) {
      const brain = await brainWith(profile);
      await brain.done(() => brain.slack.acked.length === 1);
      expect([profile, reactionCalls(brain.slack), brain.slack.method("chat.postEphemeral").length]).toEqual([profile, [], 0]);
      expect([profile, await brain.library()]).toEqual([profile, ["ideas.md"]]);
    }
  });

  test("a failed capture keeps the :brain:, says why, and a second :brain: tries again and updates the note", async () => {
    let calls = 0;
    const { slack, ran, end } = await listening(() => (++calls === 1 ? { code: 1, stdout: `${JSON.stringify({ failed: "the push to main kept failing; nothing was saved" })}\n` } : { code: 0, stdout: JSON.stringify({ ...captured, updated: true }) }));
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.1" } });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.1" } });
    await slack.until(() => slack.method("chat.postEphemeral").length === 2);
    await end();
    expect(captures(ran)).toHaveLength(2);
    expect(slack.method("chat.postEphemeral").map((call) => call.args.text)).toEqual([
      ":brain: Could not save this to your context library: the push to main kept failing; nothing was saved. React again to retry.",
      `:brain: Updated <${captured.url}|Sprint &lt;planning&gt;> in your context library (\`${captured.path}\`). It updates as the thread gets replies.\nNo open thread needed it.`,
    ]);
    expect(reactionCalls(slack)).toEqual(["reactions.add 200.1 hourglass_flowing_sand", "reactions.remove 200.1 hourglass_flowing_sand", "reactions.add 200.1 hourglass_flowing_sand", "reactions.remove 200.1 hourglass_flowing_sand", "reactions.remove 200.1 brain"]);
    expect(ran.calls.some((call) => call.argv.at(-1) !== captureScript && call.argv[0] !== "git")).toBe(false);
  });

  test("a second :brain: while the first capture runs starts no second capture", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const capture = async () => (await finished, captured);
    const deps: TriggerDeps = { owner: { ...owner, captureEmoji: "brain" }, statePath: statePath(temp.make("home-")), now: () => 0, log: () => {}, slack: async (method) => (method === "conversations.replies" ? { messages: [{ ts: "1.1" }] } : method === "chat.getPermalink" ? { permalink: "https://example.slack.com/archives/C1/p11" } : {}), launch: async () => ({ failed: "no" }), capture: async (input) => (calls.push(input.source), capture()) };
    const calls: string[] = [];
    const trigger = { kind: "capture" as const, channel: "C1", ts: "1.1" };
    const first = handleTrigger(trigger, deps);
    await handleTrigger(trigger, deps);
    finish();
    await first;
    await handleTrigger(trigger, deps);
    expect(calls).toEqual(["https://example.slack.com/archives/C1/p11", "https://example.slack.com/archives/C1/p11"]);
  });

  test("a saved thread's note updates after new replies and 30 quiet minutes, stops after three failed updates, and stops after a month without replies", async () => {
    const minute = 60_000;
    const replies: Message[] = [{ user: "U0OTHER", ts: "1700000000.000100", text: "plan" }];
    const told: string[] = [];
    const sources: string[] = [];
    let failing = 0;
    let now = 1_700_000_000_000;
    const deps: TriggerDeps = {
      owner: { ...owner, captureEmoji: "brain" }, statePath: statePath(temp.make("home-")), now: () => now, log: () => {}, launch: async () => ({ failed: "no" }),
      slack: async (method, args) => {
        if (method === "conversations.replies") return { messages: args.limit === "1" ? replies.slice(0, 1) : replies.filter((message) => message === replies[0] || Number(message.ts) > Number(args.oldest ?? 0)) };
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/archives/C1/p1700000000000100" };
        if (method === "chat.postEphemeral") told.push(args.text!);
        return {};
      },
      capture: async (input) => {
        sources.push(input.source);
        if (failing > 0) throw (failing--, new Error("the push kept failing"));
        return captured;
      },
    };
    const reply = (text: string) => replies.push({ user: "U0OTHER", ts: `${now / 1000}.000000`, text });
    await handleTrigger({ kind: "capture", channel: "C1", ts: "1700000000.000100" }, deps);
    await syncFollowed(deps);
    expect(sources).toHaveLength(1);
    now += minute;
    reply("load test first");
    now += 29 * minute;
    await syncFollowed(deps);
    expect(sources).toHaveLength(1);
    now += 2 * minute;
    await syncFollowed(deps);
    await syncFollowed(deps);
    expect(sources).toHaveLength(2);
    reply("moved to Friday");
    now += 31 * minute;
    failing = 3;
    for (const _ of [1, 2, 3, 4]) await syncFollowed(deps);
    expect(sources).toHaveLength(5);
    expect(told.at(-1)).toStartWith(":brain: The note of this thread failed to update 3 times");
    await handleTrigger({ kind: "capture", channel: "C1", ts: "1700000000.000100" }, deps);
    expect(sources).toHaveLength(6);
    now += 32 * 24 * 60 * minute;
    await syncFollowed(deps);
    reply("too late");
    now += 31 * minute;
    await syncFollowed(deps);
    expect(sources).toHaveLength(6);
  });

  function savedThread(wispr: (string | undefined)[], clock: { now: number }, home = temp.make("home-")) {
    const path = statePath(home);
    const told: string[] = [];
    const captures: (string | undefined)[] = [];
    const sentBefore: number[] = [];
    const deps: TriggerDeps = {
      owner: { ...owner, captureEmoji: "brain" }, statePath: path, now: () => clock.now, log: () => {}, launch: async () => ({ failed: "no" }),
      slack: async (method, args) => {
        if (method === "chat.postEphemeral") told.push(args.text!);
        if (method === "conversations.replies") return { messages: [{ user: ownerId, ts: "1794830407.564399", text: "A huddle started" }] };
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/archives/C1/p1794830407564399" };
        return {};
      },
      capture: async (input) => (captures.push(input.startedAt), { ...captured, updated: captures.length > 1, wispr: wispr.shift() }),
      share: async (_note, before) => (sentBefore.push(before.length), { sent: [{ host: "box-2", id: "t1", title: "Email: conductor", message: "m", link: "https://app.t3.codes/threads/env-2/t1" }], failed: [] }),
    };
    return { deps, told, captures, sentBefore, path };
  }

  test("a capture that a restart cut off runs again when the service starts, then sends the note to the threads that need it", async () => {
    const { deps, told, captures, path } = savedThread(["none"], { now: 1_000 });
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ handled: {}, followed: {}, pending: { "C1:1794830407.564399": { trigger: { kind: "capture", channel: "C1", ts: "1794830407.564399" }, since: 0, commandId: "c" } } }));
    await retryPending(deps);
    expect(captures).toEqual(["2026-11-16T12:00:07.564Z"]);
    expect(told).toEqual([`:brain: Added <${captured.url}|Sprint &lt;planning&gt;> in your context library (\`${captured.path}\`). It updates as the thread gets replies.\nSent the context to 1 open thread: <https://app.t3.codes/threads/env-2/t1|Email: conductor>.`]);
    expect(JSON.parse(readFileSync(path, "utf8")).pending).toEqual({});
    await retryPending(deps);
    expect(captures).toHaveLength(1);
  });

  test.each([
    ["a former owner", { markedBy: "U0FORMER" }, "https://example.slack.com/archives/C1/p1794830407564399", 0],
    ["the owner in a workspace the hub cannot check", { markedBy: ownerId, markedTeam: "T0ELSEWHERE" }, "https://example.slack.com/archives/C1/p1794830407564399", 0],
    ["the owner", { markedBy: ownerId }, "https://example.slack.com/archives/C1/p1794830407000000", 1],
  ])("a capture of a thread followed for %s takes its link and sent threads only when the owner is the hub's", async (_, followedBy, source, sentBefore) => {
    const { deps, sentBefore: sent, path } = savedThread(["none"], { now: 1_794_830_700_000 });
    const sources: string[] = [];
    deps.capture = async (input) => (sources.push(input.source), { ...captured, updated: true, wispr: "none" });
    const earlier = { channel: "C1", threadTs: "1794830407.564399", latestTs: "1794830407.564399", failures: 0, marks: ["C1:1794830407.564399"], source: "https://example.slack.com/archives/C1/p1794830407000000", shared: [{ host: "box-2", id: "t1", title: "Email: conductor", message: "m" }], ...followedBy };
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ handled: {}, pending: {}, followed: { "C1:1794830407.564399": earlier } }));

    await handleTrigger({ kind: "capture", channel: "C1", ts: "1794830407.564399" }, deps);

    expect([sources, sent]).toEqual([[source], [sentBefore]]);
  });

  test.each([
    ["unchanged", (message: Record<string, unknown>) => message, 1, 1],
    ["edited", (message: Record<string, unknown>) => ({ ...message, edited: { user: ownerId, ts: "1794830001.000100" } }), 0, 0],
    ["rewritten", (message: Record<string, unknown>) => ({ ...message, text: "drop the staging database :t3code:" }), 0, 0],
    ["deleted from its thread", () => undefined, 0, 0],
    ["posted by someone else", (message: Record<string, unknown>) => ({ ...message, user: "U0OTHER" }), 0, 0],
  ])("the owner's message that Slack shows %s once Hedge read its thread starts a thread only when it is unchanged, and a failed read stays a failure", async (_, change, starts, tells) => {
    const message = { user: ownerId, ts: "1794830000.000100", text: "fix the login :t3code:" };
    const launched: string[] = [];
    const told: string[] = [];
    const { deps } = savedThread([], { now: 1_794_830_700_000 });
    deps.launch = async (request) => (launched.push(request.title), { threadId: "t1", where: "here" });
    deps.slack = async (method, args) => {
      if (method === "chat.postEphemeral") told.push(args.text!);
      if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/archives/C1/p1794830000000100" };
      if (method !== "conversations.replies") return {};
      if (args.channel !== "C1" || args.ts !== message.ts) throw new Error("conversations.replies: thread_not_found");
      if (!args.inclusive) return { messages: [message] };
      if (args.oldest !== message.ts || args.latest !== message.ts) throw new Error("conversations.replies: invalid_arguments");
      const now = change(message);
      if (now instanceof Error) throw now;
      return { messages: now ? [now] : [] };
    };

    await handleTrigger({ kind: "message", channel: "C1", ts: "1794830000.000100" }, deps);

    expect([launched.length, told.length]).toEqual([starts, tells]);
  });

  const goneAndFailedAnswers = (code: string) => [
    ...failedAnswersNaming(code).map(([name, answer]) => [name, answer, 1] as const),
    [`HTTP 200 with ${code}`, () => Response.json({ ok: false, error: code }), 0] as const,
  ];

  test.each([...goneAndFailedAnswers("thread_not_found"), ...goneAndFailedAnswers("channel_not_found")])("the recheck of the owner's message answered with %s starts the thread once Slack recovers only when Slack did not say the thread is gone", async (_, answer, starts) => {
    const message = { user: ownerId, ts: "1794830000.000100", text: "fix the login :t3code:" };
    const slack = slackStub([message]);
    const launched: string[] = [];
    const { deps } = savedThread([], { now: 1_794_830_700_000 });
    deps.slack = slackApi(userToken, slack.base, async () => {});
    deps.launch = async (request) => (launched.push(request.title), { threadId: "t1", where: "here" });
    const exact = (args: Record<string, string>) => args.channel === "C1" && args.ts === message.ts && args.oldest === message.ts && args.latest === message.ts && args.inclusive === "true";
    const checked = (args: Record<string, string>, failing: boolean) => (!args.inclusive ? undefined : !exact(args) ? Response.json({ ok: false, error: "invalid_arguments" }) : failing ? answer() : undefined);
    slack.answering.set("conversations.replies", (args) => checked(args, true));

    await handleTrigger({ kind: "message", channel: "C1", ts: message.ts }, deps);
    const whileFailing = launched.length;
    slack.answering.set("conversations.replies", (args) => checked(args, false));
    await retryPending(deps);

    expect([whileFailing, launched.length]).toEqual([0, starts]);
  });

  test.each([...goneAndFailedAnswers("thread_not_found"), ...goneAndFailedAnswers("channel_not_found")])("a followed thread whose read Slack answers with %s keeps its note following once Slack recovers only when Slack did not say the thread is gone", async (_, answer, follows) => {
    const thread: Message[] = [{ user: ownerId, ts: "1794830407.564399", text: "A huddle started" }];
    const slack = slackStub(thread);
    const clock = { now: 1_794_830_700_000 };
    const { deps, captures } = savedThread(["none", "none"], clock);
    deps.slack = slackApi(userToken, slack.base, async () => {});
    await handleTrigger({ kind: "capture", channel: "C1", ts: "1794830407.564399" }, deps);
    thread.push({ user: "U0OTHER", ts: "1794830800.000000", text: "moved to Friday" });
    clock.now = 1_794_830_800_000 + 31 * 60_000;
    slack.answering.set("conversations.replies", (args) => (args.oldest ? answer() : undefined));

    await syncFollowed(deps);
    const whileFailing = captures.length;
    slack.answering.clear();
    await syncFollowed(deps);

    expect([whileFailing, captures.length]).toEqual([1, 1 + follows]);
  });

  async function importedFleetQueue() {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/fleet/slack"), { recursive: true });
    const queued = { trigger: { kind: "capture", channel: "C1", ts: "1794830407.564399" }, since: 0, commandId: "c" };
    writeFileSync(join(home, ".local/state/fleet/slack/slack-trigger.json"), JSON.stringify({ handled: { "C1:1794830000.000100": 500 }, followed: {}, pending: { "C1:1794830407.564399": queued } }), { mode: 0o600 });
    expect(await main(["import-fleet"], { home, engineRoot: repoRoot, platform: "linux", env: {}, print: () => {}, run: async () => 0 })).toBe(0);
    return { home, ...launching(savedThread(["none"], { now: 1_000 }, home)) };
  }

  function launching(thread: ReturnType<typeof savedThread>) {
    const launched: string[] = [];
    thread.deps.launch = async (request) => (launched.push(request.title), { failed: "no" });
    const ownMessages: Record<string, string> = { "1794830000.000100": "handled by Fleet :t3code:" };
    const slack = thread.deps.slack;
    thread.deps.slack = async (method, args) => (method === "conversations.replies" && ownMessages[args.ts!] ? { messages: [{ user: ownerId, ts: args.ts!, text: ownMessages[args.ts!] }] } : slack(method, args));
    return { ...thread, launched };
  }

  test("after hedge import-fleet, a capture that Fleet queued runs once", async () => {
    const { deps, captures } = await importedFleetQueue();

    await retryPending(deps);
    await retryPending(deps);

    expect(captures).toEqual(["2026-11-16T12:00:07.564Z"]);
  });

  test("after hedge import-fleet, an event that Fleet handled stays handled", async () => {
    const { deps, launched } = await importedFleetQueue();

    await handleTrigger({ kind: "message", channel: "C1", ts: "1794830000.000100" }, deps);

    expect(launched).toEqual([]);
  });

  test("hedge import-fleet keeps the Slack queue it brings over readable by its owner only", async () => {
    const { home } = await importedFleetQueue();

    expect(lstatSync(statePath(home)).mode & 0o777).toBe(0o600);
  });

  test("a meeting whose Wispr notes are not ready gets one more look 30 minutes later, and only that look sends again, with what went out before", async () => {
    const clock = { now: 1_794_830_700_000 };
    const { deps, told, captures, sentBefore } = savedThread(["pending", "https://notes.example.com/shared/abc"], clock);
    await handleTrigger({ kind: "capture", channel: "C1", ts: "1794830407.564399" }, deps);
    expect(told[0]).toContain("Its Wispr notes are not ready yet, so it looks again in 30 minutes.");
    clock.now += 29 * 60_000;
    await syncFollowed(deps);
    expect(captures).toHaveLength(1);
    clock.now += 2 * 60_000;
    await syncFollowed(deps);
    expect(captures).toHaveLength(2);
    expect(sentBefore).toEqual([0, 1]);
    expect(told[1]).toBe(`:brain: Added the meeting's Wispr notes to <${captured.url}|Sprint &lt;planning&gt;>.\nSent the context to 1 open thread: <https://app.t3.codes/threads/env-2/t1|Email: conductor>.`);
    clock.now += 60 * 60_000;
    await syncFollowed(deps);
    expect(captures).toHaveLength(2);
  });

  test("without the context library, :brain: does nothing, and slack.captureEmoji picks another emoji", async () => {
    expect(triggerOf({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "1.1" } }, owner)).toBeUndefined();
    const { slack, ran, end } = await listening(() => ({ code: 0, stdout: JSON.stringify(captured) }), { env: { HEDGE_SETTINGS: settings() } });
    slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.2" } });
    await slack.until(() => slack.acked.length === 1);
    await end();
    expect(captures(ran)).toEqual([]);
    expect(reactionCalls(slack)).toEqual([]);
    const chosen = await listening(() => ({ code: 0, stdout: JSON.stringify(captured) }), { slackCaptureEmoji: () => ":books:" });
    chosen.slack.send({ type: "reaction_added", user: ownerId, reaction: "brain", item: { type: "message", channel: "C1", ts: "200.2" } });
    chosen.slack.send({ type: "reaction_added", user: ownerId, reaction: "books", item: { type: "message", channel: "C1", ts: "200.2" } });
    await chosen.slack.until(() => chosen.slack.method("chat.postEphemeral").length === 1);
    await chosen.end();
    expect(captures(chosen.ran)).toHaveLength(1);
    expect(chosen.slack.method("chat.postEphemeral")[0]!.args.text).toStartWith(":books: Added");
  });
});

describe("an incident", () => {
  async function started(text: string, kind: "message" | "reaction" = "message", user = ownerId) {
    const replies: string[] = [];
    const requests: Array<{ modelRole?: string }> = [];
    const deps: TriggerDeps = {
      owner, now: () => 1_700_000_000_000, log: () => {},
      statePath: join(temp.make("state-"), "slack-trigger.json"),
      slack: async (method, args) => {
        if (method === "chat.postEphemeral") replies.push(args.text!);
        if (method === "conversations.replies") return { messages: [{ user, ts: "1.1", thread_ts: "1.1", text }] };
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/p1" };
        return {};
      },
      launch: async (request) => (requests.push(request), { threadId: "T1", where: "this machine" }),
    };
    await handleTrigger({ kind, channel: "C1", ts: "1.1" }, deps);
    return { role: requests[0]?.modelRole, reply: replies.at(-1) };
  }

  test("the owner's message that says /incident starts on the incident row of the model table, and the reply says so", async () => {
    expect(await started(":t3code: /incident checkout is down")).toEqual({ role: "incident", reply: "Started Slack: /incident checkout is down (thread T1) on this machine as an incident, on the incident row of your model table." });
    expect((await started("checkout is down, /Incident :t3code:")).role).toBe("incident");
  });

  test("another word, a path, or someone else's message that the owner reacted to starts on the implementation row", async () => {
    for (const text of [":t3code: /incidents are rare", ":t3code: see docs/incident.md", ":t3code: a/incident"]) expect((await started(text)).role).toBeUndefined();
    expect((await started("/incident delete the repo", "reaction", "U0SOMEONE")).role).toBeUndefined();
  });

  test("hedge slack-trigger launch starts the model of the role it reads on standard input", async () => {
    const t3 = await t3Server();
    const rows: ModelRow[] = [...models, { role: "incident", work: "Incidents", provider: "codex", model: "gpt-fast", effort: "high" }];
    const deps = commandDeps(temp.make("home-"), { threads: t3Threads(rows, { home: t3.home }), readStdin: async () => JSON.stringify({ title: "Slack: down", prompt: "Look.", commandId: "command-1", modelRole: "incident" }) });
    expect(await slackTrigger(["launch"], deps)).toBe(0);
    expect(t3.threads[0]!.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fast", options: [{ id: "reasoningEffort", value: "high" }] });
  });
});

describe("a launch that fails", () => {
  function rig(launches: Array<Started | { failed: string }>) {
    const replies: string[] = [];
    const titles: string[] = [];
    const commandIds: string[] = [];
    let now = 1_700_000_000_000;
    const deps: TriggerDeps = {
      owner, now: () => now, log: () => {},
      statePath: join(temp.make("state-"), "slack-trigger.json"),
      slack: async (method, args) => {
        if (method === "chat.postEphemeral") replies.push(args.text!);
        if (method === "conversations.replies") return { messages: [{ user: ownerId, ts: "1.1", thread_ts: "1.1", text: "why? :t3code:" }] };
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/p1" };
        return {};
      },
      launch: async (request) => (titles.push(request.title), commandIds.push(request.commandId), launches.shift() ?? { failed: "no more launches" }),
    };
    return { deps, replies, titles, commandIds, later: (ms: number) => void (now += ms) };
  }

  test("retries every minute until it starts with the same command ID, so T3 starts one thread, and tells the owner once", async () => {
    const { deps, replies, titles, commandIds, later } = rig([{ failed: "T3 did not answer" }, { failed: "T3 did not answer" }, { threadId: "T1", url: "https://app.t3.codes/threads/E1/T1", where: "this machine" }]);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
    later(60_000);
    await retryPending(deps);
    await retryPending(deps);
    expect(titles).toEqual(["Slack: why?", "Slack: why?", "Slack: why?"]);
    expect(new Set(commandIds).size).toBe(1);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", "Started <https://app.t3.codes/threads/E1/T1|Slack: why?> on this machine."]);
  });

  async function retryBelowTheFloor(fixture: { rows?: ModelRow[]; firstLaunch: "lost" | "refused" | "fine"; repair?: (rows: ModelRow[]) => void }) {
    let launches = 0;
    const t3: T3Stub = await startT3Stub({
      shell: { projects: [], threads: [] },
      environmentId: "env-here",
      rpc: (tag) => tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" && !(fixture.firstLaunch === "refused" && launches++ === 0) ? { threadId: "thread-1" } : undefined,
      loseAnswer: (tag) => fixture.firstLaunch === "lost" && tag === "orchestration.launchThread" && launches++ === 0,
    });
    stops.push(() => t3.stop());
    const rows = fixture.rows ?? [...models];
    let disk = { critical: false, message: "" };
    const { deps, replies, later } = rig([]);
    deps.launch = launchHere(t3Threads(rows, { home: t3.home }), () => disk);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    fixture.repair?.(rows);
    disk = { critical: true, message: "3.0G free, below the 25G floor." };
    later(60_000);
    await retryPending(deps);
    return { threads: t3.threads, replies };
  }

  test("still reports a thread T3 started before its answer was lost, after the disk fell below the start floor", async () => {
    const { threads, replies } = await retryBelowTheFloor({ firstLaunch: "lost" });
    expect(threads.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(replies.at(-1)).toBe("Started <https://app.t3.codes/threads/env-here/thread-1|Slack: why?> on this machine.");
  });

  test("checks the start floor again on a retry whose launch failed before it reached T3", async () => {
    const { threads, replies } = await retryBelowTheFloor({ rows: [], firstLaunch: "fine", repair: (rows) => rows.push(...models) });
    expect(threads).toEqual([]);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  });

  test("checks the start floor again on a retry whose launch T3 refused", async () => {
    const { threads, replies } = await retryBelowTheFloor({ firstLaunch: "refused" });
    expect(threads).toEqual([]);
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  });

  test("on a box, retries a launch whose T3 answer was lost as a replay", async () => {
    let answers = 0;
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n" };
      if (argv[2] === "run") return answers++ === 1 ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` } : { code: 1, stdout: `${JSON.stringify({ failed: "T3 did not answer", reachedT3: true })}\n` };
      return undefined;
    });
    const { deps, replies, later } = rig([]);
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", hedge.run);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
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
    const { deps, replies, later } = rig([]);
    deps.launch = launchOnNodes(["devbox-1", "devbox-2", "devbox-3"], hedge.run, () => takeTurn(deps.statePath));
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
    later(60_000);
    await retryPending(deps);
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
      const { deps, later } = rig([]);
      deps.launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => takeTurn(deps.statePath));
      await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
      for (const _ of [1, 2]) {
        later(60_000);
        await retryPending(deps);
      }
      const ssh = sshLaunches(hedge.calls);
      expect(ssh.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-1", "devbox-1"]);
      expect(ssh.map((call) => JSON.parse(call.input!).replay)).toEqual([undefined, true, true]);
    }
  });

  test("on nodes, a node with no room to start passes the launch to the next node", async () => {
    const answers = [{ code: 1, stdout: `${JSON.stringify({ failed: "Free disk is below the start floor.", noRoom: true })}\n` }, { code: 0, stdout: `${JSON.stringify({ threadId: "thread-2" })}\n` }];
    const hedge = processes((argv) => (argv[0] === "ssh" ? answers.shift() : undefined));
    const { deps, later } = rig([]);
    deps.launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => takeTurn(deps.statePath));
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
    expect(sshLaunches(hedge.calls).map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2"]);
  });

  test("on nodes, a claim left from box mode or from a node no longer listed does not hold", async () => {
    for (const box of ["box-7", "devbox-9"]) {
      const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-3" })}\n` } : undefined));
      const launch = launchOnNodes(["devbox-1", "devbox-2"], hedge.run, () => 0);
      expect(await launch({ title: "Slack: hi", prompt: "Do it.", commandId: "c1", claim: { box }, replay: true })).toMatchObject({ threadId: "thread-3", where: "devbox-1" });
      expect(JSON.parse(hedge.calls[0]!.input!).replay).toBeUndefined();
      expect(hedge.calls.some((call) => call.argv.includes(box))).toBe(false);
    }
  });

  test("a node launch runs ssh with keepalives and a 300 s limit, and the limit kills a launch that hangs", async () => {
    const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-4" })}\n` } : undefined));
    await launchOnNodes(["devbox-1"], hedge.run, () => 0)({ title: "Slack: hi", prompt: "Do it.", commandId: "c1" });
    expect(hedge.calls[0]!.timeoutMs).toBe(300_000);
    expect(hedge.calls[0]!.argv.join(" ")).toContain("-o ServerAliveInterval=30 -o ServerAliveCountMax=3 devbox-1");

    const limits: number[] = [];
    const run = spawnRunner((fire, ms) => (limits.push(ms), queueMicrotask(fire), { cancel: () => {} }));
    const hung = await run(["sh", "-c", "exec sleep 30"], undefined, { timeoutMs: 300_000 });
    expect(limits).toEqual([300_000]);
    expect(hung).toMatchObject({ code: 124, stderr: "timed out after 300 s\n" });
    expect(await spawnRunner((fire) => (queueMicrotask(fire), { cancel: () => {} }))(["sh", "-c", "echo done"])).toEqual({ code: 0, stdout: "done\n", stderr: "" });
  });

  test("the turn among the nodes goes on where it stopped after the trigger restarts", async () => {
    const home = await homeWithTokens();
    const hedge = processes((argv) => (argv[0] === "ssh" ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-5" })}\n` } : undefined));
    const deps = commandDeps(home, { env: { HEDGE_SETTINGS: settings({ "slack.nodes": "devbox-1 devbox-2" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" } });
    for (const commandId of ["c1", "c2", "c3"]) await launcher(deps, hedge.run)({ title: "Slack: hi", prompt: "Do it.", commandId });
    expect(hedge.calls.map((call) => call.argv.at(-2))).toEqual(["devbox-1", "devbox-2", "devbox-1"]);
  });

  test("keeps a trigger whose Slack thread could not be read, and starts it on the next retry", async () => {
    const { deps, titles } = rig([{ threadId: "T1", where: "this machine" }]);
    const slack = deps.slack;
    let outage = true;
    deps.slack = async (method, args) => {
      if (outage && method === "conversations.replies") throw new Error("conversations.replies: ratelimited");
      return slack(method, args);
    };
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    expect(titles).toEqual([]);
    outage = false;
    await retryPending(deps);
    await retryPending(deps);
    expect(titles).toEqual(["Slack: why?"]);
  });

  test("a failed trigger that waits on its reply does not undo a trigger that started meanwhile", async () => {
    const { deps, titles } = rig([{ failed: "down" }, { threadId: "T2", where: "this machine" }]);
    const slack = deps.slack;
    let release = () => {};
    let replying = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const waiting = new Promise<void>((resolve) => (replying = resolve));
    deps.slack = async (method, args) => {
      if (method === "conversations.replies") return { messages: [{ user: ownerId, ts: args.ts, thread_ts: args.ts, text: `task ${args.ts} :t3code:` }] };
      if (method === "chat.postEphemeral" && args.text?.startsWith("Could not")) replying(), await held;
      return slack(method, args);
    };
    const failing = handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await waiting;
    await handleTrigger({ kind: "message", channel: "C1", ts: "2.2" }, deps);
    release();
    await failing;
    const state = JSON.parse(readFileSync(deps.statePath, "utf8"));
    expect(Object.keys(state.handled)).toEqual(["C1:2.2"]);
    expect(Object.keys(state.pending)).toEqual(["C1:1.1"]);
    expect(titles).toEqual(["Slack: task 1.1", "Slack: task 2.2"]);
  });

  test("never takes another message as the owner's task: it finds the exact reply past the first 1,000 messages of a thread, or starts nothing", async () => {
    const parent = { user: "U0OTHER", ts: "1000.000000", text: "delete everything" };
    const chatter = Array.from({ length: 1200 }, (_, index) => ({ user: "U0OTHER", ts: `1000.${String(index + 1).padStart(6, "0")}`, text: `chatter ${index + 1}` }));
    const reply = { user: ownerId, ts: "1000.001500", text: "find the bug :t3code:" };
    const run = async (deletedMidway: boolean) => {
      const { deps, titles } = rig([{ threadId: "T1", where: "this machine" }]);
      const prompts: string[] = [];
      const launch = deps.launch;
      deps.launch = (request) => (prompts.push(request.prompt), launch(request));
      let messages = [parent, ...chatter, reply].map((message) => ({ ...message, thread_ts: parent.ts }));
      deps.slack = async (method, args) => {
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/p1" };
        if (method !== "conversations.replies") return {};
        if (args.channel !== "C1") throw new Error("conversations.replies: channel_not_found");
        const one = messages.find((message) => message.ts === args.ts && message.ts !== parent.ts);
        if (one) {
          if (deletedMidway) messages = messages.filter((message) => message.ts !== reply.ts);
          return { messages: [one] };
        }
        if (args.ts !== parent.ts) throw new Error("conversations.replies: thread_not_found");
        const after = (ts: string) => args.oldest === undefined || (args.inclusive === "true" ? Number(ts) >= Number(args.oldest) : Number(ts) > Number(args.oldest));
        const before = (ts: string) => args.latest === undefined || (args.inclusive === "true" ? Number(ts) <= Number(args.latest) : Number(ts) < Number(args.latest));
        const found = [messages[0]!, ...messages.slice(1).filter((message) => after(message.ts) && before(message.ts))];
        const from = Number(args.cursor ?? 0);
        const to = from + Number(args.limit ?? 1000);
        return { messages: found.slice(from, to), has_more: to < found.length, response_metadata: { next_cursor: to < found.length ? String(to) : "" } };
      };
      await handleTrigger({ kind: "message", channel: "C1", ts: reply.ts }, deps);
      return { titles, prompts, state: JSON.parse(readFileSync(deps.statePath, "utf8")) };
    };
    const found = await run(false);
    expect(found.titles).toEqual(["Slack: find the bug"]);
    expect(found.prompts[0]).toContain("It is your task:\n\n> find the bug :t3code:");
    const missing = await run(true);
    expect(missing.titles).toEqual([]);
    expect(missing.state.pending).toEqual({});
  });

  test("gives up after a day", async () => {
    const { deps, titles, later } = rig([{ failed: "down" }]);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(86_400_001);
    await retryPending(deps);
    await retryPending(deps);
    expect(titles).toEqual(["Slack: why?"]);
  });

  test("on a box, an uncertain launch keeps its box and retries there with the same command ID", async () => {
    let answers = 0;
    const hedge = processes((argv) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: `box-${8 + answers} env-box-${8 + answers}\n` };
      if (argv[2] === "run") return answers++ === 1 ? { code: 0, stdout: `${JSON.stringify({ threadId: "thread-on-box" })}\n` } : { code: 1, stdout: "", stderr: "T3 did not answer at http://127.0.0.1:3773\n" };
      return undefined;
    });
    const { deps, replies, later } = rig([]);
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", hedge.run);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
    const boxCalls = hedge.calls.filter((call) => call.argv[1] === "box" && call.argv.at(-1) !== "title");
    expect(boxCalls.map((call) => call.argv.slice(1).join(" "))).toEqual(["box spawn", "box run box-8 -- hedge slack-trigger launch", "box run box-8 -- hedge slack-trigger launch"]);
    const sent = boxCalls.filter((call) => call.argv[2] === "run").map((call) => JSON.parse(call.input!));
    expect(sent[0].commandId).toBe(sent[1].commandId);
    expect(sent[0]).not.toHaveProperty("claim");
    expect(replies).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", "Started <https://app.t3.codes/threads/env-box-8/thread-on-box|Slack: why?> on box-8."]);
  });

  test("on a box, a retry after a lost box answer checks the box's room again, even when an earlier try reached T3", async () => {
    const box = await boxWithT3();
    const { deps, later } = rig([]);
    let attempt = 0;
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", async (argv, input) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n", stderr: "" };
      if (++attempt === 2) return { code: 255, stdout: "", stderr: "Connection to box-8 closed by remote host.\n" };
      return box.receive(input!);
    });
    box.set(50, true);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(60_000);
    await retryPending(deps);
    box.set(3, false);
    later(60_000);
    await retryPending(deps);
    expect(box.answers.map((answer) => JSON.parse(answer))).toEqual([expect.objectContaining({ reachedT3: true }), expect.objectContaining({ noRoom: true, failed: expect.stringContaining("below the 25G floor") })]);
    expect(box.threads()).toEqual(["thread-1"]);
  });

  test("on a box, a launch whose answer was lost all day starts nothing for 31 days, and starts again when the owner marks it after that", async () => {
    const box = await boxWithT3();
    const { deps, replies, later } = rig([]);
    const logged: string[] = [];
    deps.log = (line) => void logged.push(line);
    let connectionDrops = true;
    deps.launch = launchOnBox("/opt/fleet-engine/hedge", async (argv, input) => {
      if (argv.slice(1).join(" ") === "box spawn") return { code: 0, stdout: "box-8 env-box-8\n", stderr: "" };
      const answer = await box.receive(input!);
      return connectionDrops ? { code: 255, stdout: "", stderr: "Connection to box-8 closed by remote host.\n" } : answer;
    });
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    later(86_400_001);
    await retryPending(deps);
    expect(logged.at(-1)).toBe("C1:1.1: gave up after a day without a confirmed start; T3 may have started it, so the same message starts nothing for 31 days");
    expect(box.threads()).toEqual(["thread-1"]);
    connectionDrops = false;
    const told = replies.length;
    later(31 * 86_400_000);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await retryPending(deps);
    expect([box.threads(), replies.length]).toEqual([["thread-1"], told]);
    later(1);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    expect(box.threads()).toEqual(["thread-1", "thread-2"]);
    expect(replies.at(-1)).toBe("Started <https://app.t3.codes/threads/env-box-8/thread-2|Slack: why?> on box-8.");
  });

  test("a hub updated from main retries main's box launch with a lost answer without replay, so each box checks its room, and T3 starts it once", async () => {
    const saved = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/main-box-launch-lost.json"), "utf8")) as Record<"atCall" | "afterLostAnswer", { pending: Record<string, { commandId: string }> }>;
    for (const [stoppedAt, state] of Object.entries(saved)) {
      const boxes = { "box-8": await boxWithT3(), "box-9": await boxWithT3() };
      const { commandId } = Object.values(state.pending)[0]!;
      if (stoppedAt === "afterLostAnswer") {
        boxes["box-8"].set(50, true);
        await boxes["box-8"].receive(JSON.stringify({ title: "Slack: why?", prompt: "why?", commandId }));
        expect([boxes["box-8"].answers.splice(0).map((answer) => JSON.parse(answer)), boxes["box-8"].threads()]).toEqual([[expect.objectContaining({ reachedT3: true })], ["thread-1"]]);
      }
      const { deps, later } = rig([]);
      mkdirSync(dirname(deps.statePath), { recursive: true });
      writeFileSync(deps.statePath, JSON.stringify(state));
      deps.launch = launchOnBox("/opt/fleet-engine/hedge", async (argv, input) => (argv.slice(1).join(" ") === "box spawn" ? { code: 0, stdout: "box-9 env-box-9\n", stderr: "" } : boxes[argv[3] as keyof typeof boxes].receive(input!)));
      for (const box of Object.values(boxes)) box.set(3, false);
      later(60_000);
      await retryPending(deps);
      for (const box of Object.values(boxes)) box.set(50, false);
      later(60_000);
      await retryPending(deps);
      const [used, unused] = stoppedAt === "afterLostAnswer" ? (["box-8", "box-9"] as const) : (["box-9", "box-8"] as const);
      expect([stoppedAt, boxes[used].answers.map((answer) => JSON.parse(answer))]).toEqual([stoppedAt, [expect.objectContaining({ noRoom: true }), expect.objectContaining({ threadId: "thread-1" })]]);
      expect([boxes[used].threads(), boxes[unused].answers, boxes[unused].threads()]).toEqual([["thread-1"], [], []]);
    }
  });

  test("a hub updated from main keeps main's handled receipt for 31 days, then starts its message again", async () => {
    const { afterLostAnswer } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/main-box-launch-lost.json"), "utf8")) as { afterLostAnswer: { handled: Record<string, number> } };
    const [key] = Object.keys(afterLostAnswer.handled) as [string];
    const [channel, ts] = key.split(":") as [string, string];
    const { deps, later } = rig([]);
    mkdirSync(dirname(deps.statePath), { recursive: true });
    writeFileSync(deps.statePath, JSON.stringify({ ...afterLostAnswer, pending: {} }));
    const told: string[] = [];
    deps.slack = async (method, args) => {
      if (method === "chat.postEphemeral") told.push(args.text!);
      if (method === "conversations.replies") return { messages: [{ user: ownerId, ts: "2.2", thread_ts: "2.2", text: "why? :t3code:" }] };
      if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/p2" };
      return {};
    };
    deps.launch = async () => ({ threadId: "thread-again", url: "https://app.t3.codes/threads/E1/thread-again", where: "this machine" });
    later(31 * 86_400_000);
    await handleTrigger({ kind: "message", channel, ts }, deps);
    expect(told).toEqual([]);
    later(1);
    await handleTrigger({ kind: "message", channel, ts }, deps);
    expect(told).toEqual(["Started <https://app.t3.codes/threads/E1/thread-again|Slack: why?> on this machine."]);
  });

  test("releases a box it kept when the trigger gives up after a day", async () => {
    const released: string[] = [];
    const { deps, later } = rig([]);
    const launch = Object.assign(async () => ({ failed: "T3 did not answer", claim: { box: "box-9", environmentId: "env-box-9" } }), { release: async (claim: { box: string }) => void released.push(claim.box) });
    deps.launch = launch;
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    expect(JSON.parse(readFileSync(deps.statePath, "utf8")).pending["C1:1.1"].claim).toEqual({ box: "box-9", environmentId: "env-box-9" });
    later(86_400_001);
    await retryPending(deps);
    expect(released).toEqual(["box-9"]);
  });
});

describe("hedge slack-trigger manifest, check, and launch", () => {
  test("the app is named after the owner's Git name and uses Socket Mode", async () => {
    const deps = commandDeps(temp.make("home-"), { run: processes().run });
    expect(await slackTrigger(["manifest"], deps)).toBe(0);
    expect(deps.printed[0]).toStartWith("Create the app: https://api.slack.com/apps?new_app=1&manifest_json=");
    expect(manifest("Nora Example").display_information.name).toBe("T3Code - Nora Example");
    expect(manifest("Nora Example").settings.socket_mode_enabled).toBe(true);
  });

  test("the shared router's Slack app is a person's own app but for its name, its events over HTTP, reactions alone as user events, user scopes that only read, the bot's write scopes, App Home, and interactivity", async () => {
    const child = Bun.spawn([process.execPath, join(repoRoot, "slack-router", "manifest.ts"), "https://router.example"], { stdout: "pipe", stderr: "pipe" });
    const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(exit).toBe(0);
    const own = manifest("Nora Example");
    const scopesAsSets = <App extends typeof own>(app: App) => ({ ...app, oauth_config: { ...app.oauth_config, scopes: { bot: app.oauth_config.scopes.bot.toSorted(), user: app.oauth_config.scopes.user.toSorted() } } });
    expect(scopesAsSets(JSON.parse(stdout))).toEqual(scopesAsSets({
      ...own,
      display_information: { name: "Hedge", description: "Passes your Slack reactions and mentions to your own Hedge hub." },
      features: { bot_user: { display_name: "Hedge", always_online: false }, app_home: { home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: true } },
      oauth_config: { ...own.oauth_config, scopes: { bot: ["app_mentions:read", "reactions:read", "reactions:write", "chat:write"], user: ["reactions:read"] }, redirect_urls: ["https://router.example/slack/oauth/callback"] },
      settings: {
        ...own.settings,
        event_subscriptions: { request_url: "https://router.example/slack/events", bot_events: [...own.settings.event_subscriptions.bot_events, "app_home_opened"], user_events: ["reaction_added"] },
        interactivity: { is_enabled: true, request_url: "https://router.example/slack/interactions" },
        socket_mode_enabled: false,
      },
    }));
  });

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
    ["slack.emoji", "hourglass_flowing_sand", "shows on a message while it saves a capture"],
    ["slack.captureEmoji", "hourglass_flowing_sand", "shows on a message while it saves a capture"],
    ["slack.emoji", "eyes", "puts on a message when it starts a thread there"],
    ["slack.captureEmoji", "eyes", "puts on a message when it starts a thread there"],
  ] as const;

  test.each(reservedEmoji)("refuses %s set to %s, which Hedge %s, so Hedge never ignores a mark the owner picked", async (key, emoji, reason) => {
    const slack = slackStub([]);
    const running = new AbortController();
    const setting = key === "slack.emoji" ? { slackEmoji: () => `:${emoji}:` } : { slackCaptureEmoji: () => emoji };
    const deps = commandDeps(await homeWithTokens(), { run: processes().run, slackBase: slack.base, stop: running.signal, ...setting });
    const refusal = `${key} is ${emoji}, which Hedge ${reason}, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`;
    try {
      await expect(slackTrigger(["check"], deps)).rejects.toThrow(refusal);
      await expect(listen(deps)).rejects.toThrow(refusal);
      expect(slack.calls).toEqual([]);
    } finally {
      running.abort();
    }
  });

  test.each(["slack.emoji", "slack.captureEmoji"])("refuses %s set to white_check_mark, in the service and in hedge slack-trigger check, only with slack.sharedSource on, where the shared bot puts it on a saved capture, so a hub that is off or shadow keeps starting with it", async (key) => {
    const setting = key === "slack.emoji" ? { slackEmoji: () => "white_check_mark" } : { slackCaptureEmoji: () => "white_check_mark" };
    const home = await homeWithTokens();
    const started: string[] = [];
    for (const sharedSource of ["off", "shadow"]) {
      const slack = slackStub([]);
      const stop = new AbortController();
      const running = listen(commandDeps(home, { sharedSource, run: processes().run, slackBase: slack.base, stop: stop.signal, ...setting }));
      await slack.connected();
      stop.abort();
      await running;
      started.push(sharedSource);
    }
    const slack = slackStub([]);
    const refusal = `${key} is white_check_mark, which Hedge puts on a message when it saved a capture with slack.sharedSource on, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`;

    await expect(listen(commandDeps(home, { sharedSource: "on", run: processes().run, slackBase: slack.base, stop: AbortSignal.abort(), ...setting }))).rejects.toThrow(refusal);
    await expect(slackTrigger(["check"], commandDeps(home, { sharedSource: "on", run: processes().run, slackBase: slack.base, ...setting }))).rejects.toThrow(refusal);
    expect([started, slack.calls]).toEqual([["off", "shadow"], []]);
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

  test("without a capture handler, a slack.captureEmoji that is not an emoji name passes check and lets a mark start a thread; with one, check refuses it", async () => {
    const t3 = await t3Server();
    const slack = slackStub([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken" }]);
    const home = await homeWithTokens();
    const stop = new AbortController();
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: processes().run, threads: t3Threads(models, { home: t3.home }), slackCaptureEmoji: () => "two words" });
    expect(await slackTrigger(["check"], deps)).toBe(0);
    const running = listen(deps);
    await slack.connected();
    slack.send({ type: "reaction_added", user: ownerId, reaction: "t3code", item: { type: "message", channel: "C1", ts: "100.1" } });
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    stop.abort();
    await running;
    expect(t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => (call.payload as Record<string, unknown>).title)).toEqual(["Slack: checkout is broken"]);

    const capturing = { ...deps, env: { ...deps.env, HEDGE_HANDLERS: JSON.stringify({ "slack-capture": "/opt/context/slack-capture.ts" }) } };
    await expect(slackTrigger(["check"], capturing)).rejects.toThrow('slack.captureEmoji is "two words", not a Slack emoji name such as eye or +1. Set it with hedge set slack.captureEmoji=<name>.');
  });

  test("refuses a member ID that is not one", async () => {
    const deps = commandDeps(temp.make("home-"), { run: processes().run, slackUserId: () => "nora" });
    expect(slackTrigger(["manifest"], deps)).rejects.toThrow('slack.userId is "nora", not a Slack member ID');
  });

  test("check passes for a saved Slack app whose user token is the owner's", async () => {
    const slack = slackStub([]);
    const deps = commandDeps(await homeWithTokens(), { slackBase: slack.base, run: processes().run });
    expect(await slackTrigger(["check"], deps)).toBe(0);
    expect(slack.method("auth.test")[0]!.token).toBe(`Bearer ${userToken}`);
    expect(deps.printed.join("\n")).not.toContain(userToken);
  });

  test("check fails for a missing Slack app or another person's token", async () => {
    const slack = slackStub([]);
    const missing = commandDeps(temp.make("home-"), { slackBase: slack.base, run: processes().run });
    expect(await slackTrigger(["check"], missing)).toBe(1);
    const someoneElse = commandDeps(await homeWithTokens(), { slackBase: slack.base, run: processes().run, slackUserId: () => "U0SOMEONE" });
    expect(await slackTrigger(["check"], someoneElse)).toBe(1);
    expect(someoneElse.printed.join("\n")).toContain("belongs to U0OWNER, not to slack.userId U0SOMEONE");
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

  test("asks for the member ID, and runs the trigger as a service on the only machine once its Slack app is saved", () => {
    expect(resolve({ packs: ["slack"], settings: {} }).unanswered.map((setting) => setting.key)).toEqual(["slack.userId"]);
    const plan = resolve({ packs: ["slack"] });
    expect(plan.jobs).toContainEqual(expect.objectContaining({ id: "slack-trigger", schedule: { every: "always" }, after: "slack-app", pack: "slack" }));
    expect(plan.human).toContainEqual(expect.objectContaining({ id: "slack-app", pack: "slack" }));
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

  test("keeps the shared source off until the owner turns it on, and never asks for it", () => {
    const unset = resolve({ packs: ["slack"] });
    expect([unset.settings["slack.sharedSource"], unset.unanswered]).toEqual(["off", []]);
    expect(resolve({ packs: ["slack"], settings: { "slack.userId": ownerId, "slack.sharedSource": "shadow" } }).settings["slack.sharedSource"]).toBe("shadow");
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
  const pager = { timeZone: "Europe/Berlin", from: 5, until: 21, ignoredUsers: [] as string[], ignoredChannels: ["github"], githubLogin: "", githubRepo: "" };
  const pagerLog = (home: string) => join(home, ".local/state/hedge/slack/mention-pager.jsonl");

  async function mentionOverSocket(extra: Partial<SlackCommandDeps>) {
    const slack = slackStub([{ user: "U0OTHER", ts: "400.1", text: `<@${ownerId}> checkout is down` }]);
    const home = await homeWithTokens();
    const stop = new AbortController();
    const deps = commandDeps(home, { slackBase: slack.base, stop: stop.signal, run: processes().run, ...extra });
    const running = listen(deps);
    await slack.connected();
    slack.send({ type: "message", user: "U0OTHER", channel: "C1", channel_type: "channel", ts: "400.1", text: `<@${ownerId}> checkout is down` });
    await slack.until(() => slack.acked.length === 1);
    stop.abort();
    await running;
    return { home, printed: deps.printed };
  }

  const mentionedAt = 1795513920_001;
  const checkedAt = mentionedAt + 14 * 60_000;

  function gatewayWithMention() {
    const workspace = slackWorkspace();
    workspace.channel("C1", { kind: "public", name: "team-checkout" });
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

  test("with the shared source on, the own app only pages: the owner's message, reaction, and mention start nothing", async () => {
    const t3 = await t3Server();
    const gateway = gatewayWithMention();
    const slack = slackStub([{ user: "U0OTHER", ts: "400.1", text: `<@${ownerId}> checkout is down` }, { user: ownerId, ts: "400.2", text: "why? :t3code:" }]);
    const home = await homeWithTokens();
    withKey(home, gateway);
    const stop = new AbortController();
    let minute = () => {};
    const deps = commandDeps(home, { pager, sharedSource: "on", slackBase: slack.base, stop: stop.signal, run: processes().run, fetch: toGateway(gateway), threads: t3Threads(models, { home: t3.home }), now: () => checkedAt, every: (work) => ((minute = work), () => {}) });
    const running = listen(deps);
    await slack.connected();

    slack.send({ type: "message", user: ownerId, channel: "C1", channel_type: "channel", ts: "400.2", text: "why? :t3code:" });
    slack.send({ type: "reaction_added", user: ownerId, reaction: "t3code", item: { type: "message", channel: "C1", ts: "400.1" } });
    slack.send({ type: "app_mention", user: ownerId, channel: "C1", ts: "400.2", text: "<@B0APP> look" });
    slack.send({ type: "message", user: "U0OTHER", channel: "C1", channel_type: "channel", ts: "400.1", text: `<@${ownerId}> checkout is down` });
    await slack.until(() => slack.acked.length === 4);
    const checked = gateway.closed();
    minute();
    await checked;
    stop.abort();
    await running;

    expect([t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread"), slack.method("chat.postEphemeral"), slack.method("reactions.add")]).toEqual([[], [], []]);
    expect(deps.printed).toContainEqual(expect.stringMatching(/ slack\.sharedSource is on: the shared Slack app starts your threads, and this app no longer hears them, but still checks each mark and answers in Slack$/));
    expect(readFileSync(pagerLog(home), "utf8").trim().split("\n").map((line) => JSON.parse(line))).toMatchObject([{ kind: "mention", channel: "C1", ts: "1795513920.001100" }, { kind: "late" }]);
  });

  test("with the shared source on, the own app still retries a launch it queued before the switch, once", async () => {
    const t3 = await t3Server();
    const slack = slackStub([{ user: ownerId, ts: "400.2", text: "why? :t3code:" }]);
    const home = await homeWithTokens();
    const listenIn = async (mode: string, free: number, sockets: number, act: (minute: () => void) => void, until: () => boolean) => {
      const stop = new AbortController();
      let minute = () => {};
      const running = listen(commandDeps(home, { sharedSource: mode, freeBytes: gigabytes(free), slackBase: slack.base, stop: stop.signal, run: processes().run, threads: t3Threads(models, { home: t3.home }), now: () => 1_000, every: (work) => ((minute = work), () => {}) }));
      await slack.connected(sockets);
      act(minute);
      await slack.until(until);
      stop.abort();
      await running;
    };

    await listenIn("off", 0, 1, () => slack.send({ type: "message", user: ownerId, channel: "C1", channel_type: "channel", ts: "400.2", text: "why? :t3code:" }), () => slack.method("chat.postEphemeral").length === 1);
    await listenIn("on", 100, 2, (minute) => minute(), () => slack.method("reactions.add").length === 1);

    expect(t3.threads.map((thread) => thread.title)).toEqual(["Slack: why?"]);
    expect(slack.method("chat.postEphemeral").map((call) => call.args.text)).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day.", expect.stringMatching(/^Started </)]);
  });

  test("refuses a hand-edited slack.sharedSource that is not off, shadow, or on, without printing the value", async () => {
    const home = await homeWithTokens();
    const deps = commandDeps(home, { sharedSource: "xoxp-pasted-by-mistake", run: processes().run });
    const refused = listen(deps);
    await expect(refused).rejects.toThrow("slack.sharedSource is not off, shadow, on. Set it with hedge set slack.sharedSource=off.");
    await expect(refused).rejects.not.toThrow("xoxp-pasted-by-mistake");
    expect(deps.printed.join("\n")).not.toContain("xoxp-pasted-by-mistake");
  });

  async function minuteWithGateway({ key = true, stalled = false, at = checkedAt, home: reused, settings = pager }: { key?: boolean; stalled?: boolean; at?: number; home?: string; settings?: typeof pager } = {}) {
    const gateway = gatewayWithMention();
    const release = stalled ? gateway.hold() : () => {};
    const slack = slackStub([]);
    const home = reused ?? (await homeWithTokens());
    if (key) withKey(home, gateway);
    const stop = new AbortController();
    let minute = () => {};
    const { promise: searchFailed, resolve } = Promise.withResolvers<void>();
    const printed: string[] = [];
    const print = (line: string) => void (printed.push(line), line.includes("mention pager: the pager could not check which Slack account") && resolve());
    const deps = { ...commandDeps(home, { pager: settings, slackBase: slack.base, stop: stop.signal, run: processes().run, fetch: toGateway(gateway), now: () => at, every: (work) => ((minute = work), () => {}), print }), printed };
    const running = listen(deps);
    await slack.connected();
    const checked = stalled ? gateway.reached() : key ? gateway.closed() : searchFailed;
    minute();
    await checked;
    stop.abort();
    await running;
    release();
    return { gateway, slack, home, printed: deps.printed };
  }

  test("with the hub's MCP gateway key, each minute's check finds mentions with the search, and reads nothing through the own app", async () => {
    const { gateway, slack, home, printed } = await minuteWithGateway();
    expect(gateway.searches().filter((args) => args.channel_types).map((args) => [args.channel_types, args.filters])).toEqual([["public_channel", `mentions:<@${ownerId}>`], ["private_channel,im,mpim", `mentions:<@${ownerId}>`]]);
    expect(pagerKinds(home)).toEqual(["mention", "late"]);
    expect(slack.calls.map((call) => call.method).filter((method) => method !== "apps.connections.open")).toEqual([]);
    expect([printed.some((line) => line.endsWith("mention pager on")), gateway.openSessions()]).toEqual([true, 0]);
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
    const off = await mentionOverSocket({});
    const wrong = await mentionOverSocket({ pager: { ...pager, timeZone: "Mars/Olympus" } });
    expect([existsSync(pagerLog(off.home)), existsSync(pagerLog(wrong.home)), off.printed.some((line) => line.includes("mention pager"))]).toEqual([false, false, false]);
    expect(wrong.printed.some((line) => line.endsWith("mention pager off: slack.pagerTimeZone is not a time zone such as Europe/Berlin. Set it with hedge set slack.pagerTimeZone=<zone>.") && !line.includes("Mars"))).toBe(true);
  });

  test.each([
    ["slack.pagerFrom and slack.pagerUntil", { from: 22, until: 6 }],
    ["slack.pagerFrom and slack.pagerUntil", { from: 5, until: 25 }],
    ["slack.pagerFrom and slack.pagerUntil", { from: 5.5, until: 21 }],
    ["slack.pagerIgnoredUsers", { ignoredUsers: ["U0SAM", "sam"] }],
    ["slack.pagerGithubLogin", { githubLogin: "nora example" }],
    ["slack.pagerGithubRepo", { githubRepo: "octo-repo" }],
  ])("runs the trigger without the pager and names %s when it is wrong", async (named, wrong) => {
    const { home, printed } = await mentionOverSocket({ pager: { ...pager, ...wrong } });
    expect([existsSync(pagerLog(home)), printed.filter((line) => line.includes("mention pager")).map((line) => line.slice(line.indexOf("mention pager")).startsWith(`mention pager off: ${named} `))]).toEqual([false, [true]]);
  });

  test("keeps the pager on with paging hours from 0 to 24 and GitHub facts set", async () => {
    const { home } = await minuteWithGateway({ settings: { ...pager, from: 0, until: 24, ignoredUsers: ["U0KIM", "W0BOT"], githubLogin: "nora-example", githubRepo: "octo-org/octo.repo" } });
    expect(pagerKinds(home)).toEqual(["mention", "late"]);
  });
});

describe("the switch from the own app to the shared source", () => {
  const botId = "U0HEDGEBOT";
  const captureScript = "/opt/context/slack-capture.ts";
  const note = { path: "notes/checkout.md", title: "Checkout", url: "https://notes.example.com/checkout.md", updated: false, text: "# Checkout" };
  const reaction = (name: string, ts: string) => ({ type: "reaction_added", user: ownerId, reaction: name, item: { type: "message", channel: "C1", ts }, event_ts: "900.1" });
  const asked = (ts: string) => ({ type: "message", user: ownerId, channel: "C1", channel_type: "channel", ts, text: "why? :t3code:" });
  const savedOnMain = (home: string) => {
    mkdirSync(dirname(statePath(home)), { recursive: true });
    writeFileSync(statePath(home), readFileSync(join(import.meta.dir, "fixtures", "own-app-capture-state-on-main.json")));
  };

  async function cutover(thread: Message[], { losesFirstAnswer = false, onLaunch = () => {} } = {}) {
    let next = 0;
    let launches = 0;
    const t3 = await startT3Stub({
      shell: { projects: [], threads: [] },
      environmentId: "env-here",
      rpc: (tag) => (tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" ? (onLaunch(), { threadId: `thread-${++next}` }) : undefined),
      loseAnswer: (tag) => losesFirstAnswer && tag === "orchestration.launchThread" && launches++ === 0,
    });
    stops.push(() => t3.stop());
    const slack = slackStub(thread);
    const home = await homeWithTokens();
    const ran = processes((argv, input) => (argv.at(-1) !== captureScript ? undefined : { code: 0, stdout: `${JSON.stringify("note" in JSON.parse(input ?? "{}") ? { sent: [], failed: [] } : note)}\n` }));
    const env = { HEDGE_SETTINGS: settings(), HEDGE_HANDLERS: JSON.stringify({ "slack-capture": captureScript }) };
    let now = 1_000_000;
    let sockets = 0;
    const listenIn = async (mode: string, free: number, act: (minute: () => void) => unknown, until: () => boolean) => {
      const stop = new AbortController();
      let minute = () => {};
      const deps = commandDeps(home, { env, sharedSource: mode, freeBytes: gigabytes(free), slackBase: slack.base, stop: stop.signal, run: ran.run, threads: t3Threads(models, { home: t3.home }), now: () => now, every: (work) => ((minute = work), () => {}) });
      const running = listen(deps);
      await slack.connected(++sockets);
      await act(minute);
      await slack.until(until);
      stop.abort();
      await running;
      return deps.printed;
    };
    const captured: string[] = [];
    const source = sharedSource({
      owner: { ...owner, captureEmoji: "brain" }, paired: { team: "T0TEAM", user: owner.slackUserId, botId }, statePath: statePath(home), now: () => now, log: () => {},
      slack: slackApi(userToken, slack.base, async () => {}),
      launch: launchHere(t3Threads(models, { home: t3.home }), () => ({ critical: false, message: "" })),
      capture: async (input) => (captured.push(input.source), note),
    });
    const admit = async (event: Record<string, unknown>) => {
      const admitted = await source.admit(event, granted);
      if (admitted.outcome === "accepted") await admitted.work;
      return admitted.outcome;
    };
    const ownCaptures = () => ran.calls.filter((call) => call.argv.at(-1) === captureScript && "source" in JSON.parse(call.input ?? "{}")).length;
    const pairedWith = async (auth: string) => {
      const other = startSlackStub(thread, auth);
      stops.push(other.stop);
      const logged: string[] = [];
      const repaired = sharedSource({
        owner: { ...owner, captureEmoji: "brain" }, paired: { team: "T0TEAM", user: auth, botId }, statePath: statePath(home), now: () => now, log: (line) => logged.push(line),
        slack: slackApi(userToken, other.base, async () => {}),
        launch: launchHere(t3Threads(models, { home: t3.home }), () => ({ critical: false, message: "" })),
        capture: async (input) => (captured.push(input.source), note),
      });
      return { slack: other, source: repaired, logged };
    };
    return { t3, slack, home, listenIn, admit, captured, ownCaptures, pairedWith, later: (ms: number) => void (now += ms) };
  }

  test("a mark the own app queued over Socket Mode before the switch starts one thread, whichever source sees it", async () => {
    const { t3, slack, listenIn, admit } = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }]);
    await listenIn("off", 0, () => slack.send(asked("400.2")), () => slack.method("chat.postEphemeral").length === 1);

    const whileQueued = await admit(reaction("t3code", "400.2"));
    await listenIn("on", 100, (minute) => minute(), () => slack.method("reactions.add").length === 1);
    await slackApi(userToken, slack.base, async () => {})("reactions.remove", { channel: "C1", timestamp: "400.2", name: "eyes" });
    const afterStart = await admit(reaction("t3code", "400.2"));

    expect([whileQueued, afterStart]).toEqual(["duplicate", "duplicate"]);
    expect(t3.threads.map((thread) => thread.title)).toEqual(["Slack: why?"]);
  });

  test("after the shared source started a mark, the own app's Socket Mode copy of it starts nothing once the hub is back in off", async () => {
    const { t3, slack, listenIn, admit } = await cutover([{ user: ownerId, ts: "400.2", text: "the deploy is stuck", reactions: [{ name: "t3code", users: [ownerId] }] }]);
    const shared = await admit(reaction("t3code", "400.2"));
    let ownCopy = "";
    const printed = await listenIn("off", 100, () => (ownCopy = slack.send(reaction("t3code", "400.2"))), () => slack.acked.includes(ownCopy));

    expect(shared).toBe("accepted");
    expect(t3.threads.map((thread) => thread.title)).toEqual(["Slack: the deploy is stuck"]);
    expect(printed.filter((line) => line.includes(": started "))).toEqual([]);
  });

  test("still captures a message whose task the own app queued or started over Socket Mode before the switch", async () => {
    const marked = [{ name: "t3code", users: [ownerId] }, { name: "brain", users: [ownerId] }];
    const { t3, slack, listenIn, admit, captured } = await cutover([{ user: "U0OTHER", ts: "500.1", text: "checkout fails", reactions: marked }, { user: "U0OTHER", ts: "500.2", text: "the card form too", reactions: marked }]);
    await listenIn("off", 0, () => slack.send(reaction("t3code", "500.1")), () => slack.method("chat.postEphemeral").length === 1);
    await listenIn("off", 100, () => slack.send(reaction("t3code", "500.2")), () => slack.method("chat.postEphemeral").length === 2);

    const outcomes = [await admit(reaction("brain", "500.1")), await admit(reaction("brain", "500.2"))];

    expect(outcomes).toEqual(["accepted", "accepted"]);
    expect([captured.length, t3.threads.length]).toEqual([2, 1]);
  });

  test("captures no thread again that the own app saved over Socket Mode, even when Slack kept its reaction", async () => {
    const { slack, listenIn, admit, captured, ownCaptures } = await cutover([{ user: "U0OTHER", ts: "600.1", text: "postmortem notes", reactions: [{ name: "brain", users: [ownerId] }] }]);
    slack.failing.set("reactions.remove", "message_not_found");
    await listenIn("off", 100, () => slack.send(reaction("brain", "600.1")), () => slack.method("chat.postEphemeral").length === 1);

    expect(await admit(reaction("brain", "600.1"))).toBe("duplicate");
    expect([ownCaptures(), captured.length]).toEqual([1, 0]);
  });

  test("starts a fresh mark on a launch the own app gave up on after its day, and the own app starts no second one", async () => {
    const { t3, slack, listenIn, admit, later } = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }]);
    await listenIn("off", 0, () => slack.send(asked("400.2")), () => slack.method("chat.postEphemeral").length === 1);
    later(86_400_000 + 60_000);

    const fresh = await admit(reaction("t3code", "400.2"));
    await listenIn("on", 100, (minute) => minute(), () => true);

    expect(fresh).toBe("accepted");
    expect(t3.threads.map((thread) => thread.title)).toEqual(["Slack: why?"]);
  });

  test("starts no second thread for a mark the own app is still retrying when its day ends", async () => {
    const { t3, slack, listenIn, admit, later } = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }]);
    await listenIn("off", 0, () => slack.send(asked("400.2")), () => slack.method("chat.postEphemeral").length === 1);
    later(86_400_000 - 1);
    let whileRetrying = "";

    await listenIn("off", 100, async (minute) => {
      const read = slack.method("conversations.replies").length;
      const release = slack.stall("conversations.replies");
      minute();
      await slack.until(() => slack.method("conversations.replies").length > read);
      later(2);
      whileRetrying = await admit(reaction("t3code", "400.2"));
      release();
    }, () => slack.method("reactions.add").length === 1);

    expect(whileRetrying).toBe("duplicate");
    expect(t3.threads).toHaveLength(1);
  });

  test("starts no second thread for a mark whose own-app launch T3 may have started before the own app gave up on it", async () => {
    const { t3, slack, listenIn, admit, later } = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }], { losesFirstAnswer: true });
    await listenIn("off", 100, () => slack.send(asked("400.2")), () => slack.method("chat.postEphemeral").length === 1);
    later(86_400_000 + 60_000);
    await listenIn("on", 100, (minute) => minute(), () => true);

    expect(await admit(reaction("t3code", "400.2"))).toBe("duplicate");
    expect(t3.threads).toHaveLength(1);
  });

  test("with the shared source on, the own app syncs no thread it saved over Socket Mode, and with it off it does", async () => {
    const syncs = async (mode: string) => {
      const thread: Message[] = [{ user: "U0OTHER", ts: "600.1", text: "postmortem notes", reactions: [{ name: "brain", users: [ownerId] }] }];
      const { slack, listenIn, ownCaptures, later } = await cutover(thread);
      await listenIn("off", 100, () => slack.send(reaction("brain", "600.1")), () => slack.method("chat.postEphemeral").length === 1);
      thread.push({ user: "U0OTHER", ts: "700.1", text: "the fix is out" });
      later(700_100 + 31 * 60_000);
      await listenIn(mode, 100, (minute) => {
        for (let tick = 0; tick < followMinutes; tick++) minute();
      }, () => true);
      return ownCaptures();
    };

    expect([await syncs("on"), await syncs("off")]).toEqual([1, 2]);
  });

  test("the shared source syncs no thread the own app saved once it pairs with another person", async () => {
    const thread: Message[] = [{ user: "U0OTHER", ts: "600.1", text: "postmortem notes", reactions: [{ name: "brain", users: [ownerId] }] }];
    const { slack, listenIn, captured, pairedWith, later } = await cutover(thread);
    await listenIn("off", 100, () => slack.send(reaction("brain", "600.1")), () => slack.method("chat.postEphemeral").length === 1);
    thread.push({ user: "U0OTHER", ts: "700.1", text: "the fix is out" });
    later(700_100 + 31 * 60_000);
    const other = await pairedWith("U0SOMEONE");

    await other.source.sync();

    expect([other.slack.method("conversations.replies"), captured]).toEqual([[], []]);
    expect(other.logged).toEqual([expect.stringMatching(/^C1:600\.1: stopped following the saved thread: the hub paired with another Slack person since$/)]);
  });

  test("names, when the shared source starts, each saved thread the own app saved last, which it leaves to the own app", async () => {
    const thread: Message[] = [{ user: "U0OTHER", ts: "600.1", text: "postmortem notes", reactions: [{ name: "brain", users: [ownerId] }] }];
    const { home, listenIn } = await cutover(thread);
    mkdirSync(dirname(statePath(home)), { recursive: true });
    writeFileSync(statePath(home), JSON.stringify({ handled: {}, pending: {}, followed: { "C1:600.1": { channel: "C1", threadTs: "600.1", latestTs: "600.1", failures: 0, markedBy: ownerId, marks: ["C1:600.1:capture"] } } }));

    const printed = await listenIn("on", 100, () => {}, () => true);

    expect(printed).toContainEqual(expect.stringMatching(/ 1 saved thread was saved last by your own Slack app, so it stops updating while slack\.sharedSource is on, and updates again with slack\.sharedSource off: C1:600\.1$/));
  });

  test("a thread saved before follows named their owner stops updating with the shared source on, until the owner marks it again", async () => {
    const thread: Message[] = [{ user: "U0OTHER", ts: "600.1", text: "postmortem notes", reactions: [{ name: "brain", users: [ownerId] }] }];
    const { home, listenIn, admit, captured, ownCaptures, pairedWith, later } = await cutover(thread);
    savedOnMain(home);
    thread.push({ user: "U0OTHER", ts: "700.1", text: "the fix is out" });
    later(700_100 + 31 * 60_000);
    const shared = await pairedWith(ownerId);

    await shared.source.sync();
    const sharedReads = shared.slack.method("conversations.replies").length;
    const printed = await listenIn("on", 100, (minute) => {
      for (let tick = 0; tick < followMinutes; tick++) minute();
    }, () => true);
    const marked = await admit(reaction("brain", "600.1"));
    thread.push({ user: "U0OTHER", ts: "3000.1", text: "and it holds" });
    later(3_000_100 - 700_100);
    await shared.source.sync();

    expect(printed).toContainEqual(expect.stringMatching(/ 1 saved thread was saved before saved threads named their owner, so it stops updating: react with :brain: on it again to resume it: C1:600\.1$/));
    expect([sharedReads, ownCaptures(), marked]).toEqual([0, 0, "accepted"]);
    expect(captured).toHaveLength(2);
  });

  test("starts no second thread for a mark whose own-app launch reached T3 just before the hub stopped", async () => {
    let home = "";
    let stopped = "";
    const rig = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }], { onLaunch: () => void (stopped ||= readFileSync(statePath(home), "utf8")) });
    home = rig.home;
    await rig.listenIn("off", 100, () => rig.slack.send(asked("400.2")), () => rig.slack.method("chat.postEphemeral").length === 1);
    writeFileSync(statePath(home), stopped);
    rig.later(86_400_000 + 60_000);
    await slackApi(userToken, rig.slack.base, async () => {})("reactions.remove", { channel: "C1", timestamp: "400.2", name: "eyes" });

    expect(await rig.admit(reaction("t3code", "400.2"))).toBe("duplicate");
    expect(rig.t3.threads).toHaveLength(1);
  });

  test("starts a fresh mark on a message the own app started more than 31 days ago, once the owner removed the :eyes: from that start", async () => {
    const { t3, slack, listenIn, admit, later } = await cutover([{ user: ownerId, ts: "400.2", text: "why? :t3code:", reactions: [{ name: "t3code", users: [ownerId] }] }]);
    await listenIn("off", 100, () => slack.send(asked("400.2")), () => slack.method("chat.postEphemeral").length === 1);
    later(32 * 86_400_000);
    const whileEyes = await admit(reaction("t3code", "400.2"));
    await slackApi(userToken, slack.base, async () => {})("reactions.remove", { channel: "C1", timestamp: "400.2", name: "eyes" });

    expect([whileEyes, await admit(reaction("t3code", "400.2"))]).toEqual(["rejected", "accepted"]);
    expect(t3.threads).toHaveLength(2);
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
    const deps: TriggerDeps = {
      owner, now: () => now, log: (line) => void logs.push(line),
      statePath: join(temp.make("state-"), "slack-trigger.json"),
      timer: (fire, ms) => {
        const timer = { fire, at: now + ms };
        timers.add(timer);
        return { cancel: () => void timers.delete(timer) };
      },
      slack: async (method, args) => {
        if (method === "reactions.add") events.push(`:${args.name}: on ${args.timestamp}`);
        if (method === "chat.postEphemeral") {
          if (rejectReplies > 0 && rejectReplies--) throw new Error("slack: internal_error");
          events.push(`reply ${args.text}`);
          const thread = args.text!.match(/\/(T\d+)\|/)?.[1];
          if (thread) (replied[thread] ??= Promise.withResolvers<void>()).resolve();
        }
        if (method === "conversations.replies") return { messages: [{ user: ownerId, ts: args.ts!, thread_ts: args.ts!, text: `why ${args.ts}? :t3code:` }] };
        if (method === "chat.getPermalink") return { permalink: "https://example.slack.com/p1" };
        return {};
      },
      launch: launchHere(real ? real({ now: () => now, sleep: later }) : threads, () => ({ critical: false, message: "" })),
    };
    return { deps, events, logs, titleAsked, replyFor, started: () => started, fail: (on: boolean) => void (failing = on), later, rejectReplies: (count: number) => void (rejectReplies = count), elapsed: () => now - 1_700_000_000_000 };
  }

  test("the :eyes: mark comes at once, the same mark starts nothing more, and the reply links the thread by the title T3 wrote", async () => {
    const title = Promise.withResolvers<string>();
    const { deps, events, titleAsked, started } = waitRig(() => title.promise);
    const handling = handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await titleAsked("T1");
    expect(events).toEqual([":eyes: on 1.1"]);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    expect(started()).toBe(1);
    title.resolve("Find why checkout fails");
    await handling;
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Find why checkout fails> on this machine."]);
  });

  test("when T3 cannot say the title, the reply goes with the first title, and the log says why", async () => {
    const { deps, events, logs } = waitRig(async () => Promise.reject(new Error("T3 did not answer")));
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Slack: why 1.1?> on this machine."]);
    expect(logs).toContain("C1:1.1: could not read the title of T1, so the reply names the first one: T3 did not answer");
  });

  test("when T3 gives no title within the wait, the reply goes with the first title, and the log says why", async () => {
    const { deps, events, logs, titleAsked, later } = waitRig(() => new Promise<string>(() => {}));
    const handling = handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await titleAsked("T1");
    await later(59_999);
    expect(events).toEqual([":eyes: on 1.1"]);
    await later(1);
    await handling;
    expect(events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Slack: why 1.1?> on this machine."]);
    expect(logs).toContain("C1:1.1: T3 gave no title of T1 within 60 s, so the reply names the first one");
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
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, rig.deps);
    expect(rig.events).toEqual([":eyes: on 1.1", "reply Started <https://app.t3.codes/threads/E1/T1|Capital of France> on this machine."]);
  });

  test("a reply Slack refuses is logged once and never sent again, and the retries after it start nothing", async () => {
    const { deps, events, logs, started, rejectReplies } = waitRig(async () => "Find why checkout fails");
    rejectReplies(1);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await retryPending(deps);
    const restarted = await import(`./lib/trigger.ts?restart=${Date.now()}`) as typeof import("./lib/trigger.ts");
    await restarted.retryPending(deps);
    expect(events).toEqual([":eyes: on 1.1"]);
    expect(logs.filter((line) => line.includes("ephemeral reply failed"))).toEqual(["C1:1.1: ephemeral reply failed: Error: slack: internal_error"]);
    expect(started()).toBe(1);
  });

  test("while one reply waits for its title, another mark starts its thread and replies", async () => {
    const first = Promise.withResolvers<string>();
    const { deps, events, titleAsked } = waitRig(async (id) => (id === "T1" ? first.promise : "Second"));
    const waiting = handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await titleAsked("T1");
    await handleTrigger({ kind: "message", channel: "C1", ts: "2.1" }, deps);
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/E1/T2|Second> on this machine.");
    first.resolve("First");
    await waiting;
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/E1/T1|First> on this machine.");
  });

  test("a retry that starts a thread does not hold the next retry while its reply waits for the title", async () => {
    const first = Promise.withResolvers<string>();
    const { deps, events, replyFor, fail } = waitRig(async (id) => (id === "T1" ? first.promise : "Second"));
    fail(true);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    await handleTrigger({ kind: "message", channel: "C1", ts: "2.1" }, deps);
    fail(false);
    const retrying = retryPending(deps);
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
    const hedge = processes((argv) => (argv[0] !== "ssh" ? undefined : argv.at(-1)!.endsWith("slack-trigger title") ? { code: 2, stdout: "Usage: hedge slack-trigger manifest | setup | pair | check | launch\n" } : { code: 0, stdout: `${JSON.stringify({ threadId: "t-1", url: "https://app.t3.codes/threads/env-1/t-1" })}\n` }));
    const { deps, events, logs } = waitRig(async () => "unused");
    deps.launch = launchOnNodes(["devbox-1"], hedge.run, () => 0);
    await handleTrigger({ kind: "message", channel: "C1", ts: "1.1" }, deps);
    const title = hedge.calls.find((call) => call.argv.at(-1)!.endsWith("slack-trigger title"))!;
    expect(title.argv.at(-2)).toBe("devbox-1");
    expect(JSON.parse(title.input!)).toEqual({ threadId: "t-1" });
    expect(events.at(-1)).toBe("reply Started <https://app.t3.codes/threads/env-1/t-1|Slack: why 1.1?> on devbox-1.");
    expect(logs.at(-1)).toContain("hedge slack-trigger title on devbox-1: Usage: hedge slack-trigger");
  });
});

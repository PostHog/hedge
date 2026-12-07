import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { jobsAdapter } from "../../src/adapters/jobs/adapter.ts";
import { main, type CliOptions } from "../../src/cli.ts";
import { startT3Stub } from "../../src/integrations/t3/testing.ts";
import { filesAdapter } from "../../src/reconciler/apply.ts";
import { spawnGit, tempDirs } from "../../src/testing/git.ts";
import { fakeSystemd } from "../../src/testing/systemd.ts";
import { reactionAdded } from "../../slack-router/fake-slack.ts";
import { startTestRouter } from "../../slack-router/test-hub.ts";
import { pairHome } from "./router-testing.ts";
import { startSlackStub } from "./testing.ts";

const temp = tempDirs();
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  temp.cleanup();
});

const repoRoot = join(import.meta.dir, "../..");
const person = { team: "T0000000001", user: "U0000000001" };
const sharedBot = "U0000000BOT";
const startedAt = Date.parse("2026-11-10T12:00:00Z");

function slackAt(base: string) {
  const real = globalThis.fetch;
  globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://slack.com/api/") ? `${base}/${url.slice("https://slack.com/api/".length)}` : input, init);
  }, real);
  stops.push(() => (globalThis.fetch = real));
}

function typed(...lines: string[]) {
  const real = { stdin: Object.getOwnPropertyDescriptor(process, "stdin")!, stdout: Object.getOwnPropertyDescriptor(process, "stdout")! };
  const keyboard = new PassThrough();
  keyboard.end(lines.map((line) => `${line}\n`).join(""));
  Object.defineProperty(process, "stdin", { value: keyboard, configurable: true });
  Object.defineProperty(process, "stdout", { value: new PassThrough().resume(), configurable: true });
  return () => (Object.defineProperty(process, "stdin", real.stdin), Object.defineProperty(process, "stdout", real.stdout));
}

async function hub(settings: Record<string, unknown> = {}, author = person.user) {
  const router = await startTestRouter({ start: startedAt });
  stops.push(router.stop);
  const reactions = [{ name: "t3code", users: [person.user] }, { name: "eye", users: [person.user] }];
  const slack = startSlackStub([{ user: author, ts: "100.1", text: "the build is red :t3code:", reactions }], person.user, undefined, person.team);
  stops.push(slack.stop);
  slackAt(slack.base);
  let launched = 0;
  let answerLost = false;
  const t3 = await startT3Stub({
    shell: { projects: [], threads: [] },
    environmentId: "env-hub",
    rpc: (tag) => (tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" ? { threadId: `thread-${++launched}` } : undefined),
    loseAnswer: (tag) => tag === "orchestration.launchThread" && !answerLost && (answerLost = true),
  });
  stops.push(() => t3.stop());
  const home = temp.make("home-");
  mkdirSync(join(home, ".t3/userdata"), { recursive: true });
  cpSync(join(t3.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Nora Example\n");
  const gitConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  stops.push(() => (gitConfig === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = gitConfig)));
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": person.user, "slack.router": router.router.url.href, "slack.sharedBotId": sharedBot, "base.startFloorGigabytes": 0, ...settings }, workflows: { "slack-thread": true } }));
  const minutes: Array<() => void> = [];
  const engineHedge = join(repoRoot, "hedge");
  const printed: string[] = [];
  const waiters = new Set<() => void>();
  let lines: string[] = [];
  const systemd = fakeSystemd();
  const options: CliOptions = {
    home,
    engineRoot: repoRoot,
    platform: "linux",
    env: {},
    print: (line) => (lines.push(line), printed.push(line), waiters.forEach((wake) => wake())),
    run: async (command) => (command[0] === "/bin/sh" && command[1] === engineHedge ? main(command.slice(2), { ...options, print: () => {} }) : 0),
    adapters: () => [filesAdapter, jobsAdapter({ run: systemd.run, engineRoot: repoRoot })],
    clock: { now: () => startedAt, sleep: (ms) => (ms === 60_000 ? new Promise<void>((resolve) => minutes.push(resolve)) : ms === 30_000 ? new Promise<void>(() => {}) : Promise.resolve()) },
  };
  const hedge = async (...args: string[]) => {
    lines = [];
    return { code: await main(args, options), lines };
  };
  const logged = (text: string) =>
    new Promise<void>((resolve) => {
      const wake = () => void (printed.some((line) => line.includes(text)) && (waiters.delete(wake), resolve()));
      waiters.add(wake);
      wake();
    });
  const pair = () => pairHome(home, router, slack.base, person);
  const mark = (emoji = "t3code") => router.slack.send(reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: emoji, item: { type: "message", channel: "C1", ts: "100.1" }, event_ts: `${startedAt / 1000 - 60}.000001` } }));
  const replied = async () => {
    const told = router.slackApi.holdBot("chat.postEphemeral");
    return async () => (await told.callArrived, told.release());
  };
  const replies = () => router.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.text);
  const minute = () => minutes.splice(0).forEach((resolve) => resolve());
  const trigger = () => systemd.service(home, "slack-trigger");
  return { home, profile, t3, hedge, pair, mark, replied, replies, minute, logged, trigger, started: () => systemd.started("slack-trigger") };
}

test("apply runs the trigger at once, and the pairing check fails until the hub is paired; once paired, an owner's mark starts one thread, and after a lost answer the trigger posts its link once", async () => {
  const { profile, t3, hedge, pair, mark, replied, replies, minute, logged, trigger } = await hub();
  await hedge("apply", "--profile", profile);
  expect(trigger()).toBe("running");
  expect((await hedge("run", "slack/slack-pair")).code).toBe(1);

  await pair();
  expect((await hedge("run", "slack/slack-pair")).code).toBe(0);

  const serving = hedge("run", "slack/slack-trigger");
  await logged("connected to the shared Slack app");
  const first = await replied();
  await mark();
  await first();
  expect(replies()).toEqual(["Could not start a T3 thread. Hedge retries every minute for a day."]);
  expect(t3.threads.map((thread) => thread.title)).toEqual(["Slack: the build is red"]);

  const second = await replied();
  let retried = false;
  const answered = second().then(() => void (retried = true));
  while (!retried) {
    minute();
    await Bun.sleep(0);
  }
  await answered;
  expect(replies()[1]).toBe("Started <https://app.t3.codes/threads/env-hub/thread-1|Slack: the build is red> on this machine.");
  expect(t3.threads.map((thread) => thread.id)).toEqual(["thread-1"]);

  process.emit("SIGTERM");
  expect((await serving).code).toBe(0);
});

test("the trigger runs unpaired, says how to pair, connects once paired without a restart, and stays up until it stops", async () => {
  const { profile, hedge, pair, logged, minute } = await hub();
  await hedge("apply", "--profile", profile);
  const serving = hedge("run", "slack/slack-trigger");
  await logged("the shared Slack app passes no marks to this hub, because this hub is not paired with it: run hedge slack-trigger pair on this hub");
  minute();
  let ended = false;
  void serving.then(() => (ended = true));
  await Promise.resolve();
  expect(ended).toBe(false);

  await pair();
  minute();
  await logged("the pairing with the shared Slack app changed: connecting with the new pairing");
  await logged("connected to the shared Slack app");
  expect(ended).toBe(false);
  process.emit("SIGTERM");
  expect((await serving).code).toBe(0);
});

async function pushedFrom(profile: string) {
  const remote = temp.make("remote-");
  await spawnGit(remote, "init", "-q", "--bare", "-b", "main");
  await spawnGit(profile, "init", "-q", "-b", "main");
  await spawnGit(profile, "config", "user.name", "Test");
  await spawnGit(profile, "config", "user.email", "test@example.com");
  await spawnGit(profile, "add", "hedge.json");
  await spawnGit(profile, "commit", "-q", "-m", "Start");
  await spawnGit(profile, "remote", "add", "origin", remote);
  await spawnGit(profile, "push", "-q", "-u", "origin", "main");
}

test("hedge set slack.emoji restarts the trigger, and the trigger then starts a thread from that emoji and not from :t3code:", async () => {
  const { profile, t3, hedge, pair, mark, replied, logged, started } = await hub({}, "U0000000002");
  await pushedFrom(profile);
  await hedge("apply", "--profile", profile);
  await pair();
  const before = started();

  expect((await hedge("set", "slack.emoji=:eye:")).code).toBe(0);
  expect(started()).toBe(before + 1);

  const serving = hedge("run", "slack/slack-trigger");
  await logged("connected to the shared Slack app");
  const told = await replied();
  await mark("t3code");
  await mark("eye");
  await told();
  process.emit("SIGTERM");
  await serving;

  expect(t3.threads).toHaveLength(1);
  expect(t3.rpcCalls.find((call) => call.tag === "orchestration.launchThread")!.payload).toMatchObject({ initialMessage: { text: expect.stringContaining("Nora Example reacted with :eye: to a Slack message.") } });
});

test("hedge slack-trigger pair reads slack.router whether Start a thread from Slack is on or off", async () => {
  const { profile, hedge } = await hub();
  const refusing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no socket here", { status: 400 }) });
  stops.push(() => refusing.stop(true));
  const router = `http://127.0.0.1:${refusing.port}`;
  for (const on of [true, false]) {
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": person.user, "slack.router": router, "base.startFloorGigabytes": 0 }, workflows: { "slack-thread": on } }));
    await hedge("apply", "--profile", profile);
    const restore = typed();
    try {
      expect(await hedge("slack-trigger", "pair")).toEqual({ code: 1, lines: [
        `Hedge pairs this hub with the shared Slack app at ${router}, so the app passes your Slack marks to it.`,
        `Pairing failed: Hedge could not connect to the router at ${router}.`,
        "Next: Check slack.router in hedge settings, or wait a few minutes if the router is busy. Then run hedge slack-trigger pair again.",
      ] });
    } finally {
      restore();
    }
  }
});

test("hedge slack-trigger check refuses slack.emoji set to white_check_mark, which Hedge puts on a saved capture", async () => {
  const { profile, hedge } = await hub({ "slack.emoji": "white_check_mark" });
  await hedge("apply", "--profile", profile);
  expect((await hedge("slack-trigger", "check")).lines.some((line) => line.includes("slack.emoji is white_check_mark"))).toBe(true);
});

test("hedge slack-trigger check with an extra argument prints its usage, also while Start a thread from Slack is off", async () => {
  const { profile, hedge } = await hub();
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": person.user, "base.startFloorGigabytes": 0 }, workflows: { "slack-thread": false } }));
  await hedge("apply", "--profile", profile);

  expect((await hedge("slack-trigger", "check", "extra")).code).toBe(2);
});

test("hedge slack-trigger names the Slack pack when the pack is off", async () => {
  const { profile, hedge } = await hub();
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: [], plan: "claude", settings: {}, workflows: {} }));
  await hedge("apply", "--profile", profile);
  expect(await hedge("slack-trigger", "check")).toEqual({ code: 2, lines: ["hedge slack-trigger comes from the Slack pack, which is off. Turn it on with hedge packs."] });
});

test("the pairing check fails for a pairing with another router than slack.router names", async () => {
  const { profile, hedge, pair } = await hub();
  await hedge("apply", "--profile", profile);
  await pair();
  expect((await hedge("run", "slack/slack-pair")).code).toBe(0);
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["slack"], plan: "claude", settings: { "slack.userId": person.user, "slack.router": "https://router.example", "slack.sharedBotId": sharedBot, "base.startFloorGigabytes": 0 }, workflows: { "slack-thread": true } }));
  await hedge("apply", "--profile", profile);
  expect((await hedge("run", "slack/slack-pair")).code).toBe(1);
});

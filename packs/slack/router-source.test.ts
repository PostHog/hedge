import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { credentialClaims, fingerprintOf, issueCredential } from "../../slack-router/credential.ts";
import { reactionAdded } from "../../slack-router/fake-slack.ts";
import { startTestRouter, TestHub } from "../../slack-router/test-hub.ts";
import { toBase64Url } from "../../slack-router/wire.ts";
import { secretStore } from "../../src/runner/context.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { listen, type SlackCommandDeps } from "./lib/command.ts";
import { followRouter, type RouterFollow } from "./lib/router-source.ts";
import { pairHome, savedKeys } from "./router-testing.ts";
import { startSlackStub, type Message } from "./testing.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const person = { team: "T0000000001", user: "U0000000001" };
const sharedBot = "U0000000BOT";
const ownApp = { appToken: ["xapp", "own", "app"].join("-"), userToken: ["xoxp", "own", "user"].join("-") };

function rig(thread: Message[]) {
  const router = startTestRouter({ start: Date.now() });
  stops.push(router.stop);
  const slack = startSlackStub(thread, person.user, undefined, undefined, person.team);
  stops.push(slack.stop);
  return { router, slack };
}

function watchedLog() {
  const lines: string[] = [];
  const waiters: Array<{ check: () => boolean; resolve: () => void }> = [];
  const settle = () => waiters.splice(0).forEach((waiter) => (waiter.check() ? waiter.resolve() : waiters.push(waiter)));
  return {
    lines,
    print: (line: string) => {
      lines.push(line);
      settle();
    },
    until(check: (lines: string[]) => boolean) {
      return new Promise<void>((resolve) => {
        waiters.push({ check: () => check(lines), resolve });
        settle();
      });
    },
  };
}

function listenDeps(home: string, router: ReturnType<typeof rig>["router"], slackBase: string, log: ReturnType<typeof watchedLog>, extra: Partial<SlackCommandDeps> = {}) {
  const launched: unknown[] = [];
  const stop = new AbortController();
  const deps: SlackCommandDeps & { sharedSource: unknown } = {
    env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": person.user, "slack.sharedBotId": sharedBot, "base.startFloorGigabytes": 0 }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" },
    home, freeBytes: () => 100 * 1024 ** 3, slackUserId: () => person.user, slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, ".local/state/hedge/slack"),
    threads: { start: async (request) => (launched.push(request), { id: "never" }), send: async () => true },
    run: async (argv) => (argv.join(" ") === "git config --get user.name" ? { code: 0, stdout: "Nora Example\n", stderr: "" } : (launched.push(argv), { code: 1, stdout: "", stderr: "no program runs" })),
    print: log.print, readStdin: async () => "", every: () => () => {}, sleep: async () => {}, onHub: true, now: router.clock.now, slackBase, stop: stop.signal, sharedSource: "shadow", ...extra,
  };
  return { deps, launched, stop };
}

function fakeTime() {
  type Timer = { due: number; interval?: number; run: () => void };
  let time = 0;
  const timers: Timer[] = [];
  const waiters: Array<() => void> = [];
  return {
    now: () => time,
    every(run: () => void, ms: number) {
      const timer: Timer = { due: time + ms, interval: ms, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
    },
    sleep: (ms: number) => new Promise<void>((resolve) => (timers.push({ due: time + ms, run: resolve }), waiters.splice(0).forEach((wake) => wake()))),
    asleep: () => timers.some((timer) => timer.interval === undefined),
    async sleeping() {
      while (!timers.some((timer) => timer.interval === undefined)) await new Promise<void>((wake) => waiters.push(wake));
    },
    advance(ms: number) {
      const target = time + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        time = next.due;
        if (next.interval) next.due += next.interval;
        else timers.splice(timers.indexOf(next), 1);
        next.run();
      }
      time = target;
    },
  };
}

function longestBackoff() {
  const random = spyOn(Math, "random").mockReturnValue(1);
  stops.push(() => random.mockRestore());
}

const day = 24 * 60 * 60_000;
const reaction = (ts: string, emoji = "t3code") => reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: emoji, item: { type: "message", channel: "C1", ts }, event_ts: "1700000000.000200" } });
const connectedLine = (line: string) => line.includes("connected to the shared Slack app");
const connected = (lines: string[]) => lines.some(connectedLine);

describe("the hub's connection to the router, in shadow", () => {
  test("a reaction Slack confirms logs would start once, one Slack does not confirm logs no start, neither writes to Slack or launches, and both are acked", async () => {
    const { router, slack } = rig([
      { user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: "U0OTHER", ts: "100.2", text: "the deploy is slow" },
    ]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const { deps, launched, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until(connected);

    expect((await router.slack.send(reaction("100.1"))).status).toBe(200);
    expect((await router.slack.send(reaction("100.2"))).status).toBe(200);
    await log.until((lines) => lines.filter((line) => line.includes("would start")).length === 2);
    stop.abort();
    await running;

    const starts = log.lines.filter((line) => line.includes("would start"));
    expect(starts.map((line) => line.replace(/^\S+ /, ""))).toEqual(["C1:100.1:reaction: would start a thread to find the cause", "C1:100.2: would start nothing: Slack does not show the owner's :t3code: there"]);
    expect(launched).toEqual([]);
    expect(slack.notReads().filter((method) => method !== "apps.connections.open")).toEqual([]);
    const hub = await TestHub.connect(new URL(saved.router), await savedKeys(saved));
    expect(await hub.reconnect(saved.credential)).toEqual({ type: "ready" });
    const fresh = reaction("100.3");
    await router.slack.send(fresh);
    expect(await hub.next()).toMatchObject({ type: "event", id: fresh.event_id });
    await hub.close();
  });

  test("an event whose check fails for a moment is not acked, comes back once the backoff passes and the hub connects again, and is handled once", async () => {
    const { router, slack } = rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const time = fakeTime();
    longestBackoff();
    const { deps, stop } = listenDeps(home, router, slack.base, log, { sleep: time.sleep });
    const running = listen(deps);
    await log.until(connected);
    slack.failing.set("reactions.get", "internal_error");

    await router.slack.send(reaction("100.1"));
    await time.sleeping();
    expect(log.lines.filter(connectedLine)).toHaveLength(1);
    slack.failing.delete("reactions.get");
    time.advance(999);
    expect(time.asleep()).toBe(true);
    expect(log.lines.filter(connectedLine)).toHaveLength(1);
    time.advance(1);
    await log.until((lines) => lines.some((line) => line.includes("would start")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("would start"))).toHaveLength(1);
    expect(log.lines.filter((line) => line.includes("shared Slack app: reactions.get: internal_error; connecting again"))).toHaveLength(1);
    expect(log.lines.filter(connectedLine)).toHaveLength(2);
  });

  test("keeps the own app running when Slack does not answer for the shared app's token at the start, and handles the mark once Slack answers", async () => {
    const { router, slack } = rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    slack.failing.set("auth.test", "internal_error");
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log, { sleep: async () => void slack.failing.delete("auth.test") });
    const running = listen(deps);
    await log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));

    await router.slack.send(reaction("100.1"));
    await log.until((lines) => lines.some((line) => line.includes("would start")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("would start"))).toHaveLength(1);
  });

  test("a second pairing of the same person supersedes the hub, which stops taking marks and does not connect again, while its own app keeps running", async () => {
    const { router, slack } = rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    let ended = false;
    void running.then(() => (ended = true));
    await log.until(connected);

    const other = await pairHome(temp.make("home-"), router, slack.base, person);
    const hub = await TestHub.connect(new URL(other.router), await savedKeys(other));
    expect(await hub.reconnect(other.credential)).toEqual({ type: "ready" });
    await log.until((lines) => lines.some((line) => line.includes("another pairing")));
    const fresh = reaction("100.1");
    await router.slack.send(fresh);

    expect(await hub.next()).toMatchObject({ type: "event", id: fresh.event_id });
    expect(log.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual([
      `shared Slack app: connected to the shared Slack app at ${router.router.url.origin}`,
      "shared Slack app: another pairing of your Slack account took over, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.",
    ]);
    expect(ended).toBe(false);
    stop.abort();
    await running;
    await hub.close();
    expect(log.lines.some((line) => line.includes("would start"))).toBe(false);
  });

  test("a credential the router no longer accepts ends the connection with re-pair and no retry", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, credential: issueCredential("another-key-the-router-never-had-0000", credentialClaims({ ...person, fingerprint: "x", generation: 1 }, router.clock.now())) }));
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("no longer accepts")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual(["shared Slack app: the router no longer accepts this hub's pairing, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again."]);
  });

  test("saves the credential the router renews beside the pairing, leaves the pairing as it is, and connects with it after the first credential expired", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    const pairing = await secretStore(home, "slack").read("shared");
    router.clock.time += 61 * day;
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("renewed credential")));
    stop.abort();
    await running;
    router.clock.time += 30 * day;
    const again = watchedLog();
    const restarted = listenDeps(home, router, slack.base, again);
    const runningAgain = listen(restarted.deps);
    await again.until(connected);
    restarted.stop.abort();
    await runningAgain;

    expect(await secretStore(home, "slack").read("shared")).toBe(pairing);
    expect(JSON.parse((await secretStore(home, "slack").read("shared.renewal"))!).credential).not.toBe(saved.credential);
    expect(again.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual([`shared Slack app: connected to the shared Slack app at ${router.router.url.origin}`]);
  });

  test("a new pairing after a renewal connects with its own credential, not with the renewal of the pairing it replaced", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    router.clock.time += 61 * day;
    const log = watchedLog();
    const first = listenDeps(home, router, slack.base, log);
    const running = listen(first.deps);
    await log.until((lines) => lines.some((line) => line.includes("renewed credential")));
    first.stop.abort();
    await running;
    const second = await pairHome(home, router, slack.base, person);

    const again = watchedLog();
    const restarted = listenDeps(home, router, slack.base, again);
    const runningAgain = listen(restarted.deps);
    await again.until(connected);
    restarted.stop.abort();
    await runningAgain;

    expect(JSON.parse((await secretStore(home, "slack").read("shared"))!)).toEqual(second);
    expect(again.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual([`shared Slack app: connected to the shared Slack app at ${router.router.url.origin}`]);
  });

  test("starts again at the next minute once a hub that was not paired is paired", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const { deps } = listenDeps(home, router, slack.base, log, { every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) });
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.endsWith(" connected")));
    await pairHome(home, router, slack.base, person);
    minutes[0]!();
    await running;

    expect(log.lines.at(-1)!.replace(/^\S+ /, "")).toBe("the pairing with the shared Slack app changed: stopping, so the service starts again with it");
  });

  test("keeps the own app running and says why when the hub is not paired, the pairing is damaged or for another person, or the shared app's member ID is not set", async () => {
    const { router, slack } = rig([]);
    const cases: Array<{ pairing: "none" | "paired" | "damaged" | "plain http"; settings: Record<string, string>; who?: string; said: string }> = [
      { pairing: "none", settings: { "slack.sharedBotId": sharedBot }, said: "this hub is not paired with it: run hedge slack-trigger pair on this hub" },
      { pairing: "damaged", settings: { "slack.sharedBotId": sharedBot }, said: "the saved pairing cannot be read: run hedge slack-trigger pair on this hub" },
      { pairing: "plain http", settings: { "slack.sharedBotId": sharedBot }, said: "the saved pairing cannot be read: run hedge slack-trigger pair on this hub" },
      { pairing: "paired", settings: { "slack.sharedBotId": sharedBot }, who: "U0000000002", said: `the pairing is for ${person.user}, not slack.userId U0000000002: run hedge slack-trigger pair on this hub as yourself` },
      { pairing: "paired", settings: {}, said: "slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>" },
    ];
    for (const { pairing, settings, who = person.user, said } of cases) {
      const home = temp.make("home-");
      await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
      if (pairing === "paired") await pairHome(home, router, slack.base, person);
      if (pairing === "damaged") await secretStore(home, "slack").write("shared", "{\"router\":");
      if (pairing === "plain http") {
        const saved = await pairHome(home, router, slack.base, person);
        await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, router: "http://router.example" }));
      }
      const log = watchedLog();
      const { deps, stop } = listenDeps(home, router, slack.base, log, { env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": who, ...settings }) }, slackUserId: () => who });
      const running = listen(deps);
      await log.until((lines) => lines.some((line) => line.endsWith(" connected")));
      stop.abort();
      await running;

      expect(log.lines.filter((line) => line.includes("sharedSource")).map((line) => line.replace(/^\S+ /, ""))).toEqual([`slack.sharedSource is shadow, but ${said}, so the shared Slack app passes no marks to this hub`]);
      expect(log.lines.some(connectedLine)).toBe(false);
    }
  });

  test("refuses a renewed credential that is not for this hub and keeps the one it has", async () => {
    const renewals: string[] = [];
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready" }, ...renewals.map((credential) => ({ type: "renewed", credential }))].forEach(send);
    });
    const { router: clockRouter, slack } = rig([]);
    const home = temp.make("home-");
    const store = secretStore(home, "slack");
    await store.write("app", JSON.stringify(ownApp));
    const signingKey = await scriptedPairing(home, router.router);
    const unsigned = `${toBase64Url(new TextEncoder().encode(JSON.stringify(credentialClaims({ team: person.team, user: person.user, fingerprint: fingerprintOf(signingKey), generation: 1 }, Date.now()))))}.AAAA`;
    const forAnother = issueCredential("any-key-0000000000000000000000000000", credentialClaims({ team: person.team, user: "U0000000002", fingerprint: "x", generation: 1 }, Date.now()));
    renewals.push("not-a-credential", forAnother, unsigned);
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.filter((line) => line.includes("not for this hub")).length === 3);
    renewals.splice(0);
    router.closeLast();
    await router.until(() => router.heard.filter((frame) => frame.type === "hello").length === 2);
    stop.abort();
    await running;

    expect(await store.read("shared.renewal")).toBeUndefined();
    expect(router.heard.filter((frame) => frame.type === "hello").map((frame) => frame.credential)).toEqual(["the-saved-credential", "the-saved-credential"]);
  });
});

function scripted(onFrame: (frame: Record<string, any>, send: (frame: unknown) => void) => void) {
  const heard: Array<Record<string, any>> = [];
  let opened = 0;
  const sockets: Array<{ close: () => void }> = [];
  const waiters: Array<() => void> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      open(socket) {
        sockets.push(socket);
        opened += 1;
        waiters.splice(0).forEach((wake) => wake());
      },
      message(socket, text) {
        const frame = JSON.parse(String(text));
        heard.push(frame);
        onFrame(frame, (reply) => socket.send(JSON.stringify(reply)));
        waiters.splice(0).forEach((wake) => wake());
      },
    },
  });
  stops.push(() => server.stop(true));
  const until = async (check: () => boolean) => {
    while (!check()) await new Promise<void>((wake) => waiters.push(wake));
  };
  return { router: `http://127.0.0.1:${server.port}`, heard, opened: () => opened, until, closeLast: () => sockets.at(-1)!.close() };
}

async function scriptedPairing(home: string, router: string) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const signingKey = toBase64Url(await crypto.subtle.exportKey("spki", keys.publicKey));
  await secretStore(home, "slack").write("shared", JSON.stringify({ router, team: person.team, user: person.user, userToken: ["xoxp", "shared", "user"].join("-"), credential: "the-saved-credential", signingKey, signingPrivateKey: toBase64Url(await crypto.subtle.exportKey("pkcs8", keys.privateKey)) }));
  return signingKey;
}

describe("the hub's connection to the router, on", () => {
  test("a reaction Slack confirms starts a thread through the shared app's token, and the own app's copy of it starts nothing", async () => {
    const { router, slack } = rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const { deps, stop, launched } = listenDeps(home, router, slack.base, log, { sharedSource: "on" } as Partial<SlackCommandDeps>);
    const running = listen(deps);
    await log.until(connected);
    await log.until((lines) => lines.some((line) => line.endsWith(" connected")));

    slack.send({ type: "reaction_added", user: person.user, reaction: "t3code", item: { type: "message", channel: "C1", ts: "100.1" }, event_ts: "1700000000.000200" });
    await router.slack.send(reaction("100.1"));
    await log.until((lines) => lines.some((line) => line.includes("started")));
    await slack.until(() => slack.method("chat.postEphemeral").length === 1);
    stop.abort();
    await running;

    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ title: "Slack: checkout is broken" });
    expect(slack.method("chat.postEphemeral")[0]!.token).toBe(`Bearer ${saved.userToken}`);
    expect(slack.method("reactions.get").every((call) => call.token === `Bearer ${saved.userToken}`)).toBe(true);
  });

  async function failedLaunch(home: string, router: ReturnType<typeof rig>["router"], slackBase: string, marks = ["100.1"]) {
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slackBase, log, { sharedSource: "on", threads: { start: async () => Promise.reject(new Error("T3 does not answer")), send: async () => true } } as Partial<SlackCommandDeps>);
    const running = listen(deps);
    await log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    for (const ts of marks) await router.slack.send(reaction(ts));
    await log.until((lines) => lines.filter((line) => line.includes("launch failed")).length === marks.length);
    stop.abort();
    await running;
  }

  function restarted(home: string, router: ReturnType<typeof rig>["router"], slackBase: string) {
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const run = listenDeps(home, router, slackBase, log, { sharedSource: "on", every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) } as Partial<SlackCommandDeps>);
    return { ...run, log, minutes, running: listen(run.deps) };
  }

  test("after a restart, the minute tick starts a mark whose launch failed before, with no new event from the router", async () => {
    const { router, slack } = rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    await failedLaunch(home, router, slack.base);

    const again = restarted(home, router, slack.base);
    await again.log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    again.minutes[0]!();
    await again.log.until((lines) => lines.some((line) => line.includes("started")));
    again.stop.abort();
    await again.running;

    expect(again.launched).toHaveLength(1);
    expect(again.launched[0]).toMatchObject({ title: "Slack: checkout is broken" });
  });

  test("a retry that is checking with Slack when another pairing takes over finishes, and the pass starts no later mark", async () => {
    const { router, slack } = rig([
      { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: person.user, ts: "100.2", text: "search is slow", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    await failedLaunch(home, router, slack.base, ["100.1", "100.2"]);

    const again = restarted(home, router, slack.base);
    await again.log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    const checked = slack.method("reactions.get").length;
    const release = slack.stall("reactions.get");
    again.minutes[0]!();
    await slack.until(() => slack.method("reactions.get").length === checked + 1);
    const other = await pairHome(temp.make("home-"), router, slack.base, person);
    const hub = await TestHub.connect(new URL(other.router), await savedKeys(other));
    expect(await hub.reconnect(other.credential)).toEqual({ type: "ready" });
    await again.log.until((lines) => lines.some((line) => line.includes("another pairing")));
    release();
    await again.log.until((lines) => lines.some((line) => line.includes("started")));
    again.minutes[0]!();
    again.stop.abort();
    await again.running;
    await hub.close();

    expect(again.launched).toHaveLength(1);
    expect(again.launched[0]).toMatchObject({ title: "Slack: checkout is broken" });
    expect(slack.method("reactions.get").slice(checked).map((call) => call.args.timestamp)).not.toContain("100.2");
  });

  test("retries no mark through the shared app while the router has not accepted this hub", async () => {
    const { router, slack } = rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    await failedLaunch(home, router, slack.base);
    const silent = scripted(() => {});
    const saved = JSON.parse((await secretStore(home, "slack").read("shared"))!);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, router: silent.router }));

    const again = restarted(home, router, slack.base);
    await again.log.until((lines) => lines.some((line) => line.endsWith(" connected")));
    await silent.until(() => silent.heard.length === 1);
    const checked = slack.method("reactions.get").length;
    again.minutes[0]!();
    again.stop.abort();
    await again.running;

    expect(again.launched).toEqual([]);
    expect(slack.method("reactions.get")).toHaveLength(checked);
  });

  test("releases the box of a pending launch that a shared retry drops", async () => {
    const { router, slack } = rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    const settings = (user: string) => ({ HEDGE_SETTINGS: JSON.stringify({ "slack.userId": user, "slack.sharedBotId": sharedBot, "base.startFloorGigabytes": 0, "hub.boxTemplate": "box" }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" });
    const ran: string[][] = [];
    const run = async (argv: string[]) => {
      ran.push(argv);
      if (argv.join(" ") === "git config --get user.name") return { code: 0, stdout: "Nora Example\n", stderr: "" };
      if (argv.join(" ") === "/opt/fleet-engine/hedge box spawn") return { code: 0, stdout: "box-1 env-1\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "the box does not answer" };
    };
    const first = watchedLog();
    const failing = listenDeps(home, router, slack.base, first, { sharedSource: "on", env: settings(person.user), run } as Partial<SlackCommandDeps>);
    const running = listen(failing.deps);
    await first.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    await router.slack.send(reaction("100.1"));
    await first.until((lines) => lines.some((line) => line.includes("launch failed")));
    failing.stop.abort();
    await running;
    expect(ran).toContainEqual(["/opt/fleet-engine/hedge", "box", "spawn"]);

    const other = { team: person.team, user: "U0000000002" };
    const otherSlack = startSlackStub([], other.user, undefined, undefined, other.team);
    stops.push(otherSlack.stop);
    await pairHome(home, router, otherSlack.base, other);
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const again = listenDeps(home, router, otherSlack.base, log, { sharedSource: "on", env: settings(other.user), slackUserId: () => other.user, run, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) } as Partial<SlackCommandDeps>);
    const runningAgain = listen(again.deps);
    await log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    minutes[0]!();
    await log.until((lines) => lines.some((line) => line.includes("paired with another Slack person since")));
    again.stop.abort();
    await runningAgain;

    expect(ran.filter((argv) => argv.includes("release"))).toEqual([["/opt/fleet-engine/hedge", "box", "release", "box-1"]]);
  });

  test("once another pairing takes over, the minute tick retries no mark through the shared app", async () => {
    const { router, slack } = rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    await failedLaunch(home, router, slack.base);

    const again = restarted(home, router, slack.base);
    await again.log.until((lines) => connected(lines) && lines.some((line) => line.endsWith(" connected")));
    const other = await pairHome(temp.make("home-"), router, slack.base, person);
    const hub = await TestHub.connect(new URL(other.router), await savedKeys(other));
    expect(await hub.reconnect(other.credential)).toEqual({ type: "ready" });
    await again.log.until((lines) => lines.some((line) => line.includes("another pairing")));
    const checked = slack.method("reactions.get").length;
    again.minutes[0]!();
    again.stop.abort();
    await again.running;
    await hub.close();

    expect(again.launched).toEqual([]);
    expect(slack.method("reactions.get")).toHaveLength(checked);
  });
});

describe("the hub's connection to a router that misbehaves", () => {
  async function followDeps(router: string, extra: Partial<RouterFollow> = {}) {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const stop = new AbortController();
    const log = watchedLog();
    const checks: Array<() => void> = [];
    const admitted: unknown[] = [];
    const deps: RouterFollow = {
      pairing: { router, team: person.team, credential: "a-credential", signingKey: toBase64Url(await crypto.subtle.exportKey("spki", keys.publicKey)), signingPrivateKey: toBase64Url(await crypto.subtle.exportKey("pkcs8", keys.privateKey)) },
      admit: async (event) => void admitted.push(event),
      renew: async () => true,
      routed: () => {},
      log: log.print, now: () => 0, every: (work) => (checks.push(work), () => {}), sleep: async () => {}, stop: stop.signal, ...extra,
    };
    return { deps, stop, log, checks, admitted };
  }

  const challenge = (frame: Record<string, any>, send: (frame: unknown) => void) => frame.type === "hello" && send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
  const event = (id: string, team = person.team) => ({ type: "event", id, team, event: reaction(id).event });

  test("acks a mark for another Slack team and neither checks it nor records it", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready" }, { ...event("Ev1", "T0000000002"), event: reaction("100.1").event }, { ...event("Ev2"), event: reaction("100.2").event }].forEach(send);
    });
    const { slack, router: clockRouter } = rig([
      { user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: "U0OTHER", ts: "100.2", text: "search is slow", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => router.heard.filter((frame) => frame.type === "ack").length === 2);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "ack").map((frame) => frame.id)).toEqual(["Ev1", "Ev2"]);
    expect(slack.method("reactions.get").map((call) => call.args.timestamp)).toEqual(["100.2"]);
    expect(log.lines.filter((line) => line.includes("would start")).map((line) => line.replace(/^\S+ /, ""))).toEqual([expect.stringContaining("100.2")]);
  });

  test("drops an event that names no Slack team without acking it", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready" }, { type: "event", id: "Ev1", event: reaction("100.1").event }].forEach(send);
    });
    const { deps, stop, log, admitted } = await followDeps(router.router);
    const following = followRouter(deps);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(admitted).toEqual([]);
    expect(router.heard.filter((frame) => frame.type === "ack")).toEqual([]);
    expect(log.lines).toContain("shared Slack app: the router sent an event Hedge cannot read; connecting again");
  });

  test("connects again when the router stays quiet for two minutes, and not before", async () => {
    const router = scripted(() => {});
    const time = fakeTime();
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every });
    const following = followRouter(deps);
    await router.until(() => router.heard.length === 1);
    time.advance(119_999);
    expect(log.lines).toEqual([]);
    time.advance(1);
    await router.until(() => router.opened() === 2);
    stop.abort();

    expect(await following).toBe("stopped");
    expect(log.lines).toEqual(["shared Slack app: the router stopped answering; connecting again", `shared Slack app: could not connect to the router at ${router.router}; trying again`]);
  });

  test("waits longer before each new connection while every connection drops on a failing check, even though each one is accepted", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready" }, event("Ev1")].forEach(send);
    });
    const time = fakeTime();
    longestBackoff();
    const { deps, stop } = await followDeps(router.router, { sleep: time.sleep, admit: async () => Promise.reject(new Error("Slack failed")) });
    const following = followRouter(deps);
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      await time.sleeping();
      time.advance(wait - 1);
      expect(time.asleep()).toBe(true);
      expect(router.opened()).toBe(index + 1);
      time.advance(1);
      await router.until(() => router.opened() === index + 2);
    }
    stop.abort();

    expect(await following).toBe("stopped");
  });

  test("waits longer before each new connection while each one closes right after ready, and starts again at 1 second after one stayed up for 30 seconds", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type !== "proof") return;
      send({ type: "ready" });
      if (router.opened() <= 3) router.closeLast();
    });
    const time = fakeTime();
    longestBackoff();
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, sleep: time.sleep });
    const following = followRouter(deps);
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      await time.sleeping();
      expect(log.lines.filter(connectedLine)).toHaveLength(index + 1);
      time.advance(wait - 1);
      expect(time.asleep()).toBe(true);
      expect(router.opened()).toBe(index + 1);
      time.advance(1);
      await router.until(() => router.opened() === index + 2);
    }
    await log.until((lines) => lines.filter(connectedLine).length === 4);
    time.advance(30_000);
    router.closeLast();
    await time.sleeping();
    time.advance(999);
    expect(time.asleep()).toBe(true);
    expect(router.opened()).toBe(4);
    time.advance(1);
    await router.until(() => router.opened() === 5);
    stop.abort();

    expect(await following).toBe("stopped");
  });

  test("drops the connection when the marks or renewals that wait behind a check hold more than 16 MiB of UTF-8", async () => {
    const big = "é".repeat(512 * 1024);
    for (const frameOf of [(index: number) => ({ ...event(`Ev${index}`), event: { ...reaction(`${index}.1`).event, note: big } }), () => ({ type: "renewed", credential: big })]) {
      let push = (_frame: unknown) => {};
      const router = scripted((frame, send) => {
        challenge(frame, send);
        if (frame.type === "proof" && router.opened() === 1) [{ type: "ready" }, event("Ev0")].forEach(send);
        push = send;
      });
      let checking = () => {};
      const checked = new Promise<void>((resolve) => (checking = resolve));
      const time = fakeTime();
      const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, admit: () => (checking(), new Promise(() => {})) });
      const following = followRouter(deps);
      await checked;
      for (let index = 1; index <= 17; index += 1) push(frameOf(index));
      await log.until((lines) => lines.some((line) => line.includes("16 MiB")));
      time.advance(120_000);
      await router.until(() => router.opened() === 2);
      stop.abort();
      await following;

      expect(log.lines.filter((line) => !connectedLine(line))[0]).toBe("shared Slack app: the marks that wait for their check hold more than 16 MiB; connecting again");
      expect(router.heard.filter((frame) => frame.type === "ack")).toEqual([]);
    }
  });

  test("drops the connection when more than 1,000 marks wait for their check, and connects again once the check in hand passes its deadline", async () => {
    let push = (_frame: unknown) => {};
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready" }, event("Ev0")].forEach(send);
      push = send;
    });
    const time = fakeTime();
    let checking = () => {};
    const checked = new Promise<void>((resolve) => (checking = resolve));
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, admit: () => (checking(), new Promise(() => {})) });
    const following = followRouter(deps);
    await checked;
    for (let index = 1; index <= 1_000; index += 1) push(event(`Ev${index}`));
    await log.until((lines) => lines.some((line) => line.includes("more than 1000")));
    expect(log.lines.filter((line) => !connectedLine(line))).toEqual(["shared Slack app: more than 1000 marks wait for their check; connecting again"]);
    time.advance(119_999);
    expect(router.opened()).toBe(1);
    time.advance(1);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(router.heard.filter((frame) => frame.type === "ack")).toEqual([]);
  });

  test("drops the connection when a mark's check takes two minutes, and not before", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready" }, event("Ev1")].forEach(send);
    });
    const time = fakeTime();
    let checking = () => {};
    const checked = new Promise<void>((resolve) => (checking = resolve));
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, admit: () => (checking(), new Promise(() => {})) });
    const following = followRouter(deps);
    await checked;
    time.advance(119_999);
    expect(log.lines.filter((line) => !connectedLine(line))).toEqual([]);
    time.advance(1);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(log.lines.filter((line) => !connectedLine(line))).toEqual(["shared Slack app: a mark's check took more than 2 minutes; connecting again"]);
  });

  test("drops a router that sends ready together with its challenge, before the hub sent its proof", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello" && router.opened() === 1) [{ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) }, { type: "ready" }, event("Ev1")].forEach(send);
    });
    const { deps, stop, log, admitted } = await followDeps(router.router);
    const following = followRouter(deps);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(admitted).toEqual([]);
    expect(log.lines[0]).toBe("shared Slack app: the router answered out of order; connecting again");
  });

  test("connects again after the router closes the connection while a check hangs, once the check passes its deadline", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready" }, event("Ev1")].forEach(send);
    });
    const time = fakeTime();
    let checking = () => {};
    const checked = new Promise<void>((resolve) => (checking = resolve));
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, admit: () => (checking(), new Promise(() => {})) });
    const following = followRouter(deps);
    await checked;
    router.closeLast();
    await log.until((lines) => lines.some((line) => line.includes("the router closed the connection")));
    time.advance(119_999);
    expect(router.opened()).toBe(1);
    time.advance(1);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(log.lines.filter((line) => !connectedLine(line))).toEqual(["shared Slack app: the router closed the connection; connecting again"]);
  });

  test("drops a router that says ready before the hub proved its key, and does not take its marks", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") [{ type: "ready" }, event("Ev1")].forEach(send);
    });
    const { deps, stop, log, admitted } = await followDeps(router.router);
    const following = followRouter(deps);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(admitted).toEqual([]);
    expect(log.lines.slice(0, 2)).toEqual(["shared Slack app: the router answered out of order; connecting again", `shared Slack app: could not connect to the router at ${router.router}; trying again`]);
  });

  test("a superseded or re-paired hub ends its connection at once and does not connect again", async () => {
    for (const end of ["superseded", "re-pair"] as const) {
      const router = scripted((frame, send) => {
        challenge(frame, send);
        if (frame.type === "proof") [{ type: "ready" }, { type: end }].forEach(send);
      });
      const { deps } = await followDeps(router.router);

      expect(await followRouter(deps)).toBe(end);
      expect(router.opened()).toBe(1);
    }
  });
});

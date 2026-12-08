import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { credentialClaims, fingerprintOf, issueCredential } from "../../slack-router/credential.ts";
import { reactionAdded } from "../../slack-router/fake-slack.ts";
import { startTestRouter, TestHub } from "../../slack-router/test-hub.ts";
import { parseHubFrame, toBase64Url } from "../../slack-router/wire.ts";
import { secretStore } from "../../src/runner/context.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { listen, type SlackCommandDeps } from "./lib/command.ts";
import { claimSettleMs, followRouter, routerLink, type RouterFollow } from "./lib/router-source.ts";
import { pairHome, savedKeys } from "./router-testing.ts";
import { startSlackStub, startThreadGateway, type Message } from "./testing.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const person = { team: "T0000000001", user: "U0000000001" };
const sharedBot = "U0000000BOT";

async function rig(thread: Message[]) {
  const router = await startTestRouter({ start: Date.now() });
  stops.push(router.stop);
  const slack = startSlackStub(thread, person.user, undefined, person.team);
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

const scriptedRouters = new Map<string, string>();

function listenDeps(home: string, router: Awaited<ReturnType<typeof rig>>["router"], slackBase: string, log: ReturnType<typeof watchedLog>, extra: Partial<SlackCommandDeps> = {}) {
  const launched: unknown[] = [];
  const stop = new AbortController();
  const deps: SlackCommandDeps = {
    env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": person.user, "slack.sharedBotId": sharedBot, "slack.router": scriptedRouters.get(home) ?? router.router.url.href, "base.startFloorGigabytes": 0 }), HEDGE_ENGINE_DIR: "/opt/fleet-engine" },
    home, freeBytes: () => 100 * 1024 ** 3, slackUserId: () => person.user, slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, ".local/state/hedge/slack"),
    threads: { start: async (request) => (launched.push(request), { id: "never" }), send: async () => true, title: async () => "never" },
    run: async (argv) => (argv.join(" ") === "git config --get user.name" ? { code: 0, stdout: "Nora Example\n", stderr: "" } : (launched.push(argv), { code: 1, stdout: "", stderr: "no program runs" })),
    print: log.print, readStdin: async () => "", every: () => () => {}, sleep: async () => {}, onHub: true, now: router.clock.now, slackBase, stop: stop.signal, ...extra,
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

function countedSockets() {
  const Real = globalThis.WebSocket;
  let made = 0;
  globalThis.WebSocket = class extends Real {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      if (new URL(String(args[0])).pathname === "/hub") made += 1;
    }
  } as typeof WebSocket;
  stops.push(() => (globalThis.WebSocket = Real));
  return () => made;
}

function longestBackoff() {
  const random = spyOn(Math, "random").mockReturnValue(1);
  stops.push(() => random.mockRestore());
}

const day = 24 * 60 * 60_000;
const reaction = (ts: string, emoji = "t3code", at = "1700000000.000200") => reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: emoji, item: { type: "message", channel: "C1", ts }, event_ts: at } });
const connectedLine = (line: string) => line.includes("connected to the shared Slack app");
const connected = (lines: string[]) => lines.some(connectedLine);
const started = (lines: string[]) => lines.some((line) => line.includes(": started "));
const unpaired = (lines: string[]) => lines.some((line) => line.includes("the shared Slack app passes no marks to this hub"));

describe("the hub's connection to the router", () => {
  test("a reaction Slack confirms starts one thread, one Slack does not confirm starts nothing, the pairing's token writes nothing to Slack, and both are acked", async () => {
    const { router, slack } = await rig([
      { user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: "U0OTHER", ts: "100.2", text: "the deploy is slow" },
    ]);
    const home = temp.make("home-");
    const saved = await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const acks: string[] = [];
    const send = WebSocket.prototype.send;
    const sent = spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data) {
      if (typeof data === "string" && JSON.parse(data).type === "ack") acks.push(JSON.parse(data).id);
      send.call(this, data);
      log.print("");
    });
    stops.push(() => sent.mockRestore());
    const { deps, launched, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until(connected);

    expect((await router.slack.send(reaction("100.1"))).status).toBe(200);
    expect((await router.slack.send(reaction("100.2"))).status).toBe(200);
    await log.until((lines) => started(lines) && lines.some((line) => line.includes("C1:100.2: starts nothing")) && acks.length === 2);
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("starts nothing")).map((line) => line.replace(/^\S+ /, ""))).toEqual(["C1:100.2: starts nothing: Slack does not show the owner's :t3code: there"]);
    expect(launched).toEqual([expect.objectContaining({ title: "Slack: checkout is broken" })]);
    expect(slack.notReads()).toEqual([]);
    expect(slack.method("reactions.get").slice(0, 2).map((call) => call.token)).toEqual([`Bearer ${saved.userToken}`, `Bearer ${saved.userToken}`]);
    const hub = await TestHub.connect(new URL(saved.router), await savedKeys(saved));
    expect(await hub.reconnect(saved.credential)).toEqual({ type: "ready", claims: true, writes: true });
    const fresh = reaction("100.3");
    await router.slack.send(fresh);
    expect(await hub.next()).toMatchObject({ type: "event", id: fresh.event_id });
    await hub.close();
  });

  test("an event whose check fails for a moment is not acked, comes back once the backoff passes and the hub connects again, and is handled once", async () => {
    const { router, slack } = await rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const time = fakeTime();
    longestBackoff();
    const { deps, stop } = listenDeps(home, router, slack.base, log, { sleep: time.sleep });
    const made = countedSockets();
    const running = listen(deps);
    await log.until(connected);
    slack.failing.set("reactions.get", "leaky-secret-value");

    await router.slack.send(reaction("100.1"));
    await time.sleeping();
    expect(log.lines.filter(connectedLine)).toHaveLength(1);
    slack.failing.delete("reactions.get");
    time.advance(999);
    await Bun.sleep(0);
    expect(made()).toBe(1);
    expect(log.lines.filter(connectedLine)).toHaveLength(1);
    time.advance(1);
    await log.until(started);
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes(": started "))).toHaveLength(1);
    expect(log.lines.filter((line) => line.includes("shared Slack app: reactions.get: an error Hedge does not know; connecting again"))).toHaveLength(1);
    expect(log.lines.join("\n")).not.toContain("leaky-secret-value");
    expect(log.lines.filter(connectedLine)).toHaveLength(2);
  });

  test("a second pairing of the same person supersedes the hub, which stops taking marks and does not connect again, while the service keeps running", async () => {
    const { router, slack } = await rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    let ended = false;
    void running.then(() => (ended = true));
    await log.until(connected);

    const other = await pairHome(temp.make("home-"), router, slack.base, person);
    const hub = await TestHub.connect(new URL(other.router), await savedKeys(other));
    expect(await hub.reconnect(other.credential)).toEqual({ type: "ready", claims: true, writes: true });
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
    expect(started(log.lines)).toBe(false);
  });

  test("a credential the router no longer accepts ends the connection with re-pair and no retry", async () => {
    const { router, slack } = await rig([]);
    const home = temp.make("home-");
    const saved = await pairHome(home, router, slack.base, person);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, credential: issueCredential("another-key-the-router-never-had-0000", credentialClaims({ ...person, fingerprint: fingerprintOf(saved.signingKey), generation: 1 }, router.clock.now())) }));
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("no longer accepts")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual(["shared Slack app: the router no longer accepts this hub's pairing, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again."]);
  });

  test("saves the credential the router renews beside the pairing, leaves the pairing as it is, and connects with it after the first credential expired", async () => {
    const { router, slack } = await rig([]);
    const home = temp.make("home-");
    const saved = await pairHome(home, router, slack.base, person);
    const pairing = await secretStore(home, "slack").read("shared");
    router.clock.time += 61 * day;
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const store = secretStore(home, "slack");
    let renewalReads = 0;
    const secrets = { read: async (name: string) => ((value) => (name === "shared.renewal" && (renewalReads += 1), value))(await store.read(name)), write: (name: string, value: string) => store.write(name, value) };
    const { deps, stop } = listenDeps(home, router, slack.base, log, { secrets, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) });
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("renewed credential")));
    const readsBeforeMinute = renewalReads;
    minutes[0]!();
    while (renewalReads === readsBeforeMinute) await Bun.sleep(0);
    await Bun.sleep(0);
    stop.abort();
    await running;
    expect(log.lines.filter((line) => line.includes("pairing with the shared Slack app changed"))).toEqual([]);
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
    const { router, slack } = await rig([]);
    const home = temp.make("home-");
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

  test("connects at the next minute once a hub that was not paired is paired, without stopping the service", async () => {
    const { router, slack } = await rig([]);
    const home = temp.make("home-");
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const { deps, stop } = listenDeps(home, router, slack.base, log, { every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) });
    let ended = false;
    const running = listen(deps).then(() => void (ended = true));
    await log.until(unpaired);
    await pairHome(home, router, slack.base, person);
    minutes[0]!();
    await log.until(connected);
    const endedBeforeStop = ended;
    stop.abort();
    await running;

    expect(endedBeforeStop).toBe(false);
    expect(log.lines.map((line) => line.replace(/^\S+ /, "")).filter((line) => line.includes("pairing"))).toContain("the pairing with the shared Slack app changed: connecting with the new pairing");
  });

  test("keeps the service running and says why when the hub is not paired, the pairing is damaged, for another person or another router, or the shared app's member ID is not set", async () => {
    const { router, slack } = await rig([]);
    const here = router.router.url.origin;
    const cases: Array<{ pairing: "none" | "paired" | "damaged" | "plain http"; settings: Record<string, string>; who?: string; said: string }> = [
      { pairing: "none", settings: { "slack.sharedBotId": sharedBot }, said: "this hub is not paired with it: run hedge slack-trigger pair on this hub" },
      { pairing: "paired", settings: { "slack.sharedBotId": sharedBot, "slack.router": "https://router.example" }, said: `the pairing is for the router at ${here}, not slack.router https://router.example: run hedge slack-trigger pair on this hub` },
      { pairing: "paired", settings: { "slack.sharedBotId": sharedBot, "slack.router": "" }, said: `the pairing is for the router at ${here}, not slack.router (no value): run hedge slack-trigger pair on this hub` },
      { pairing: "damaged", settings: { "slack.sharedBotId": sharedBot }, said: "the saved pairing cannot be read, or its keys do not match: run hedge slack-trigger pair on this hub" },
      { pairing: "plain http", settings: { "slack.sharedBotId": sharedBot }, said: "the saved pairing cannot be read, or its keys do not match: run hedge slack-trigger pair on this hub" },
      { pairing: "paired", settings: { "slack.sharedBotId": sharedBot }, who: "U0000000002", said: `the pairing is for ${person.user}, not slack.userId U0000000002: run hedge slack-trigger pair on this hub as yourself` },
      { pairing: "paired", settings: {}, said: "slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>" },
    ];
    for (const { pairing, settings: given, who = person.user, said } of cases) {
      const settings = { "slack.router": here, ...given };
      const home = temp.make("home-");
      if (pairing === "paired") await pairHome(home, router, slack.base, person);
      if (pairing === "damaged") await secretStore(home, "slack").write("shared", "{\"router\":");
      if (pairing === "plain http") {
        const saved = await pairHome(home, router, slack.base, person);
        await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, router: "http://router.example" }));
      }
      const log = watchedLog();
      const { deps, stop } = listenDeps(home, router, slack.base, log, { env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": who, ...settings }) }, slackUserId: () => who });
      const running = listen(deps);
      await log.until(unpaired);
      stop.abort();
      await running;

      expect(log.lines.filter((line) => line.includes("shared Slack app")).map((line) => line.replace(/^\S+ /, ""))).toEqual([`the shared Slack app passes no marks to this hub, because ${said}`]);
      expect(log.lines.some(connectedLine)).toBe(false);
    }
  });

  test("refuses a renewed credential that is not for this hub and keeps the one it has", async () => {
    const renewals: string[] = [];
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, ...renewals.map((credential) => ({ type: "renewed", credential }))].forEach(send);
    });
    const { router: clockRouter, slack } = await rig([]);
    const home = temp.make("home-");
    const store = secretStore(home, "slack");
    const { signingKey, credential } = await scriptedPairing(home, router.router);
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
    expect(router.heard.filter((frame) => frame.type === "hello").map((frame) => frame.credential)).toEqual([credential, credential]);
  });
});

function scripted(onFrame: (frame: Record<string, any>, send: (frame: unknown) => void) => void) {
  const heard: Array<Record<string, any>> = [];
  let opened = 0;
  const sockets: Array<{ close: () => void; send: (text: string) => unknown }> = [];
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
  return { router: `http://127.0.0.1:${server.port}`, heard, opened: () => opened, until, closeLast: () => sockets.at(-1)!.close(), sendLast: (frame: unknown) => void sockets.at(-1)!.send(JSON.stringify(frame)) };
}

async function scriptedPairing(home: string, router: string) {
  scriptedRouters.set(home, router);
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const signingKey = toBase64Url(await crypto.subtle.exportKey("spki", keys.publicKey));
  const credential = issueCredential("a-key-only-the-scripted-router-has-0000", credentialClaims({ ...person, fingerprint: fingerprintOf(signingKey), generation: 1 }, Date.now()));
  await secretStore(home, "slack").write("shared", JSON.stringify({ router, team: person.team, user: person.user, userToken: ["xoxp", "shared", "user"].join("-"), credential, signingKey, signingPrivateKey: toBase64Url(await crypto.subtle.exportKey("pkcs8", keys.privateKey)), scopes: ["identify", "reactions:read"] }));
  return { signingKey, credential };
}

describe("the hub's marks through the router", () => {
  const onDeps = (home: string, router: Awaited<ReturnType<typeof rig>>["router"], slackBase: string, log: ReturnType<typeof watchedLog>, extra: Partial<SlackCommandDeps> = {}) =>
    listenDeps(home, router, slackBase, log, extra);
  const ready = connected;

  async function paired(thread: Message[]) {
    const { router, slack } = await rig(thread);
    const home = temp.make("home-");
    const saved = await pairHome(home, router, slack.base, person);
    return { router, slack, home, saved };
  }

  test("a reaction Slack confirms is claimed and starts a thread that reads the Slack thread itself: the hub checks the mark with the pairing's read-only token, and the router's bot puts :eyes: and the titled reply", async () => {
    const { router, slack, home, saved } = await paired([
      { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    const pairingCalls = slack.calls.length;
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, router, slack.base, log, { threads: { start: async (request) => (launched.push(request), { id: "thread-1" }), send: async () => true, title: async () => "Checkout breaks on the card form" } });
    const told = router.slackApi.holdBot("chat.postEphemeral");
    const running = listen(deps);
    await log.until(ready);

    await router.slack.send(reaction("100.1"));
    await told.callArrived;
    told.release();
    stop.abort();
    await running;

    const listening = slack.calls.slice(pairingCalls);
    expect(launched).toEqual([expect.objectContaining({ title: "Slack: checkout is broken", prompt: expect.stringContaining("Read the Slack thread around it with the Slack MCP tool slack_read_thread, with channel_id C1 and message_ts 100.1.") })]);
    expect(listening.map((call) => call.token)).toEqual(Array(listening.length).fill(`Bearer ${saved.userToken}`));
    expect(listening.map((call) => call.method).filter((method) => /history|replies|users\./.test(method))).toEqual([]);
    expect(router.slackApi.callsOf("reactions.add").map((call) => [call.args.channel, call.args.timestamp, call.args.name])).toEqual([["C1", "100.1", "eyes"]]);
    expect(router.slackApi.callsOf("chat.postEphemeral").map((call) => [call.args.channel, call.args.user, call.args.text])).toEqual([["C1", person.user, "Started Checkout breaks on the card form (thread thread-1) on this machine."]]);
  });

  test.each([
    ["saved before Hedge checked what the shared app may do", undefined],
    ["whose token can also post", ["reactions:read", "chat:write"]],
    ["whose scopes Slack named as none", []],
    ["whose one scope is another one", ["users:read"]],
    ["whose only scope is the identity Slack adds", ["identify"]],
    ["that names reading twice", ["identify", "reactions:read", "reactions:read"]],
  ])("a pairing %s connects to no router, says how to pair again, and starts nothing", async (_, scopes) => {
    const { router, slack, home, saved } = await paired([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, scopes }));
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until(unpaired);
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("shared")).map((line) => line.replace(/^\S+ /, ""))).toEqual([
      "the shared Slack app passes no marks to this hub, because Hedge did not check that the saved pairing's Slack token only reads: remove the shared app from your Slack apps, then run hedge slack-trigger pair on this hub",
    ]);
    expect(launched).toEqual([]);
  });

  test.each([
    ["saved by an engine that did not accept Slack's identity yet", ["reactions:read"]],
    ["saved with the identity Slack adds to every user token", ["reactions:read", "identify"]],
  ])("a pairing %s starts the thread of a reaction Slack confirms", async (_, scopes) => {
    const { router, slack, home, saved } = await paired([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, scopes }));
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until(ready);
    await router.slack.send(reaction("100.1"));
    await log.until(started);
    stop.abort();
    await running;

    expect(launched).toHaveLength(1);
  });

  test("when another pairing takes over while the hub checks a mark with Slack, only the new hub starts it", async () => {
    const { router, slack, home } = await paired([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const oldLog = watchedLog();
    const old = onDeps(home, router, slack.base, oldLog);
    const oldRunning = listen(old.deps);
    await oldLog.until(ready);
    const release = slack.stall("reactions.get");
    await router.slack.send(reaction("100.1"));
    await slack.until(() => slack.method("reactions.get").length === 1);

    const newHome = temp.make("home-");
    await pairHome(newHome, router, slack.base, person);
    const newLog = watchedLog();
    const fresh = onDeps(newHome, router, slack.base, newLog);
    const eyes = router.slackApi.holdBot("reactions.add");
    const freshRunning = listen(fresh.deps);
    await newLog.until(started);
    release();
    const refused = "C1:100.1: starts nothing: the router did not confirm that this connection holds the mark";
    await oldLog.until((lines) => lines.some((line) => line.endsWith(refused)) && lines.some((line) => line.includes("another pairing")));
    await eyes.callArrived;
    eyes.release();
    old.stop.abort();
    await oldRunning;
    fresh.stop.abort();
    await freshRunning;

    expect([old.launched, fresh.launched.length]).toEqual([[], 1]);
    expect(router.slackApi.callsOf("reactions.add").map((call) => call.args.name)).toEqual(["eyes"]);
    expect(slack.method("reactions.add")).toEqual([]);
  });

  async function failedLaunch(home: string, router: Awaited<ReturnType<typeof rig>>["router"], slackBase: string) {
    const log = watchedLog();
    const { deps, stop } = onDeps(home, router, slackBase, log, { threads: { start: async () => Promise.reject(new Error("T3 does not answer")), send: async () => true, title: async () => Promise.reject(new Error("T3 does not answer")) } });
    const running = listen(deps);
    await log.until(ready);
    await router.slack.send(reaction("100.1"));
    await log.until((lines) => lines.some((line) => line.includes("launch failed")));
    stop.abort();
    await running;
  }

  test.each([
    ["only reads", ["identify", "reactions:read"], 1],
    ["can also post", ["reactions:read", "chat:write"], 0],
  ])("a claimed mark whose launch failed is retried at the minute tick only when the pairing's token %s", async (_, scopes, launches) => {
    const { router, slack, home, saved } = await paired([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    await failedLaunch(home, router, slack.base);
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, scopes }));
    const checks = slack.calls.filter((call) => call.method === "reactions.get").length;
    const log = watchedLog();
    const minute = Promise.withResolvers<() => void>();
    const again = onDeps(home, router, slack.base, log, { every: (work, ms) => (ms === 60_000 && minute.resolve(work), () => {}) });
    const running = listen(again.deps);
    await log.until(launches ? ready : unpaired);
    (await minute.promise)();
    if (launches) await log.until(started);
    again.stop.abort();
    await running;

    expect([again.launched.length, slack.calls.filter((call) => call.method === "reactions.get").length > checks]).toEqual([launches, launches > 0]);
    expect(unpaired(log.lines)).toBe(!launches);
  });

  test("a claimed mark whose launch failed stays this hub's: after another pairing took over, the restarted hub starts it at its minute tick, and the new hub never gets it", async () => {
    const { router, slack, home } = await paired([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    await failedLaunch(home, router, slack.base);
    const other = await pairHome(temp.make("home-"), router, slack.base, person);
    const hub = await TestHub.connect(new URL(other.router), await savedKeys(other));
    expect(await hub.reconnect(other.credential)).toEqual({ type: "ready", claims: true, writes: true });

    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const again = onDeps(home, router, slack.base, log, { every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) });
    const running = listen(again.deps);
    await log.until((lines) => lines.some((line) => line.includes("another pairing")));
    minutes[0]!();
    await log.until(started);
    again.stop.abort();
    await running;
    await router.slack.send(reaction("100.2"));
    const next = await hub.nextOf("event");
    await hub.close();

    expect(again.launched).toHaveLength(1);
    expect(next.event).toMatchObject({ item: { ts: "100.2" } });
  });

  test("a claimed capture is saved with the bot's :hourglass_flowing_sand: and :white_check_mark:, a thread that reads the same saves nothing, and a reply is saved once the thread was quiet for 30 minutes without another bot reaction", async () => {
    const base = Math.floor(Date.now() / 1000) - 2 * 60 * 60;
    const parent = `${base}.000100`;
    const thread: Message[] = [{ user: "U0OTHER", ts: parent, text: "the launch plan", reactions: [{ name: "brain", users: [person.user] }] }];
    const { router, slack, home } = await paired(thread);
    const gateway = startThreadGateway({ [`C1:${parent}`]: thread }, person.user);
    stops.push(gateway.stop);
    gateway.client(home);
    const captureScript = join(home, "capture.ts");
    const notes: string[] = [];
    const run = async (argv: string[], input?: string) => {
      if (argv.join(" ") === "git config --get user.name") return { code: 0, stdout: "Nora Example\n", stderr: "" };
      if (argv.at(-1) !== captureScript || !input?.includes('"source"')) return { code: 1, stdout: "", stderr: "no program runs" };
      notes.push(JSON.parse(input).material);
      return { code: 0, stdout: JSON.stringify({ path: "notes/launch.md", title: "Launch plan", url: "https://github.com/example/notes/blob/main/notes/launch.md", updated: notes.length > 1 }), stderr: "" };
    };
    const env = { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": person.user, "slack.sharedBotId": sharedBot, "slack.router": router.router.url.href, "base.startFloorGigabytes": 0 }), HEDGE_ENGINE_DIR: "/opt/fleet-engine", HEDGE_HANDLERS: JSON.stringify({ "slack-capture": captureScript }) };
    const serve = async (reads: number, first?: () => Promise<void>, last?: (log: ReturnType<typeof watchedLog>) => Promise<void>) => {
      const log = watchedLog();
      const minutes: Array<() => void> = [];
      const { deps, stop } = onDeps(home, router, slack.base, log, { env, run, fetch: gateway.fetch, every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}) });
      const running = listen(deps);
      await log.until(ready);
      await first?.();
      for (let minute = 1; minute <= 10; minute++) minutes[0]!();
      await gateway.closed(reads);
      await last?.(log);
      stop.abort();
      await running;
      return log;
    };
    const bot = () => router.slackApi.botCalls.filter((call) => call.method === "reactions.add" || call.method === "reactions.remove").map((call) => `${call.method} ${call.args.name}`);
    const told = router.slackApi.holdBot("chat.postEphemeral");
    await serve(2, async () => {
      await router.slack.send(reaction(parent, "brain", `${base + 1}.000300`));
      await told.callArrived;
      told.release();
    });
    const saved = [notes.length, gateway.reads.length, bot()];
    router.clock.advance(31 * 60_000);
    await serve(3);
    const unchanged = [notes.length, gateway.reads.length];
    thread.push({ user: "U0OTHER", ts: `${base + 60}.000200`, text: "moved to Friday" });
    await serve(4);
    const changed = notes.length;
    router.clock.advance(31 * 60_000);
    const quiet = await serve(5, undefined, (log) => log.until((lines) => lines.some((line) => line.includes("updated notes/launch.md"))));

    const steps = ["reactions.add hourglass_flowing_sand", "reactions.remove hourglass_flowing_sand", "reactions.add white_check_mark"];
    expect(saved).toEqual([1, 2, steps]);
    expect([...unchanged, changed]).toEqual([1, 3, 1]);
    expect([notes.length, gateway.reads.length, bot()]).toEqual([2, 5, steps]);
    expect(notes[1]).toContain("> moved to Friday");
    expect(gateway.reads.map((args) => [args.channel_id, args.message_ts])).toEqual(Array(5).fill(["C1", parent]));
    expect(slack.method("conversations.replies")).toEqual([]);
    expect(quiet.lines.filter((line) => line.includes("updated notes/launch.md"))).toHaveLength(1);
  });
  test("a mark the router does not grant starts nothing and is acked; one Slack does not confirm is acked without a claim", async () => {
    const answered: string[] = [];
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, { type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }, { type: "event", id: "Ev2", team: person.team, event: reaction("100.2").event }].forEach(send);
      if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: false });
      if (frame.type === "ack") answered.push(frame.id);
    });
    const { router: clockRouter, slack } = await rig([
      { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: person.user, ts: "100.2", text: "search is slow" },
    ]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => answered.length === 2);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "claim" || frame.type === "ack").map((frame) => `${frame.type} ${frame.id}`)).toEqual(["claim Ev1", "ack Ev1", "ack Ev2"]);
    expect(launched).toEqual([]);
    expect(log.lines.map((line) => line.replace(/^\S+ /, "")).filter((line) => line.includes("starts nothing"))).toEqual([
      "C1:100.1: starts nothing: the router did not confirm that this connection holds the mark",
      "C1:100.2: starts nothing: Slack does not show the owner's :t3code: there",
    ]);
  });

  test("a mark whose claim is still unanswered when the connection closes starts nothing", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, ...(router.opened() === 1 ? [{ type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }] : [])].forEach(send);
      if (frame.type === "claim") router.closeLast();
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => router.heard.filter((frame) => frame.type === "proof").length === 2);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "claim").map((frame) => frame.id)).toEqual(["Ev1"]);
    expect(launched).toEqual([]);
  });

  test("a claim the router could not record starts nothing and is not acked, so the hub connects again and starts the mark the router hands over again once", async () => {
    let claims = 0;
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true }, { type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }].forEach(send);
      if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: ++claims > 1, ...(claims === 1 ? { retryable: true } : {}) });
      if (frame.type === "write") send({ type: "written", requestId: frame.requestId, ok: true });
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => router.heard.some((frame) => frame.type === "ack"));
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "claim" || frame.type === "ack").map((frame) => `${frame.type} ${frame.id}`)).toEqual(["claim Ev1", "claim Ev1", "ack Ev1"]);
    expect(router.opened()).toBe(2);
    expect(launched).toHaveLength(1);
  });

  test("a mark on a connection whose pairing changed before its claim is neither claimed nor acked, and the new pairing connects at once and starts it", async () => {
    const event = { type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event };
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, ...(router.opened() === 2 ? [event] : [])].forEach(send);
      if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: true });
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await log.until(ready);
    const { credential } = await scriptedPairing(home, router.router);
    router.sendLast(event);
    await router.until(() => router.heard.some((frame) => frame.type === "ack"));
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => ["hello", "claim", "ack"].includes(frame.type)).map((frame) => (frame.type === "hello" ? `hello ${frame.credential === credential ? "new" : "old"}` : `${frame.type} ${frame.id}`))).toEqual(["hello old", "hello new", "claim Ev1", "ack Ev1"]);
    expect(launched).toHaveLength(1);
  });

  test("a mark whose claim the router granted while this hub was paired again still starts once and is acked, then the old connection closes and the new pairing takes the next mark, a follow-up in the same Slack thread", async () => {
    const home = temp.make("home-");
    const events = { Ev1: reaction("100.1").event, Ev2: reaction("100.2").event };
    const event = (id: keyof typeof events) => ({ type: "event", id, team: person.team, event: events[id] });
    let claims = 0;
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, event(router.opened() === 1 ? "Ev1" : "Ev2")].forEach(send);
      if (frame.type === "claim" && ++claims === 1) void scriptedPairing(home, router.router).then(() => send({ type: "claimed", id: frame.id, granted: true }));
      else if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: true });
    });
    const { router: clockRouter, slack } = await rig([
      { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: person.user, ts: "100.2", text: "search is slow", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => router.heard.filter((frame) => frame.type === "ack").length === 2);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => ["hello", "claim", "ack"].includes(frame.type)).map((frame) => (frame.type === "hello" ? "hello" : `${frame.type} ${frame.id}`))).toEqual(["hello", "claim Ev1", "ack Ev1", "hello", "claim Ev2", "ack Ev2"]);
    expect(launched).toHaveLength(1);
    expect(log.lines.filter((line) => line.includes("C1:100.2:message: send failed: T3 is not running on this machine"))).toHaveLength(1);
  });

  test("a claim in flight when the minute finds a new pairing still starts the mark once the router grants it, while the old connection takes no new claim and then closes", async () => {
    const home = temp.make("home-");
    const events = { Ev1: reaction("100.1").event, Ev2: reaction("100.2").event };
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, ...(router.opened() === 1 ? [{ type: "event", id: "Ev1", team: person.team, event: events.Ev1 }] : [])].forEach(send);
    });
    const { router: clockRouter, slack } = await rig([
      { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: person.user, ts: "100.2", text: "search is slow", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const minutes: Array<() => void> = [];
    const settling: number[] = [];
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log, {
      every: (work, ms) => (ms === 60_000 && minutes.push(work), () => {}),
      sleep: (ms) => (ms === claimSettleMs ? (settling.push(ms), new Promise<void>(() => {})) : Promise.resolve()),
    });
    const running = listen(deps);
    await router.until(() => router.heard.some((frame) => frame.type === "claim"));
    await scriptedPairing(home, router.router);
    minutes[0]!();
    await log.until((lines) => lines.some((line) => line.includes("the pairing with the shared Slack app changed")));
    router.sendLast({ type: "event", id: "Ev2", team: person.team, event: events.Ev2 });
    router.sendLast({ type: "claimed", id: "Ev1", granted: true });
    await router.until(() => router.opened() === 2 && router.heard.filter((frame) => frame.type === "proof").length === 2);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "claim" || frame.type === "ack").map((frame) => `${frame.type} ${frame.id}`)).toEqual(["claim Ev1", "ack Ev1"]);
    expect([launched.length, settling]).toEqual([1, [claimSettleMs]]);
  });

  test("a claim in flight does not hold the service when it stops: it ends at once and starts nothing", async () => {
    const home = temp.make("home-");
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, { type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }].forEach(send);
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const settling: number[] = [];
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log, { sleep: (ms) => (ms === claimSettleMs ? (settling.push(ms), new Promise<void>(() => {})) : Promise.resolve()) });
    const running = listen(deps);
    await router.until(() => router.heard.some((frame) => frame.type === "claim"));
    stop.abort();
    await running;

    expect([launched, settling]).toEqual([[], []]);
  });

  for (const outcome of ["ignored", "unconfirmed", "denied"] as const) {
    test(`a mark that is ${outcome} on a connection whose pairing changed is not acked, and the old connection closes so the router hands it to the new one`, async () => {
      const home = temp.make("home-");
      const event = { type: "event", id: "Ev1", team: person.team, event: outcome === "ignored" ? { ...reaction("100.1").event, user: "U0OTHER000" } : reaction(outcome === "unconfirmed" ? "100.2" : "100.1").event };
      const router = scripted((frame, send) => {
        if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
        if (frame.type === "proof") send({ type: "ready", claims: true });
        if (frame.type === "claim") void scriptedPairing(home, router.router).then(() => send({ type: "claimed", id: frame.id, granted: false }));
      });
      const { router: clockRouter, slack } = await rig([
        { user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
        { user: person.user, ts: "100.2", text: "search is slow" },
      ]);
      await scriptedPairing(home, router.router);
      const log = watchedLog();
      const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
      const running = listen(deps);
      await log.until(ready);
      if (outcome !== "denied") await scriptedPairing(home, router.router);
      router.sendLast(event);
      await router.until(() => router.heard.filter((frame) => frame.type === "proof").length === 2);
      stop.abort();
      await running;

      expect(router.heard.filter((frame) => frame.type === "claim" || frame.type === "ack").map((frame) => `${frame.type} ${frame.id}`)).toEqual(outcome === "denied" ? ["claim Ev1"] : []);
      expect(launched).toEqual([]);
      expect(log.lines.filter((line) => line.includes("the old connection takes no more marks"))).toHaveLength(1);
    });
  }

  test("checks the pairing's token with Slack again before it connects again, and stops connecting once Slack refuses the token", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") send({ type: "ready", claims: true });
    });
    const { router: clockRouter, slack } = await rig([]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await log.until(ready);
    slack.failing.set("auth.test", "token_revoked");
    router.closeLast();
    await log.until((lines) => lines.some((line) => line.includes("Slack did not accept the pairing's token")));
    stop.abort();
    await running;

    expect(router.opened()).toBe(1);
  });

  test("a router that sends no feedback for Hedge still hands its marks to the hub, which says so once and sends it no write", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready", claims: true }, ...(router.opened() === 1 ? [{ type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }] : [])].forEach(send);
      if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: true });
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("C1:100.1:message: started")));
    await router.until(() => router.heard.some((frame) => frame.type === "ack"));
    router.closeLast();
    await log.until((lines) => lines.filter(connectedLine).length === 2);
    stop.abort();
    await running;

    expect(log.lines.map((line) => line.replace(/^\S+ /, "")).filter((line) => line.includes("too old"))).toEqual(["shared Slack app: the router is too old to send Hedge's feedback, so this hub takes its marks without :eyes: or replies until the router is updated"]);
    expect(router.heard.filter((frame) => frame.type === "hello").map((frame) => frame.writes)).toEqual([true, true]);
    expect(router.heard.filter((frame) => frame.type === "write")).toEqual([]);
    expect(log.lines.filter((line) => line.includes("failed"))).toEqual([]);
    expect([launched.length, slack.method("reactions.add").length, slack.method("chat.postEphemeral").length]).toEqual([1, 0, 0]);
  });

  test("a router whose ready does not offer claims gets one connection and no claim, and the hub says the router needs an update", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready" }, { type: "event", id: "Ev1", team: person.team, event: reaction("100.1").event }].forEach(send);
    });
    const { router: clockRouter, slack } = await rig([{ user: person.user, ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop, launched } = onDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("too old")));
    stop.abort();
    await running;

    expect(log.lines.map((line) => line.replace(/^\S+ /, ""))).toContain("shared Slack app: the router is too old to hand each mark to one hub, so this hub starts nothing from it until the router is updated.");
    expect([router.opened(), router.heard.map((frame) => frame.type)]).toEqual([1, ["hello", "proof"]]);
    expect(launched).toEqual([]);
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
      log: log.print, now: () => 0, every: (work) => (checks.push(work), () => {}), sleep: async () => {}, stop: stop.signal, ...extra,
    };
    return { deps, stop, log, checks, admitted };
  }

  const challenge = (frame: Record<string, any>, send: (frame: unknown) => void) => frame.type === "hello" && send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
  const event = (id: string, team = person.team) => ({ type: "event", id, team, event: reaction(id).event });

  function silentCloses() {
    const Real = globalThis.WebSocket;
    const cut = { closes: 0, terminates: 0 };
    globalThis.WebSocket = class extends Real {
      override close() {
        cut.closes += 1;
      }
      terminate() {
        cut.terminates += 1;
        (Real.prototype as WebSocket & { terminate(): void }).terminate.call(this);
      }
    } as typeof WebSocket;
    stops.push(() => (globalThis.WebSocket = Real));
    return cut;
  }

  async function drainRig() {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
    });
    const cut = silentCloses();
    const drains: Array<{ signal?: AbortSignal; fire: () => void }> = [];
    const halt = new AbortController();
    const sleep = (ms: number, signal?: AbortSignal) => (ms === claimSettleMs ? new Promise<void>((fire) => void drains.push({ signal, fire })) : Promise.resolve());
    const answers: boolean[] = [];
    const { deps, stop } = await followDeps(router.router, { sleep, halt: halt.signal, admit: async (_event, _ended, claim) => void answers.push(await claim()) });
    const following = followRouter(deps);
    await router.until(() => router.heard.some((frame) => frame.type === "claim"));
    return { router, cut, drains, halt, stop, answers, following };
  }

  test("a granted claim during a pairing change is acked before the old connection closes, and a peer that ignores the close is cut off at the drain deadline", async () => {
    const { router, cut, drains, stop, answers, following } = await drainRig();
    stop.abort();
    router.sendLast({ type: "claimed", id: "Ev1", granted: true });
    await router.until(() => router.heard.some((frame) => frame.type === "ack"));
    const beforeDeadline = { ...cut };
    drains[0]!.fire();

    expect(await following).toBe("stopped");
    expect([answers, beforeDeadline, cut, drains[0]!.signal?.aborted]).toEqual([[true], { closes: 1, terminates: 0 }, { closes: 1, terminates: 1 }, true]);
  });

  test("a service stop during a pairing change's drain cuts the connection off at once and leaves no drain timer armed", async () => {
    const { router, cut, drains, halt, stop, answers, following } = await drainRig();
    stop.abort();
    halt.abort();

    expect(await following).toBe("stopped");
    expect([answers, cut.terminates, drains.map((drain) => drain.signal?.aborted), router.heard.some((frame) => frame.type === "ack")]).toEqual([[false], 1, [true], false]);
  });

  test("acks a mark for another Slack team and neither checks it nor records it", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true }, { ...event("Ev1", "T0000000002"), event: reaction("100.1").event }, { ...event("Ev2"), event: reaction("100.2").event }].forEach(send);
      if (frame.type === "claim") send({ type: "claimed", id: frame.id, granted: true });
    });
    const { slack, router: clockRouter } = await rig([
      { user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] },
      { user: "U0OTHER", ts: "100.2", text: "search is slow", reactions: [{ name: "t3code", users: [person.user] }] },
    ]);
    const home = temp.make("home-");
    await scriptedPairing(home, router.router);
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, clockRouter, slack.base, log);
    const running = listen(deps);
    await router.until(() => router.heard.filter((frame) => frame.type === "ack").length === 2);
    await log.until(started);
    stop.abort();
    await running;

    expect(router.heard.filter((frame) => frame.type === "ack").map((frame) => frame.id)).toEqual(["Ev1", "Ev2"]);
    expect(slack.method("reactions.get").map((call) => call.args.timestamp)[0]).toBe("100.2");
    expect(log.lines.filter((line) => line.includes(": started ")).map((line) => line.replace(/^\S+ /, ""))).toEqual([expect.stringContaining("100.2")]);
  });

  test("a write waits for the router's answer to its own request, takes the router's permissions in stride, and counts as maybe shown when no answer comes within 18 seconds or the connection closes", async () => {
    const writes: Array<Record<string, any>> = [];
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") writes.push(frame);
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const before = await link.write("Ev0", { action: "react", emoji: "eyes" });
    const following = followRouter(deps);
    await log.until(connected);
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());

    let settled = false;
    const lost = link.write("Ev1", { action: "react", emoji: "eyes" }).finally(() => void (settled = true));
    const refused = link.write("Ev1", { action: "ephemeral", parts: [{ text: "Started" }] });
    await router.until(() => writes.length === 2);
    router.sendLast({ type: "written", requestId: "another-request", ok: true });
    router.sendLast({ type: "written", requestId: writes[1]!.requestId, ok: false, code: "denied", message: "the mark expired" });
    const answered = await refused;
    jest.advanceTimersByTime(17_999);
    await Promise.resolve();
    const waitedJustUnder = !settled;
    jest.advanceTimersByTime(1);
    const timedOut = await lost;
    const closing = link.write("Ev1", { action: "unreact", emoji: "eyes" });
    await router.until(() => writes.length === 3);
    router.closeLast();
    const closed = await closing;
    stop.abort();
    await following;

    expect(before).toEqual({ ok: false, code: "unavailable", message: "the hub is not connected to the router" });
    expect(writes.map(({ requestId, ...rest }) => (expect(requestId).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/), rest))).toEqual([
      { type: "write", id: "Ev1", action: "react", emoji: "eyes" },
      { type: "write", id: "Ev1", action: "ephemeral", parts: [{ text: "Started" }] },
      { type: "write", id: "Ev1", action: "unreact", emoji: "eyes" },
    ]);
    expect(new Set(writes.map((one) => one.requestId)).size).toBe(3);
    expect(answered).toEqual({ ok: false, code: "denied" });
    expect([waitedJustUnder, timedOut, closed]).toEqual([true, { ok: false, code: "unavailable", unknown: true }, { ok: false, code: "unavailable", unknown: true }]);
    expect(log.lines.filter((line) => line.includes("out of order"))).toEqual([]);
  });

  test("a write the router answers as both posted and unknown counts as maybe shown", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") send({ type: "ready", claims: true, writes: true });
      if (frame.type === "write") send({ type: "written", requestId: frame.requestId, ok: true, unknown: true });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);

    const written = await link.write("Ev1", { action: "react", emoji: "eyes" });
    stop.abort();
    await following;

    expect(written).toEqual({ ok: false, code: "unavailable", unknown: true });
  });

  test("drops an event that names no Slack team without acking it", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true }, { type: "event", id: "Ev1", event: reaction("100.1").event }].forEach(send);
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
      if (frame.type === "proof") [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
    });
    const time = fakeTime();
    longestBackoff();
    const { deps, stop } = await followDeps(router.router, { sleep: time.sleep, admit: async () => Promise.reject(new Error("Slack failed")) });
    const made = countedSockets();
    const following = followRouter(deps);
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      await time.sleeping();
      time.advance(wait - 1);
      await Bun.sleep(0);
      expect([made(), router.opened()]).toEqual([index + 1, index + 1]);
      time.advance(1);
      await router.until(() => router.opened() === index + 2);
    }
    stop.abort();

    expect(await following).toBe("stopped");
  });

  test("waits longer before each new connection while each one closes right after ready, and starts again at 1 second after one stayed ready for 30 seconds", async () => {
    let readyLater = () => {};
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type !== "proof") return;
      if (router.opened() > 3) return void (readyLater = () => send({ type: "ready", claims: true }));
      send({ type: "ready", claims: true });
      router.closeLast();
    });
    const time = fakeTime();
    longestBackoff();
    const { deps, stop, log } = await followDeps(router.router, { now: time.now, every: time.every, sleep: time.sleep });
    const made = countedSockets();
    const following = followRouter(deps);
    for (const [index, wait] of [1_000, 2_000, 4_000].entries()) {
      await time.sleeping();
      expect(log.lines.filter(connectedLine)).toHaveLength(index + 1);
      time.advance(wait - 1);
      await Bun.sleep(0);
      expect([made(), router.opened()]).toEqual([index + 1, index + 1]);
      time.advance(1);
      await router.until(() => router.opened() === index + 2);
    }
    await router.until(() => router.heard.filter((frame) => frame.type === "proof").length === 4);
    time.advance(5_000);
    readyLater();
    await log.until((lines) => lines.filter(connectedLine).length === 4);
    time.advance(35_000);
    router.closeLast();
    await time.sleeping();
    time.advance(999);
    await Bun.sleep(0);
    expect([made(), router.opened()]).toEqual([4, 4]);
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
        if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true }, event("Ev0")].forEach(send);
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
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true }, event("Ev0")].forEach(send);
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
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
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

  test.each([
    ["an older router, which names neither on ready, refuses both before it sends a frame and keeps the connection", {}, false],
    ["a router that names both on ready takes both, in the frames the router reads", { agentReactions: true, status: true }, true],
    ["a router that names only reactions takes no status", { agentReactions: true }, false],
  ])("reactions and status messages from T3 threads: %s", async (_, flags, takes) => {
    const writes: Array<Record<string, any>> = [];
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, ...flags }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") writes.push(frame), send({ type: "written", requestId: frame.requestId, ok: true });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);
    const statusWrite = { action: "status", statusKey: "a".repeat(32), text: "Found the cause\tin checkout", link: { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Fix checkout" } } as const;

    const reacted = await link.write("Ev1", { action: "agent-react", emoji: "rocket" });
    const status = await link.write("Ev1", statusWrite);
    const posted = await link.write("Ev1", { action: "post", text: "hi" });
    const opened = router.opened();
    const abilities = link.abilities();
    stop.abort();
    await following;

    const tooOld = (what: string) => ({ ok: false as const, code: "unavailable" as const, message: `the router is too old to take ${what}, so Hedge sent nothing; its operator must update it` });
    const reactions = "agentReactions" in flags;
    expect([reacted, status, posted, opened]).toEqual([reactions ? { ok: true } : tooOld("reactions from T3 threads"), takes ? { ok: true } : tooOld("status messages"), { ok: true }, 1]);
    expect(abilities).toEqual({ agentReactions: reactions, status: takes });
    expect(writes.map(({ requestId, ...rest }) => rest)).toEqual([
      ...(reactions ? [{ type: "write", id: "Ev1", action: "agent-react", emoji: "rocket" }] : []),
      ...(takes ? [{ type: "write", id: "Ev1", ...statusWrite }] : []),
      { type: "write", id: "Ev1", action: "post", text: "hi" },
    ]);
    expect(writes.map((frame) => parseHubFrame(JSON.stringify(frame)))).toEqual(writes.map(({ type, requestId, id, ...write }) => ({ type, requestId, id, write })) as never);
    expect(log.lines.filter((line) => line.includes("connecting again"))).toEqual([]);
  });

  test.each([
    ["a router that names threadMute on ready takes unmute and the Mute button", { threadMute: true }, true],
    ["an older router, which does not name threadMute, gets no unmute frame and the ephemeral reply without its Mute button", {}, false],
  ])("thread mute: %s", async (_, flags, mutes) => {
    const writes: Array<Record<string, any>> = [];
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, agentReactions: true, status: true, ...flags }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") writes.push(frame), send({ type: "written", requestId: frame.requestId, ok: true });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);

    const unmuted = await link.write("Ev1", { action: "unmute", unmuteKey: "b".repeat(32) });
    const told = await link.write("Ev1", { action: "ephemeral", parts: [{ text: "Started" }], muteButton: true });
    const threadMute = link.threadMute();
    stop.abort();
    await following;

    const hello = router.heard.find((frame) => frame.type === "hello");
    expect([hello?.writes, hello?.threadMute]).toEqual([true, true]);
    expect([unmuted, told, threadMute, link.threadMute()]).toEqual([mutes ? { ok: true } : { ok: false, code: "denied", message: "the router does not support unmuting threads yet" }, { ok: true }, mutes, false]);
    expect(writes.map(({ requestId, ...rest }) => rest)).toEqual([
      ...(mutes ? [{ type: "write", id: "Ev1", action: "unmute", unmuteKey: "b".repeat(32) }] : []),
      { type: "write", id: "Ev1", action: "ephemeral", parts: [{ text: "Started" }], ...(mutes ? { muteButton: true } : {}) },
    ]);
  });

  const ts = "1700000100.000200";
  const link = { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Fix checkout" };

  test.each([
    ["a router that names replyEdit and broadcast on ready takes edits, channel replies and the Allow channel posts button, and its ts comes back", { threadMute: true, replyEdit: true, broadcast: true }],
    ["a router that names broadcast but not threadMute gets the Allow channel posts button without the Mute button", { replyEdit: true, broadcast: true }],
    ["a router that names threadMute but not replyEdit or broadcast gets the Mute button and refusals for the rest", { threadMute: true }],
    ["an older router, which names none of them, gets neither button, no edit and no channel reply, and no ts", {}],
  ] as Array<[string, { threadMute?: true; replyEdit?: true; broadcast?: true }]>)("reply edit and channel posts: %s", async (_, flags) => {
    const writes: Array<Record<string, any>> = [];
    const answers: Record<string, Record<string, unknown>> = { edit: { ok: true, ts }, post: { ok: true, ts }, ephemeral: { ok: true } };
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, agentReactions: true, status: true, ...flags }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") writes.push(frame), send({ type: "written", requestId: frame.requestId, ...answers[frame.action] });
    });
    const routerLinkUnderTest = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link: routerLinkUnderTest });
    const following = followRouter(deps);
    await log.until(connected);

    const editedReply = await routerLinkUnderTest.write("Ev1", { action: "edit", ts, text: "Fixed", link });
    const channelReply = await routerLinkUnderTest.write("Ev1", { action: "post", text: "To the channel", broadcast: true });
    const threadReply = await routerLinkUnderTest.write("Ev1", { action: "post", text: "Thread only" });
    const startedBoth = await routerLinkUnderTest.write("Ev1", { action: "ephemeral", parts: [{ text: "Started" }], muteButton: true, broadcastButton: true });
    const startedMute = await routerLinkUnderTest.write("Ev1", { action: "ephemeral", parts: [{ text: "Started" }], muteButton: true });
    const features = [routerLinkUnderTest.threadMute(), routerLinkUnderTest.replyEdit(), routerLinkUnderTest.broadcast()];
    stop.abort();
    await following;

    const hello = router.heard.find((frame) => frame.type === "hello");
    const [mutes, edits, broadcasts] = [flags.threadMute === true, flags.replyEdit === true, flags.broadcast === true];
    expect([hello?.writes, hello?.threadMute, hello?.replyEdit, hello?.broadcast]).toEqual([true, true, true, true]);
    expect(features).toEqual([mutes, edits, broadcasts]);
    expect([routerLinkUnderTest.threadMute(), routerLinkUnderTest.replyEdit(), routerLinkUnderTest.broadcast()]).toEqual([false, false, false]);
    expect([editedReply, channelReply, threadReply, startedBoth, startedMute]).toEqual([
      edits ? { ok: true, ts } : { ok: false, code: "denied", message: "the router does not support editing replies yet" },
      broadcasts ? { ok: true, ts } : { ok: false, code: "denied", message: "the router does not support channel posts yet" },
      edits ? { ok: true, ts } : { ok: true },
      broadcasts ? { ok: true } : { ok: false, code: "denied", message: "the router does not support channel posts yet" },
      { ok: true },
    ]);
    expect(writes.map(({ requestId, ...rest }) => rest)).toEqual([
      ...(edits ? [{ type: "write", id: "Ev1", action: "edit", ts, text: "Fixed", link }] : []),
      ...(broadcasts ? [{ type: "write", id: "Ev1", action: "post", text: "To the channel", broadcast: true }] : []),
      { type: "write", id: "Ev1", action: "post", text: "Thread only" },
      ...(broadcasts ? [{ type: "write", id: "Ev1", action: "ephemeral", parts: [{ text: "Started" }], ...(mutes ? { muteButton: true } : {}), broadcastButton: true }] : []),
      { type: "write", id: "Ev1", action: "ephemeral", parts: [{ text: "Started" }], ...(mutes ? { muteButton: true } : {}) },
    ]);
    expect(writes.map((frame) => parseHubFrame(JSON.stringify(frame)))).toEqual(writes.map(({ type, requestId, id, ...write }) => ({ type, requestId, id, write })) as never);
  });

  test("the hub keeps known router refusal messages and drops unrecognized text", async () => {
    const replies = [
      { ok: false, code: "denied", message: "channel posts are not allowed for this thread" },
      { ok: false, code: "rate_limited", message: "the router allows at most 120 reply edits per Slack mark" },
      { ok: false, code: "denied", message: "unrecognized router text with secret-value" },
    ];
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, replyEdit: true, broadcast: true }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") send({ type: "written", requestId: frame.requestId, ...replies.shift() });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);

    const results = [
      await link.write("Ev1", { action: "post", text: "a", broadcast: true }),
      await link.write("Ev1", { action: "edit", ts, text: "b" }),
      await link.write("Ev1", { action: "post", text: "c" }),
    ];
    stop.abort();
    await following;

    expect(results).toEqual([
      { ok: false, code: "denied", message: "channel posts are not allowed for this thread" },
      { ok: false, code: "rate_limited", message: "the router allows at most 120 reply edits per Slack mark" },
      { ok: false, code: "denied" },
    ]);
  });

  test("the hub keeps the router's per-person status limit, its capped Slack wait and its mention cap as they arrive over the socket", async () => {
    const replies = [
      { ok: false, code: "rate_limited", message: "the router allows at most 12 status edits per minute per person" },
      { ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 120 seconds before retrying" },
      { ok: false, code: "rate_limited", message: "the router allows at most 10 people mentioned per Slack mark" },
    ];
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, status: true }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") send({ type: "written", requestId: frame.requestId, ...replies.shift() });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);

    const results = [await link.write("Ev1", { action: "status", statusKey: "0".repeat(32), text: "a" }), await link.write("Ev1", { action: "post", text: "b" }), await link.write("Ev1", { action: "post", text: "c <@U0000000002>" })];
    stop.abort();
    await following;

    expect(results).toEqual([
      { ok: false, code: "rate_limited", message: "the router allows at most 12 status edits per minute per person" },
      { ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 120 seconds before retrying" },
      { ok: false, code: "rate_limited", message: "the router allows at most 10 people mentioned per Slack mark" },
    ]);
  });

  test.each([
    ["a ts with too few digits after the point", "1700000100.2"],
    ["a ts that is a number", 1700000100.0002],
    ["a ts with words in it", "1700000100.000200 extra"],
  ])("the hub drops %s from a written answer", async (_, odd) => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true, writes: true, replyEdit: true }, { type: "permissions", permissions: { visibleReplies: true } }].forEach(send);
      if (frame.type === "write") send({ type: "written", requestId: frame.requestId, ok: true, ts: odd });
    });
    const routerLinkUnderTest = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link: routerLinkUnderTest });
    const following = followRouter(deps);
    await log.until(connected);

    const written = await routerLinkUnderTest.write("Ev1", { action: "edit", ts, text: "Fixed" });
    stop.abort();
    await following;

    expect(written).toEqual({ ok: true });
  });

  test("a router that names threadMute on ready, on a connection that agreed no writes, gets no thread mute", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") send({ type: "ready", claims: true, threadMute: true });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);
    const threadMute = link.threadMute();
    stop.abort();
    await following;

    expect(threadMute).toBe(false);
  });

  test("a router that names reactions and status messages on ready, on a connection that agreed no writes, gets neither", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") send({ type: "ready", claims: true, agentReactions: true, status: true });
    });
    const link = routerLink();
    const { deps, stop, log } = await followDeps(router.router, { link });
    const following = followRouter(deps);
    await log.until(connected);
    const abilities = link.abilities();
    stop.abort();
    await following;

    expect(abilities).toEqual({ agentReactions: false, status: false });
  });

  test.each([
    ["Hedge cannot read", { writes: true }, { visibleReplies: "yes" }],
    ["with a field Hedge does not know", { writes: true }, { visibleReplies: true, postsAs: "anyone" }],
    ["on a connection that agreed no writes", {}, { visibleReplies: true }],
  ])("drops a router whose permissions frame comes %s", async (_, ready, permissions) => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true, ...ready }, { type: "permissions", permissions }].forEach(send);
    });
    const { deps, stop, log } = await followDeps(router.router, { link: routerLink() });
    const following = followRouter(deps);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(log.lines).toContain("shared Slack app: the router answered out of order; connecting again");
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
      if (frame.type === "proof" && router.opened() === 1) [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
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
      if (frame.type === "hello") [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
    });
    const { deps, stop, log, admitted } = await followDeps(router.router);
    const following = followRouter(deps);
    await router.until(() => router.opened() === 2);
    stop.abort();
    await following;

    expect(admitted).toEqual([]);
    expect(log.lines.slice(0, 2)).toEqual(["shared Slack app: the router answered out of order; connecting again", `shared Slack app: could not connect to the router at ${router.router}; trying again`]);
  });

  test("stops at once when the service stops while a mark's check hangs, so the service can start again without waiting for the check", async () => {
    const router = scripted((frame, send) => {
      challenge(frame, send);
      if (frame.type === "proof") [{ type: "ready", claims: true }, event("Ev1")].forEach(send);
    });
    const time = fakeTime();
    let checking = () => {};
    const checked = new Promise<void>((resolve) => (checking = resolve));
    const { deps, stop } = await followDeps(router.router, { now: time.now, every: time.every, admit: () => (checking(), new Promise(() => {})) });
    const following = followRouter(deps);
    await checked;
    stop.abort();

    expect(await following).toBe("stopped");
    expect(router.heard.filter((frame) => frame.type === "ack")).toEqual([]);
  });

  test("a superseded or re-paired hub ends its connection at once and does not connect again", async () => {
    for (const end of ["superseded", "re-pair"] as const) {
      const router = scripted((frame, send) => {
        challenge(frame, send);
        if (frame.type === "proof") [{ type: "ready", claims: true }, { type: end }].forEach(send);
      });
      const { deps } = await followDeps(router.router);

      expect(await followRouter(deps)).toBe(end);
      expect(router.opened()).toBe(1);
    }
  });
});

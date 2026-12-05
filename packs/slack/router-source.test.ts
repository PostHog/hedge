import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { credentialClaims, issueCredential } from "../../slack-router/credential.ts";
import { reactionAdded } from "../../slack-router/fake-slack.ts";
import { startTestRouter, TestHub } from "../../slack-router/test-hub.ts";
import { toBase64Url } from "../../slack-router/wire.ts";
import { secretStore } from "../../src/runner/context.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { listen, type SlackCommandDeps } from "./lib/command.ts";
import { followRouter, quietLimitMs, type RouterFollow } from "./lib/router-source.ts";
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
  const router = startTestRouter();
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
    print: log.print, readStdin: async () => "", every: () => () => {}, sleep: async () => {}, now: router.clock.now, slackBase, stop: stop.signal, sharedSource: "shadow", ...extra,
  };
  return { deps, launched, stop };
}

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

  test("an event whose check fails for a moment is not acked, comes back after the hub connects again, and is handled once", async () => {
    const { router, slack } = rig([{ user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [person.user] }] }]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    await pairHome(home, router, slack.base, person);
    const log = watchedLog();
    const slept: number[] = [];
    const { deps, stop } = listenDeps(home, router, slack.base, log, { sleep: async (ms) => void (slept.push(ms), slack.failing.delete("reactions.get")) });
    const running = listen(deps);
    await log.until(connected);
    slack.failing.set("reactions.get", "internal_error");

    await router.slack.send(reaction("100.1"));
    await log.until((lines) => lines.some((line) => line.includes("would start")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("would start"))).toHaveLength(1);
    expect(log.lines.filter((line) => line.includes("shared Slack app: reactions.get: internal_error; connecting again"))).toHaveLength(1);
    expect(log.lines.filter(connectedLine)).toHaveLength(2);
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(500);
    expect(slept[0]).toBeLessThanOrEqual(1_000);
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
    const slept: number[] = [];
    const { deps, stop } = listenDeps(home, router, slack.base, log, { sleep: async (ms) => void slept.push(ms) });
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("no longer accepts")));
    stop.abort();
    await running;

    expect(log.lines.filter((line) => line.includes("shared Slack app:")).map((line) => line.replace(/^\S+ /, ""))).toEqual(["shared Slack app: the router no longer accepts this hub's pairing, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again."]);
    expect(slept).toEqual([]);
  });

  test("saves the credential the router renews in place of the old one, keeps the rest of the pairing, and reconnects with it", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    const claims = JSON.parse(Buffer.from(saved.credential.split(".")[0]!, "base64url").toString("utf8"));
    const aging = issueCredential(router.credentialKey, credentialClaims({ team: claims.team, user: claims.user, fingerprint: claims.fingerprint, generation: claims.generation }, router.clock.now() - 61 * 24 * 60 * 60_000));
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, credential: aging }));
    const log = watchedLog();
    const { deps, stop } = listenDeps(home, router, slack.base, log);
    const running = listen(deps);
    await log.until((lines) => lines.some((line) => line.includes("renewed credential")));
    stop.abort();
    await running;

    const renewed = JSON.parse((await secretStore(home, "slack").read("shared"))!);
    expect(renewed.credential).not.toBe(aging);
    expect({ ...renewed, credential: "" }).toEqual({ ...saved, credential: "" });
    const hub = await TestHub.connect(new URL(saved.router), await savedKeys(saved));
    expect(await hub.reconnect(renewed.credential)).toEqual({ type: "ready" });
    await hub.close();
  });

  test("leaves a pairing saved while it ran in place of a renewal, and stops at once so it starts again with it", async () => {
    const { router, slack } = rig([]);
    const home = temp.make("home-");
    await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
    const saved = await pairHome(home, router, slack.base, person);
    const claims = JSON.parse(Buffer.from(saved.credential.split(".")[0]!, "base64url").toString("utf8"));
    await secretStore(home, "slack").write("shared", JSON.stringify({ ...saved, credential: issueCredential(router.credentialKey, credentialClaims({ team: claims.team, user: claims.user, fingerprint: claims.fingerprint, generation: claims.generation }, router.clock.now() - 61 * 24 * 60 * 60_000)) }));
    const log = watchedLog();
    const store = secretStore(home, "slack");
    const newer = `${JSON.stringify({ ...saved, credential: "a-newer-pairing" })}\n`;
    let reads = 0;
    const secrets = { write: store.write, read: async (name: string) => (name === "shared" && ++reads === 2 && (await store.write("shared", newer)), store.read(name)) };
    const { deps } = listenDeps(home, router, slack.base, log, { secrets });
    await listen(deps);

    expect(await secretStore(home, "slack").read("shared")).toBe(newer);
    expect(log.lines.filter((line) => line.includes("Slack app:") || line.includes("changed")).map((line) => line.replace(/^\S+ /, ""))).toEqual([
      `shared Slack app: connected to the shared Slack app at ${router.router.url.origin}`,
      "the pairing with the shared Slack app changed: stopping, so the service starts again with it",
    ]);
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

  test("keeps the own app running and says why when the hub is not paired or the shared app's member ID is not set", async () => {
    const { router, slack } = rig([]);
    for (const [paired, settings, said] of [
      [false, { "slack.sharedBotId": sharedBot }, "slack.sharedSource is shadow, but this hub is not paired with it: run hedge slack-trigger pair on this hub, so the shared Slack app passes no marks to this hub"],
      [true, {}, "slack.sharedSource is shadow, but slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>, so the shared Slack app passes no marks to this hub"],
    ] as const) {
      const home = temp.make("home-");
      await secretStore(home, "slack").write("app", JSON.stringify(ownApp));
      if (paired) await pairHome(home, router, slack.base, person);
      const log = watchedLog();
      const { deps, stop } = listenDeps(home, router, slack.base, log, { env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": person.user, ...settings }) } });
      const running = listen(deps);
      await log.until((lines) => lines.some((line) => line.endsWith(" connected")));
      stop.abort();
      await running;

      expect(log.lines.filter((line) => line.includes("sharedSource")).map((line) => line.replace(/^\S+ /, ""))).toEqual([said]);
    }
  });
});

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
});

describe("the hub's connection to a router that misbehaves", () => {
  function scripted(onFrame: (frame: Record<string, any>, send: (frame: unknown) => void) => void) {
    const heard: Array<Record<string, any>> = [];
    let opened = 0;
    const waiters: Array<() => void> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        open() {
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
    return { router: `http://127.0.0.1:${server.port}`, heard, opened: () => opened, until };
  }

  async function followDeps(router: string, extra: Partial<RouterFollow> = {}) {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const stop = new AbortController();
    const log = watchedLog();
    const checks: Array<() => void> = [];
    const admitted: unknown[] = [];
    const deps: RouterFollow = {
      pairing: { router, team: person.team, credential: "a-credential", signingKey: toBase64Url(await crypto.subtle.exportKey("spki", keys.publicKey)), signingPrivateKey: toBase64Url(await crypto.subtle.exportKey("pkcs8", keys.privateKey)) },
      admit: async (event) => void admitted.push(event),
      renew: async () => {},
      log: log.print, now: () => 0, every: (work) => (checks.push(work), () => {}), sleep: async () => {}, stop: stop.signal, ...extra,
    };
    return { deps, stop, log, checks, admitted };
  }

  test("acks an event for another Slack team without handling it", async () => {
    const router = scripted((frame, send) => {
      if (frame.type === "hello") send({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
      if (frame.type === "proof") [{ type: "ready" }, { type: "event", id: "Ev1", team: "T0OTHER", event: { type: "reaction_added" } }].forEach(send);
    });
    const { deps, stop, admitted } = await followDeps(router.router);
    const following = followRouter(deps);
    await router.until(() => router.heard.some((frame) => frame.type === "ack"));
    stop.abort();

    expect(await following).toBe("stopped");
    expect(admitted).toEqual([]);
    expect(router.heard.map((frame) => frame.type)).toEqual(["hello", "proof", "ack"]);
  });

  test("connects again when the router stays quiet for two minutes, and not before", async () => {
    const router = scripted(() => {});
    let now = 0;
    const { deps, stop, log, checks } = await followDeps(router.router, { now: () => now });
    const following = followRouter(deps);
    await router.until(() => router.heard.length === 1);
    now = quietLimitMs - 1;
    checks.at(-1)!();
    expect(log.lines).toEqual([]);
    now = quietLimitMs;
    checks.at(-1)!();
    await router.until(() => router.opened() === 2);
    stop.abort();

    expect(await following).toBe("stopped");
    expect(log.lines).toEqual(["shared Slack app: the router stopped answering; connecting again"]);
  });
});

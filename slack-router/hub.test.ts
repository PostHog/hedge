import { afterEach, describe, expect, test } from "bun:test";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { reactionAdded } from "./fake-slack.ts";
import { proofDeadlineMs } from "./hub-connection.ts";
import { sweepIntervalMs } from "./router.ts";
import { connectPairedHub, createHubKeys, credentialFor, signNonce, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const started: TestRouter[] = [];
const router = async (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const day = 24 * 60 * 60_000;
const from = (address: string) => ({ "x-forwarded-for": address });
const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": Buffer.from("sixteen byte key").toString("base64") };
const hubStatus = (one: TestRouter, address?: string) => fetch(new URL("/hub", one.router.url), { headers: { ...upgrade, ...(address ? from(address) : {}) } });
const person = { team: "T0000000001", user: "U0000000001" };

describe("a hub reconnects with its credential", () => {
  test("a valid credential and a proved challenge get ready", async () => {
    const { first } = await connectPairedHub(await router(), person);
    expect(first).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("an expired credential gets re-pair and the socket closes", async () => {
    const one = await router();
    const keys = await createHubKeys();
    const credential = issueCredential(one.credentialKey, credentialClaims({ ...person, fingerprint: fingerprintOf(keys.signingKey), generation: 1 }, one.clock.now()));
    one.clock.advance(90 * day);
    const hub = await TestHub.connect(one.router.url, keys);
    hub.send({ type: "hello", credential, signingKey: keys.signingKey });
    expect(await hub.next()).toEqual({ type: "re-pair" });
    expect((await hub.closed).code).toBe(1000);
  });

  test("a credential the router did not sign gets re-pair", async () => {
    const one = await router();
    const keys = await createHubKeys();
    const forged = issueCredential("another-key-of-enough-length", credentialClaims({ ...person, fingerprint: fingerprintOf(keys.signingKey), generation: 1 }, one.clock.now()));
    const hub = await TestHub.connect(one.router.url, keys);
    hub.send({ type: "hello", credential: forged, signingKey: keys.signingKey });
    expect(await hub.next()).toEqual({ type: "re-pair" });
  });

  test("a credential presented with another signing key gets re-pair", async () => {
    const one = await router();
    const { credential } = await connectPairedHub(one, person);
    const thief = await TestHub.connect(one.router.url);
    thief.send({ type: "hello", credential, signingKey: thief.keys.signingKey });
    expect(await thief.next()).toEqual({ type: "re-pair" });
  });

  test("a proof signed by another key closes the socket without ready", async () => {
    const one = await router();
    const { hub: owner, credential } = await connectPairedHub(one, person);
    const thief = await TestHub.connect(one.router.url, { ...(await createHubKeys()), signingKey: owner.keys.signingKey });
    thief.send({ type: "hello", credential, signingKey: owner.keys.signingKey });
    await thief.prove();
    expect(thief.next()).rejects.toThrow("1008");
    expect((await thief.closed).code).toBe(1008);
  });

  test("a frame before the proof closes the socket", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "ack", id: "Ev000000001" });
    expect((await hub.closed).code).toBe(1008);
  });

  test("a proof that arrives after its ten seconds is refused, even before the sweep runs", async () => {
    const one = await router();
    const { credential, hub: owner } = await connectPairedHub(one, person);
    await owner.close();
    one.clock.advance(30_000);
    const late = await TestHub.connect(one.router.url, owner.keys);
    late.send({ type: "hello", credential, signingKey: owner.keys.signingKey });
    const challenge = await late.nextOf("challenge");
    one.clock.advance(proofDeadlineMs);
    late.send({ type: "proof", signature: await signNonce(owner.keys, challenge.nonce) });
    expect(late.next()).rejects.toThrow("1008");
    expect((await late.closed).code).toBe(1008);
  });

  test("a credential that expires between hello and proof gets re-pair", async () => {
    const one = await router();
    const keys = await createHubKeys();
    const credential = issueCredential(one.credentialKey, credentialClaims({ ...person, fingerprint: fingerprintOf(keys.signingKey), generation: 1 }, one.clock.now()));
    one.clock.advance(90 * day - 5_000);
    const hub = await TestHub.connect(one.router.url, keys);
    hub.send({ type: "hello", credential, signingKey: keys.signingKey });
    const challenge = await hub.nextOf("challenge");
    one.clock.advance(6_000);
    hub.send({ type: "proof", signature: await signNonce(keys, challenge.nonce) });
    expect(await hub.next()).toEqual({ type: "re-pair" });
    expect((await hub.closed).code).toBe(1000);
  });

  test("past 100 unproven sockets the router refuses another", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const pending = await Promise.all(Array.from({ length: 100 }, (_, index) => TestHub.connect(one.router.url, undefined, from(`203.0.113.${Math.floor(index / 5)}`))));
    expect((await hubStatus(one, "198.51.100.1")).status).toBe(503);
    await pending[0]?.close();
    const after = await TestHub.connect(one.router.url, undefined, from("198.51.100.1"));
    await Promise.all([after, ...pending].map((hub) => hub.close()));
  });

  test("one source holds at most 5 unproven sockets, while another source and a paired hub still get in", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const held = await Promise.all(Array.from({ length: 5 }, () => TestHub.connect(one.router.url, undefined, from("203.0.113.10"))));
    expect((await hubStatus(one, "203.0.113.10")).status).toBe(503);
    expect((await hubStatus(one, "203.0.113.11")).status).toBe(101);
    const { first } = await connectPairedHub(one, person);
    expect(first).toEqual({ type: "ready", claims: true, writes: true });
    await held[0]?.close();
    const after = await TestHub.connect(one.router.url, undefined, from("203.0.113.10"));
    await Promise.all([after, ...held].map((hub) => hub.close()));
  });

  test("a proved socket no longer counts toward its source's 5 unproven sockets", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const hubs: TestHub[] = [];
    for (let index = 0; index < 5; index += 1) {
      const hub = await TestHub.connect(one.router.url, undefined, from("203.0.113.10"));
      expect((await hub.reconnect(credentialFor(one, { ...person, user: `U00000000${10 + index}` }, hub.keys))).type).toBe("ready");
      hubs.push(hub);
    }
    const sixth = await TestHub.connect(one.router.url, undefined, from("203.0.113.10"));
    await Promise.all([sixth, ...hubs].map((hub) => hub.close()));
  });

  test("a handshake past its ten seconds gets no challenge, even before the sweep runs", async () => {
    const one = await router();
    one.clock.advance(1_000);
    const { credential, hub: owner } = await connectPairedHub(one, person);
    await owner.close();
    const late = await TestHub.connect(one.router.url, owner.keys);
    one.clock.advance(proofDeadlineMs);
    late.send({ type: "hello", credential, signingKey: owner.keys.signingKey });
    expect(late.next()).rejects.toThrow("1008");
    expect((await late.closed).code).toBe(1008);
  });

  test("a handshake past its ten seconds frees its slot for a new socket, even before the sweep runs", async () => {
    const one = await router();
    one.clock.advance(1_000);
    const pending = await Promise.all(Array.from({ length: 5 }, () => TestHub.connect(one.router.url)));
    expect((await hubStatus(one)).status).toBe(503);
    one.clock.advance(proofDeadlineMs);
    const fresh = await TestHub.connect(one.router.url);
    await Promise.all([fresh, ...pending].map((hub) => hub.close()));
  });

  test("a socket that does not prove itself within ten seconds is closed at the next sweep", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    one.clock.advance(sweepIntervalMs);
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("newest pairing wins", () => {
  test("a newer generation supersedes the connected hub, which cannot resume", async () => {
    const one = await router();
    const old = await connectPairedHub(one, { ...person, generation: 1 });
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(newer.first).toEqual({ type: "ready", claims: true, writes: true });
    expect(await old.hub.next()).toEqual({ type: "superseded" });
    expect((await old.hub.closed).code).toBe(1000);
    const retry = await TestHub.connect(one.router.url, old.hub.keys);
    expect(await retry.reconnect(old.credential)).toEqual({ type: "superseded" });
    expect((await retry.closed).code).toBe(1000);
  });

  test("a reconnect of the same generation replaces its old socket without superseding it", async () => {
    const one = await router();
    const first = await connectPairedHub(one, person);
    const second = await TestHub.connect(one.router.url, first.hub.keys);
    expect(await second.reconnect(first.credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect((await first.hub.closed).code).toBe(4000);
    const envelope = reactionAdded(person.team, person.user);
    await one.slack.send(envelope);
    expect(await second.next()).toMatchObject({ type: "event", id: envelope.event_id });
  });
});

describe("credential renewal", () => {
  test("a reconnect inside the last 30 days gets ready, then a renewed credential of the same generation", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, { ...person, generation: 1 });
    await hub.close();
    one.clock.advance(61 * day);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const { credential: renewed } = await again.nextOf("renewed");
    await again.close();
    one.clock.advance(50 * day);
    const later = await TestHub.connect(one.router.url, hub.keys);
    expect(await later.reconnect(renewed)).toEqual({ type: "ready", claims: true, writes: true });
    await connectPairedHub(one, { ...person, generation: 2 });
    expect(await later.next()).toEqual({ type: "superseded" });
  });

  test("a live hub gets its renewal once its credential enters the last 30 days", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    one.clock.advance(59 * day);
    one.clock.advance(day);
    const envelope = reactionAdded(person.team, person.user);
    await one.slack.send(envelope);
    expect((await hub.next()).type).toBe("renewed");
    expect(await hub.next()).toMatchObject({ type: "event", id: envelope.event_id });
  });

  test("a fresh credential gets no renewal on reconnect", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(59 * day);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const envelope = reactionAdded(person.team, person.user);
    await one.slack.send(envelope);
    expect(await again.next()).toMatchObject({ type: "event", id: envelope.event_id });
  });
});

describe("the buffer per person", () => {
  test("a buffer of large events keeps the newest 2 MiB, and the hub gets them all without being closed", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    const large = Array.from({ length: 200 }, () => reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: "é".repeat(20_000), ts: "1700000000.000300", channel: "C0000000001" } }));
    for (const envelope of large) await one.slack.send(envelope);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const live = reactionAdded(person.team, person.user);
    await one.slack.send(live);
    const replayed: string[] = [];
    for (let frame = await again.nextOf("event"); frame.id !== live.event_id; frame = await again.nextOf("event")) {
      replayed.push(frame.id);
      again.ack(frame.id);
    }
    expect(replayed.length).toBe(52);
    expect(replayed).toEqual(large.slice(-52).map((envelope) => envelope.event_id));
  });

  test("an unacked event replays after reconnect, after ready and before newer events", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    const first = reactionAdded(person.team, person.user);
    const second = reactionAdded(person.team, person.user);
    await one.slack.send(first);
    await one.slack.send(second);
    await hub.next();
    await hub.next();
    hub.ack(first.event_id);
    await hub.close();
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const third = reactionAdded(person.team, person.user);
    await one.slack.send(third);
    expect(await again.next()).toMatchObject({ type: "event", id: second.event_id });
    expect(await again.next()).toMatchObject({ type: "event", id: third.event_id });
  });

  test("events during the ten-minute grace wait for the reconnect, in arrival order", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(9 * 60_000);
    const early = reactionAdded(person.team, person.user);
    const late = reactionAdded(person.team, person.user);
    await one.slack.send(early);
    await one.slack.send(late);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ id: early.event_id });
    expect(await again.next()).toMatchObject({ id: late.event_id });
  });

  test("an event received late in the grace keeps its own ten minutes after the grace ends", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(9 * 60_000);
    const late = reactionAdded(person.team, person.user);
    await one.slack.send(late);
    one.clock.advance(2 * 60_000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ id: late.event_id });
  });

  test("an event after the grace is dropped and never reaches the hub", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(10 * 60_000);
    await one.slack.send(reactionAdded(person.team, person.user));
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const fresh = reactionAdded(person.team, person.user);
    await one.slack.send(fresh);
    expect(await again.next()).toMatchObject({ id: fresh.event_id });
  });

  test("a buffered event older than ten minutes is dropped before replay", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    const stale = reactionAdded(person.team, person.user);
    await one.slack.send(stale);
    await hub.next();
    one.clock.advance(6 * 60_000);
    const recent = reactionAdded(person.team, person.user);
    await one.slack.send(recent);
    await hub.next();
    await hub.close();
    one.clock.advance(5 * 60_000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ id: recent.event_id });
  });

  test("the buffer keeps the newest 200 events", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    const sent = [];
    for (let index = 0; index < 201; index += 1) {
      const envelope = reactionAdded(person.team, person.user);
      sent.push(envelope.event_id);
      await one.slack.send(envelope);
    }
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const replayed = [];
    for (let index = 0; index < 200; index += 1) replayed.push(((await again.next()) as { id: string }).id);
    expect(replayed).toEqual(sent.slice(1));
  });

  test("a replacement generation gets the outstanding events of the one it supersedes", async () => {
    const one = await router();
    const old = await connectPairedHub(one, { ...person, generation: 1 });
    const envelope = reactionAdded(person.team, person.user);
    await one.slack.send(envelope);
    await old.hub.next();
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(newer.first).toEqual({ type: "ready", claims: true, writes: true });
    expect(await newer.hub.next()).toMatchObject({ id: envelope.event_id });
  });
});

describe("keeping a hub's socket alive through proxies that cut idle connections", () => {
  test("the router pings a ready hub every 30 seconds of its clock", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const first = hub.nextPing();
    one.clock.advance(30_000);
    await first;
    const second = hub.nextPing();
    one.clock.advance(30_000);
    await second;
    expect(hub.pings).toBe(2);
  });

  test("the router pings a hub that waits for its person's sign-in", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    expect((await hub.register("laptop")).type).toBe("registered");
    const ping = hub.nextPing();
    one.clock.advance(30_000);
    await ping;
    expect(hub.pings).toBe(1);
  });
});

describe("a hub claims an event before it starts a thread from it", () => {
  test("the current hub's claim is granted; a newer pairing gets the claimed event replayed until its ack, and is refused its claim", async () => {
    const one = await router();
    const old = await connectPairedHub(one, person);
    const claimed = reactionAdded(person.team, person.user);
    const waiting = reactionAdded(person.team, person.user);
    await one.slack.send(claimed);
    await one.slack.send(waiting);
    await old.hub.nextOf("event");
    await old.hub.nextOf("event");
    old.hub.claim(claimed.event_id);
    expect(await old.hub.next()).toEqual({ type: "claimed", id: claimed.event_id, granted: true });
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(newer.first).toEqual({ type: "ready", claims: true, writes: true });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: claimed.event_id });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: waiting.event_id });
    newer.hub.claim(claimed.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: claimed.event_id, granted: false });
    newer.hub.claim(waiting.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: waiting.event_id, granted: true });
    expect(await old.hub.next()).toEqual({ type: "superseded" });
  });

  test("a hub that connects again gets the unclaimed event again and is granted it on the new connection", async () => {
    const one = await router();
    const first = await connectPairedHub(one, person);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await first.hub.nextOf("event");
    const second = await TestHub.connect(one.router.url, first.hub.keys);
    expect(await second.reconnect(first.credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await second.next()).toMatchObject({ type: "event", id: event.event_id });
    expect((await first.hub.closed).reason).toBe("replaced");
    second.claim(event.event_id);
    expect(await second.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("an event that left the buffer is still granted to the hub that holds the route", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const stale = reactionAdded(person.team, person.user);
    await one.slack.send(stale);
    await hub.nextOf("event");
    one.clock.advance(11 * 60_000);
    hub.claim(stale.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: stale.event_id, granted: true });
  });

  test("a claim before ready closes the connection", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    hub.claim("Ev0000000001");
    expect((await hub.closed).code).toBe(1008);
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL, type Socket } from "bun";
import { reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, createHubKeys, credentialFor as credentialOf, pairThroughSlack, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new Error("TEST_DATABASE_URL must name a Postgres database");
const admin = new SQL(databaseUrl);
const [connected] = await admin`SELECT current_database() AS name`;
if (!String(connected?.name).endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database whose name ends in _test, which these tests empty");
const started: TestRouter[] = [];
const droppers: { stop: () => void }[] = [];
const router = async (start?: number, url = databaseUrl) => {
  const one = await startTestRouter({ databaseUrl: url, start });
  started.push(one);
  return one;
};
const restart = (one: TestRouter) => {
  one.stop();
  return router(one.clock.now());
};
beforeEach(async () => {
  await admin`DROP TABLE IF EXISTS marks, user_settings`;
  await admin`DROP FUNCTION IF EXISTS hold_mark(), refuse_delete(), note_timeout(), refuse_generation_two() CASCADE`;
  await admin`DROP TABLE IF EXISTS timeouts_seen`;
});
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
  for (const dropper of droppers.splice(0)) dropper.stop();
});
afterAll(async () => {
  await admin.close();
});

const person = { team: "T0000000001", user: "U0000000001" };
const day = 24 * 60 * 60_000;
const credentialFor = (one: TestRouter, keys: { signingKey: string }, generation: number) => credentialOf(one, { ...person, generation }, keys);
const holdMarkInserts = async ({ pastCancel = false } = {}) => {
  const hold = pastCancel ? "BEGIN PERFORM pg_advisory_xact_lock(42); EXCEPTION WHEN query_canceled THEN PERFORM pg_advisory_xact_lock(42); END;" : "PERFORM pg_advisory_xact_lock(42);";
  await admin.unsafe(`CREATE FUNCTION hold_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${hold} RETURN NEW; END $$`);
  await admin.unsafe("CREATE TRIGGER hold_mark AFTER INSERT ON marks FOR EACH ROW EXECUTE FUNCTION hold_mark()");
};
const refuseEveryDelete = async () => {
  await admin.unsafe("CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no delete'; END $$");
  await admin.unsafe("CREATE TRIGGER refuse_every_delete BEFORE DELETE ON marks FOR EACH STATEMENT EXECUTE FUNCTION refuse_delete()");
};
const holdingMarkInserts = <T>(run: () => Promise<T>) => lockedRow((sql) => sql`SELECT pg_advisory_xact_lock(42)`, run);
const storedGenerations = async () => (await admin`SELECT min_generation FROM user_settings`).map((row: { min_generation: unknown }) => Number(row.min_generation));

async function lockedRow<T>(statement: (sql: SQL) => Promise<unknown>, run: () => Promise<T>) {
  const holder = await admin.reserve();
  await holder`BEGIN`;
  try {
    await statement(holder);
    return await run();
  } finally {
    await holder`ROLLBACK`;
    holder.release();
  }
}
const lockSettings = (sql: SQL) => sql`SELECT * FROM user_settings FOR UPDATE`;
const storeFailures = (one: TestRouter) => one.logs.map((line) => JSON.parse(line) as { storeFailed: number }).reduce((sum, hour) => sum + hour.storeFailed, 0);

type Leg = { upstream?: Socket<Leg>; queued: Uint8Array[]; replies: Buffer; cut?: "drop" | "hold"; held: Buffer[] };
type Cut = { tag: string; how: "drop" | "hold" };
async function startConnectionDropper() {
  const target = new URL(databaseUrl);
  const loopback = new Map([["127.0.0.1", "127.0.0.1"], ["[::1]", "::1"]]).get(target.hostname);
  if (!loopback) throw new Error("the connection-loss tests need TEST_DATABASE_URL at 127.0.0.1 or [::1], since their proxy speaks plain text");
  const legs = new Set<Socket<Leg>>();
  const upstreams = new Set<Socket<Leg>>();
  let armed: Cut | undefined;
  const relay = (client: Socket<Leg>, chunk: Uint8Array) => {
    const leg = client.data;
    let replies = Buffer.concat([leg.replies, chunk]);
    while (replies.length >= 5 && replies.length >= 1 + replies.readInt32BE(1)) {
      const message = replies.subarray(0, 1 + replies.readInt32BE(1));
      replies = replies.subarray(message.length);
      const type = String.fromCharCode(message[0] ?? 0);
      if (type === "C" && armed && message.subarray(5).toString().startsWith(armed.tag)) {
        leg.cut = armed.how;
        armed = undefined;
      }
      if (leg.cut === "drop" && type === "Z") return void client.terminate();
      if (leg.cut === "hold") leg.held.push(Buffer.from(message));
      else if (!leg.cut) client.write(message);
    }
    leg.replies = replies;
  };
  const server = Bun.listen<Leg>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        legs.add(client);
        client.data = { queued: [], replies: Buffer.alloc(0), held: [] };
        const upstream = await Bun.connect<Leg>({
          hostname: loopback,
          port: Number(target.port || 5432),
          socket: { data: (_, chunk) => relay(client, chunk), close: () => void client.end(), error: () => void client.end() },
        });
        client.data.upstream = upstream;
        upstreams.add(upstream);
        for (const chunk of client.data.queued.splice(0)) upstream.write(chunk);
      },
      data(client, chunk) {
        if (chunk.length === 8 && Buffer.from(chunk).readInt32BE(4) === 80877103) return void client.write("N");
        if (client.data.upstream) client.data.upstream.write(chunk);
        else client.data.queued.push(new Uint8Array(chunk));
      },
      close(client) {
        legs.delete(client);
        if (client.data.cut !== "drop") client.data.upstream?.end();
      },
    },
  });
  droppers.push({
    stop() {
      server.stop(true);
      for (const upstream of upstreams) upstream.end();
    },
  });
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(server.port);
  const holding = () => [...legs].filter((leg) => leg.data.cut === "hold" && leg.data.held.at(-1)?.[0] === "Z".charCodeAt(0));
  return {
    url: url.toString(),
    dropAfterCommitOf: (tag: string) => void (armed = { tag, how: "drop" }),
    holdAnswerOf: (tag: string) => void (armed = { tag, how: "hold" }),
    async holdsAnAnswer() {
      await new Promise((resume) => setImmediate(resume));
      return holding().length > 0;
    },
    releaseAnswers() {
      for (const leg of holding()) {
        leg.data.cut = undefined;
        for (const message of leg.data.held.splice(0)) leg.write(message);
      }
    },
    dropEveryConnection() {
      for (const leg of legs) {
        leg.data.cut = "drop";
        leg.terminate();
      }
    },
  };
}

describe("Postgres keeps generations and marks as numbers", () => {
  test("a mark is held, and expires, 25 hours after its claim by the clock, even after the clock stepped back behind an earlier claim", async () => {
    const first = await router();
    const { hub } = await connectPairedHub(first, person);
    const event = reactionAdded(person.team, person.user);
    await first.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    await hub.close();
    first.stop();
    const one = await router(first.clock.now() - 2 * day);
    const { hub: back } = await connectPairedHub(one, person);
    const later = reactionAdded(person.team, person.user);
    await one.slack.send(later);
    await back.nextOf("event");
    back.claim(later.event_id);
    expect(await back.next()).toEqual({ type: "claimed", id: later.event_id, granted: true });
    back.claim(later.event_id);
    expect(await back.next()).toEqual({ type: "claimed", id: later.event_id, granted: true });
    one.clock.advance(day + 2 * 60 * 60_000);
    await until(async () => (await admin`SELECT id FROM marks`).length === 1);
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: event.event_id }]);
  });

  test("an epoch-millisecond generation survives a restart: its claim is granted again, and an older one is superseded", async () => {
    const first = await router();
    const generation = first.clock.now();
    const { hub, credential } = await connectPairedHub(first, { ...person, generation });
    const event = reactionAdded(person.team, person.user);
    await first.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    await hub.close();
    const second = await restart(first);
    const again = await TestHub.connect(second.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    const older = await connectPairedHub(second, { ...person, generation: generation - 1 });
    expect(older.first).toEqual({ type: "superseded" });
    expect(await storedGenerations()).toEqual([generation]);
  });
});

describe("reconnects that race", () => {
  test.each([
    ["the newer one", [3, 2]],
    ["the older one", [2, 3]],
  ])("two generations that wait on the same row, with %s first in line, end with the newer one connected and the older one superseded", async (_, order) => {
    const one = await router();
    await connectPairedHub(one, { ...person, generation: 1 }).then(({ hub }) => hub.close());
    const hubs = new Map<number, ReturnType<typeof connectPairedHub>>();
    await lockedRow(lockSettings, async () => {
      for (const generation of order) {
        hubs.set(generation, connectPairedHub(one, { ...person, generation }));
        await waitForLock(hubs.size);
      }
    });
    const [newer, older] = await Promise.all([hubs.get(3), hubs.get(2)]);
    expect(newer?.first).toEqual({ type: "ready", claims: true });
    expect(older?.first.type === "superseded" ? older.first : await older?.hub.next()).toEqual({ type: "superseded" });
    expect(await storedGenerations()).toEqual([3]);
  });

  test.each([
    ["hangs up while the database stores it", "superseded", async (newer: TestHub, answer: Promise<unknown>) => {
      answer.catch(() => undefined);
      await newer.close();
    }],
    ["whose write commits after its 5 seconds ran out", "1011", async (_: TestHub, answer: Promise<unknown>, one: TestRouter) => {
      one.clock.advance(5_000);
      await expect(answer).rejects.toThrow("1011");
    }],
  ] as const)("a newer generation that %s ends the older hub's session with %s, and gets its events once it is back", async (_, olderEnding, leave) => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const newerKeys = await createHubKeys();
    const newerCredential = credentialFor(one, newerKeys, 2);
    await lockedRow(lockSettings, async () => {
      const newer = await TestHub.connect(one.router.url, newerKeys);
      const answer = newer.reconnect(newerCredential);
      await waitForLock();
      await leave(newer, answer, one);
    });
    expect(await older.hub.next().then((frame) => frame.type, async () => String((await older.hub.closed).code))).toBe(olderEnding);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    const back = await TestHub.connect(one.router.url, newerKeys);
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true });
    expect(await back.next()).toMatchObject({ type: "event", id: event.event_id });
    const olderAgain = await TestHub.connect(one.router.url, older.hub.keys);
    expect(await olderAgain.reconnect(older.credential)).toEqual({ type: "superseded" });
  });

  test("a generation ahead of the clock that the database stores after its hub hung up sets the floor for the next pairing, though no hub of the person was connected, and buffers nothing until a hub attaches", async () => {
    const first = await router();
    const keys = await createHubKeys();
    await connectPairedHub(first, { ...person, keys, generation: 1 }).then(({ hub }) => hub.close());
    const one = await restart(first);
    const ahead = one.clock.now() + day;
    await lockedRow(lockSettings, async () => {
      const hub = await TestHub.connect(one.router.url, keys);
      void hub.reconnect(credentialFor(one, keys, ahead)).catch(() => undefined);
      await waitForLock();
      await hub.close();
    });
    await until(async () => (await storedGenerations())[0] === ahead);
    const early = reactionAdded(person.team, person.user);
    await one.slack.send(early);
    const paired = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, paired.keys);
    expect(await hub.reconnect(paired.credential)).toEqual({ type: "ready", claims: true });
    expect((await storedGenerations())[0]).toBeGreaterThan(ahead);
    const later = reactionAdded(person.team, person.user);
    await one.slack.send(later);
    expect(await hub.next()).toMatchObject({ type: "event", id: later.event_id });
    const back = await TestHub.connect(one.router.url, keys);
    expect(await back.reconnect(credentialFor(one, keys, ahead))).toEqual({ type: "superseded" });
  });

  test("a claim the database grants after a newer pairing took over is released, so the newer hub can claim the replayed event", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    await holdMarkInserts();
    const newerKeys = await createHubKeys();
    const newer = await holdingMarkInserts(async () => {
        older.hub.claim(event.event_id);
        await waitForLock();
        const hub = await TestHub.connect(one.router.url, newerKeys);
        expect(await hub.reconnect(credentialFor(one, newerKeys, 2))).toEqual({ type: "ready", claims: true });
        expect(await older.hub.next()).toEqual({ type: "superseded" });
        expect(await hub.next()).toMatchObject({ type: "event", id: event.event_id });
        hub.claim(event.event_id);
        return hub;
    });
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a claim whose insert commits after its 5 seconds, while a newer pairing took over, is released before the newer hub's claim of the replay runs", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    await holdMarkInserts({ pastCancel: true });
    const newerKeys = await createHubKeys();
    const newer = await holdingMarkInserts(async () => {
      older.hub.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect((await older.hub.closed).code).toBe(1011);
      const hub = await TestHub.connect(one.router.url, newerKeys);
      expect(await hub.reconnect(credentialFor(one, newerKeys, 2), { writes: true })).toEqual({ type: "ready", claims: true });
      expect(await hub.next()).toMatchObject({ type: "event", id: event.event_id });
      hub.claim(event.event_id);
      hub.claim(event.event_id);
      expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
      return hub;
    });
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a mark the router could not delete after a takeover is deleted on the newer hub's next claim, which is retryable until it is", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    await holdMarkInserts();
    await admin.unsafe("CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no delete'; END $$");
    await admin.unsafe("CREATE TRIGGER refuse_delete BEFORE DELETE ON marks FOR EACH ROW EXECUTE FUNCTION refuse_delete()");
    const newerKeys = await createHubKeys();
    const newer = await holdingMarkInserts(async () => {
      older.hub.claim(event.event_id);
      await waitForLock();
      const hub = await TestHub.connect(one.router.url, newerKeys);
      expect(await hub.reconnect(credentialFor(one, newerKeys, 2), { writes: true })).toEqual({ type: "ready", claims: true });
      expect(await hub.next()).toMatchObject({ type: "event", id: event.event_id });
      return hub;
    });
    newer.claim(event.event_id);
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    await admin`DROP TRIGGER refuse_delete ON marks`;
    newer.claim(event.event_id);
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    one.clock.advance(60 * 60_000);
    expect(storeFailures(one)).toBe(2);
  });

  test("a claim whose insert commits but whose answer the connection loses is deleted before the event's next claim, so a newer pairing can claim the replay", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    dropper.dropAfterCommitOf("INSERT 0 1");
    older.hub.claim(event.event_id);
    expect((await older.hub.closed).code).toBe(1011);
    expect(await admin`SELECT id FROM marks`).toHaveLength(1);
    one.clock.advance(5_000);
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(newer.first).toEqual({ type: "ready", claims: true });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a granted claim keeps its mark when the same pairing's next claim of the event loses its answer, so a newer pairing is still refused", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    older.hub.claim(event.event_id);
    expect(await older.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    dropper.dropAfterCommitOf("INSERT 0 0");
    older.hub.claim(event.event_id);
    expect((await older.hub.closed).code).toBe(1011);
    one.clock.advance(5_000);
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
  });

  test("an older generation's reconnect that loses its answer leaves the newer hub connected", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    await older.hub.close();
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    dropper.dropAfterCommitOf("INSERT 0 0");
    const again = await TestHub.connect(one.router.url, older.hub.keys);
    await expect(again.reconnect(older.credential)).rejects.toThrow("1011");
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
  });

  test("an older generation's reconnect whose answer arrives after a newer generation's write lost its answer closes with 1011 instead of attaching", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    await older.hub.close();
    dropper.holdAnswerOf("INSERT 0 1");
    const again = await TestHub.connect(one.router.url, older.hub.keys);
    const answer = again.reconnect(older.credential);
    answer.catch(() => undefined);
    await until(dropper.holdsAnAnswer);
    dropper.dropAfterCommitOf("INSERT 0 1");
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    await expect(newer.reconnect(credentialFor(one, newerKeys, 2))).rejects.toThrow("1011");
    dropper.releaseAnswers();
    await expect(answer).rejects.toThrow("1011");
    expect(await storedGenerations()).toEqual([2]);
  });

  test("a claim that runs out of its 5 seconds and then loses its connection while its insert still runs counts one store failure, keeps its cleanup for 5 more seconds, until the insert can no longer commit, through a sweep, and the newer hub's claim is retryable until then", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    one.clock.advance(54_000);
    await holdMarkInserts();
    const newer = await holdingMarkInserts(async () => {
      older.hub.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect((await older.hub.closed).code).toBe(1011);
      dropper.dropEveryConnection();
      const { hub, first } = await connectPairedHub(one, { ...person, generation: 2, writes: true });
      expect(first).toEqual({ type: "ready", claims: true });
      expect(await hub.next()).toMatchObject({ type: "event", id: event.event_id });
      hub.claim(event.event_id);
      expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
      one.clock.advance(2_000);
      await new Promise((resume) => setImmediate(resume));
      return hub;
    });
    await until(async () => (await admin`SELECT id FROM marks`).length === 1);
    one.clock.advance(5_000);
    newer.claim(event.event_id);
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    one.clock.advance(60 * 60_000);
    expect(storeFailures(one)).toBe(1);
  });

  test("a claim that loses its answer after a restart at the same millisecond as the pairing's granted claim leaves that grant in place", async () => {
    const dropper = await startConnectionDropper();
    const first = await router(undefined, dropper.url);
    const older = await connectPairedHub(first, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await first.slack.send(event);
    await older.hub.nextOf("event");
    older.hub.claim(event.event_id);
    expect(await older.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    await older.hub.close();
    first.stop();
    const one = await router(first.clock.now(), dropper.url);
    const again = await TestHub.connect(one.router.url, older.hub.keys);
    expect(await again.reconnect(older.credential)).toEqual({ type: "ready", claims: true });
    await one.slack.send(event);
    await again.nextOf("event");
    dropper.dropAfterCommitOf("INSERT 0 0");
    again.claim(event.event_id);
    expect((await again.closed).code).toBe(1011);
    one.clock.advance(5_000);
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
  });

  test("a claim whose lookup loses its answer leaves no cleanup behind, so the next claim of that id is refused, not retryable", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const id = reactionAdded(person.team, person.user).event_id;
    dropper.dropAfterCommitOf("SELECT");
    hub.claim(id);
    expect(await hub.next()).toEqual({ type: "claimed", id, granted: false, retryable: true });
    await refuseEveryDelete();
    hub.claim(id);
    expect(await hub.next()).toEqual({ type: "claimed", id, granted: false });
  });

  test("a cleanup the router still owes stays owed past 25 hours until a delete of its mark succeeds", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    dropper.dropAfterCommitOf("INSERT 0 1");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    await refuseEveryDelete();
    one.clock.advance(25 * 60 * 60_000 + 60_000);
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    await admin`DROP TRIGGER refuse_every_delete ON marks`;
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a cleanup the router owes runs again on the next sweep, so the mark goes without another claim of the event", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    dropper.dropAfterCommitOf("INSERT 0 1");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: event.event_id }]);
    one.clock.advance(60_000);
    await until(async () => (await admin`SELECT id FROM marks`).length === 0);
  });

  test("a brief forward clock jump past an owed cleanup's 25 hours does not forget it while its mark is still stored, so Slack's next retry is granted", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    dropper.dropAfterCommitOf("INSERT 0 1");
    older.hub.claim(event.event_id);
    expect(await older.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    one.clock.advance(5_000);
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    expect(await newer.reconnect(credentialFor(one, newerKeys, 2), { writes: true })).toEqual({ type: "ready", claims: true });
    expect(await newer.nextOf("event")).toMatchObject({ type: "event", id: event.event_id });
    await refuseEveryDelete();
    const jump = 25 * 60 * 60_000 + 60_000;
    one.clock.time += jump;
    one.clock.advance(60_000);
    await new Promise((resume) => setImmediate(resume));
    one.clock.time -= jump;
    await admin`DROP TRIGGER refuse_every_delete ON marks`;
    await one.slack.send(event);
    await newer.nextOf("event");
    newer.claim(event.event_id);
    expect(await newer.nextOf("claimed")).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("an older hub that failed newer writes closed connects again once 5 seconds pass after the last of them, when no newer write committed", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    await admin.unsafe("CREATE FUNCTION refuse_generation_two() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.min_generation = 2 THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$");
    await admin.unsafe("CREATE TRIGGER refuse_generation_two BEFORE INSERT OR UPDATE ON user_settings FOR EACH ROW EXECUTE FUNCTION refuse_generation_two()");
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    await expect(newer.reconnect(credentialFor(one, newerKeys, 2))).rejects.toThrow("1011");
    expect((await older.hub.closed).code).toBe(1011);
    one.clock.advance(3_000);
    const newerAgain = await TestHub.connect(one.router.url, newerKeys);
    await expect(newerAgain.reconnect(credentialFor(one, newerKeys, 2))).rejects.toThrow("1011");
    one.clock.advance(2_000);
    const again = await TestHub.connect(one.router.url, older.hub.keys);
    await expect(again.reconnect(older.credential)).rejects.toThrow("1011");
    one.clock.advance(3_000);
    const back = await TestHub.connect(one.router.url, older.hub.keys);
    expect(await back.reconnect(older.credential)).toEqual({ type: "ready", claims: true });
  });

  test("a newer generation whose write commits but whose answer the connection loses closes the older hub with 1011, so events wait for the hub that proves itself again", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const newerKeys = await createHubKeys();
    const newerCredential = credentialFor(one, newerKeys, 2);
    const newer = await TestHub.connect(one.router.url, newerKeys);
    dropper.dropAfterCommitOf("INSERT 0 1");
    await expect(newer.reconnect(newerCredential)).rejects.toThrow("1011");
    expect((await older.hub.closed).code).toBe(1011);
    expect(await storedGenerations()).toEqual([2]);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    const back = await TestHub.connect(one.router.url, newerKeys);
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true });
    expect(await back.next()).toMatchObject({ type: "event", id: event.event_id });
    const again = await TestHub.connect(one.router.url, older.hub.keys);
    expect(await again.reconnect(older.credential)).toEqual({ type: "superseded" });
  });
});

describe("a database that does not answer within 5 seconds", () => {
  test("every statement of the router ends on the database after 5 seconds, so a locked row cannot hold a connection longer", async () => {
    const one = await router();
    await admin.unsafe("CREATE TABLE timeouts_seen (setting TEXT NOT NULL)");
    await admin.unsafe("CREATE FUNCTION note_timeout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO timeouts_seen VALUES (current_setting('statement_timeout')); RETURN NEW; END $$");
    await admin.unsafe("CREATE TRIGGER note_timeout BEFORE INSERT ON user_settings FOR EACH ROW EXECUTE FUNCTION note_timeout()");
    await connectPairedHub(one, person);
    expect(await admin`SELECT setting FROM timeouts_seen`).toEqual([{ setting: "5s" }]);
  });

  test("a reconnect that waits on a locked row closes with 1011 and no terminal frame once 5 seconds pass", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    await lockedRow(lockSettings, async () => {
      const again = await TestHub.connect(one.router.url, hub.keys);
      const answer = again.reconnect(credential);
      await waitForLock();
      one.clock.advance(5_000);
      expect(answer).rejects.toThrow("1011");
      expect((await again.closed).code).toBe(1011);
    });
  });

  test("a reconnect that waits on the database counts as unproven, so the proof minute still closes it", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    await lockedRow(lockSettings, async () => {
      const again = await TestHub.connect(one.router.url, hub.keys);
      one.clock.advance(58_000);
      const answer = again.reconnect(credential);
      await waitForLock();
      one.clock.advance(2_000);
      expect(answer).rejects.toThrow("1008");
      expect((await again.closed).code).toBe(1008);
    });
  });

  test("a reconnect whose database answer comes after its proof minute, between two sweeps, closes with 1008 and never gets ready", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(30_000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    one.clock.advance(59_000);
    const { reply } = await lockedRow(lockSettings, async () => {
      const reply = again.reconnect(credential);
      reply.catch(() => undefined);
      await waitForLock();
      one.clock.advance(2_000);
      return { reply };
    });
    await expect(reply).rejects.toThrow("1008");
  });

  test("a hub that sends a second claim while its first waits on the database gets the second refused at once", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const events = [reactionAdded(person.team, person.user), reactionAdded(person.team, person.user)];
    for (const event of events) {
      await one.slack.send(event);
      await hub.nextOf("event");
    }
    await lockedRow(
      (sql) => sql`LOCK TABLE marks IN ACCESS EXCLUSIVE MODE`,
      async () => {
        hub.claim(events[0]!.event_id);
        await waitForLock();
        hub.claim(events[1]!.event_id);
        expect(await hub.next()).toEqual({ type: "claimed", id: events[1]!.event_id, granted: false });
      },
    );
    expect(await hub.next()).toEqual({ type: "claimed", id: events[0]!.event_id, granted: true });
  });

  test("a claim that waits on a locked table is refused as retryable to a hub that writes, and closes an older hub with 1011", async () => {
    const one = await router();
    const writer = await connectPairedHub(one, { ...person, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await writer.hub.nextOf("event");
    const lockMarks = (sql: SQL) => sql`LOCK TABLE marks IN ACCESS EXCLUSIVE MODE`;
    await lockedRow(lockMarks, async () => {
      writer.hub.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect(await writer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    });
    await writer.hub.close();
    const older = await TestHub.connect(one.router.url, writer.hub.keys);
    expect(await older.reconnect(writer.credential)).toEqual({ type: "ready", claims: true });
    expect(await older.next()).toMatchObject({ type: "event", id: event.event_id });
    await lockedRow(lockMarks, async () => {
      older.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect((await older.closed).code).toBe(1011);
    });
  });
});

async function until(holds: () => Promise<boolean>) {
  for (let tries = 0; tries < 20_000; tries += 1) if (await holds()) return;
  throw new Error("the database never reached the state the test waits for");
}

async function waitForLock(waiters = 1) {
  await until(async () => {
    const [waiting] = await admin`SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
    return Number(waiting?.count) >= waiters;
  });
}

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, createHubKeys, credentialFor as credentialOf, pairThroughSlack, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new Error("TEST_DATABASE_URL must name a Postgres database");
const admin = new SQL(databaseUrl);
const [connected] = await admin`SELECT current_database() AS name`;
if (!String(connected?.name).endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database whose name ends in _test, which these tests empty");
const started: TestRouter[] = [];
const router = async (start?: number) => {
  const one = await startTestRouter({ databaseUrl, start });
  started.push(one);
  return one;
};
const restart = (one: TestRouter) => {
  one.stop();
  return router(one.clock.now());
};
beforeEach(async () => {
  await admin`DROP TABLE IF EXISTS marks, user_settings`;
  await admin`DROP FUNCTION IF EXISTS hold_mark(), refuse_delete() CASCADE`;
});
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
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

describe("Postgres keeps generations and marks as numbers", () => {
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
    ["hangs up while the database stores it", async (newer: TestHub, answer: Promise<unknown>) => {
      answer.catch(() => undefined);
      await newer.close();
    }],
    ["whose write commits after its 5 seconds ran out", async (_: TestHub, answer: Promise<unknown>, one: TestRouter) => {
      one.clock.advance(5_000);
      await expect(answer).rejects.toThrow("1011");
    }],
  ] as const)("a newer generation that %s still supersedes the older hub, and gets its events once it is back", async (_, leave) => {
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
    expect(await older.hub.next()).toEqual({ type: "superseded" });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    const back = await TestHub.connect(one.router.url, newerKeys);
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true });
    expect(await back.next()).toMatchObject({ type: "event", id: event.event_id });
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
    const back = await TestHub.connect(one.router.url, keys);
    expect(await back.reconnect(credentialFor(one, keys, ahead))).toEqual({ type: "ready", claims: true });
    const later = reactionAdded(person.team, person.user);
    await one.slack.send(later);
    expect(await back.next()).toMatchObject({ type: "event", id: later.event_id });
    await back.close();
    const paired = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, paired.keys);
    expect(await hub.reconnect(paired.credential)).toEqual({ type: "ready", claims: true });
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
  });
});

describe("a database that does not answer within 5 seconds", () => {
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

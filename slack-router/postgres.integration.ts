import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, createHubKeys, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new Error("TEST_DATABASE_URL must name a Postgres database that these tests may empty");

const admin = new SQL(databaseUrl);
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
});
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});
afterAll(async () => {
  await admin.close();
});

const person = { team: "T0000000001", user: "U0000000001" };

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
    expect(await admin`SELECT min_generation FROM user_settings`).toEqual([{ min_generation: String(generation) }]);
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
    expect(await admin`SELECT min_generation FROM user_settings`).toEqual([{ min_generation: "3" }]);
  });

  test("a newer generation that hangs up while the database stores it still supersedes the older hub, and gets its events once it is back", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1 });
    const newerKeys = await createHubKeys();
    const newerCredential = issueCredential(one.credentialKey, credentialClaims({ ...person, fingerprint: fingerprintOf(newerKeys.signingKey), generation: 2 }, one.clock.now()));
    await lockedRow(lockSettings, async () => {
      const newer = await TestHub.connect(one.router.url, newerKeys);
      void newer.reconnect(newerCredential).catch(() => undefined);
      await waitForLock();
      await newer.close();
    });
    expect(await older.hub.next()).toEqual({ type: "superseded" });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    const back = await TestHub.connect(one.router.url, newerKeys);
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true });
    expect(await back.next()).toMatchObject({ type: "event", id: event.event_id });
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

async function waitForLock(waiters = 1) {
  for (;;) {
    const [waiting] = await admin`SELECT COUNT(*) AS count FROM pg_locks WHERE NOT granted`;
    if (Number(waiting?.count) >= waiters) return;
    await Bun.sleep(5);
  }
}

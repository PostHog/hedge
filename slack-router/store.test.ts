import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { reactionAdded } from "./fake-slack.ts";
import { markLifetimeMs, openStore } from "./store.ts";
import { connectPairedHub, createHubKeys, credentialFor, pairThroughSlack, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const folder = mkdtempSync(join(tmpdir(), "slack-router-store-"));
let databases = 0;
const databaseFile = () => `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
const router = async (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
};
const restart = (one: TestRouter, databaseUrl: string) => {
  one.stop();
  return router({ databaseUrl, start: one.clock.now() });
};
const beside = (databaseUrl: string) => {
  const sql = new SQL(databaseUrl);
  opened.push(sql);
  return sql;
};
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
});

const hour = 60 * 60_000;
const day = 24 * hour;
const person = { team: "T0000000001", user: "U0000000001" };

describe("a restart keeps which pairing is newest", () => {
  test("a credential older than the one that connected before the restart gets superseded after it", async () => {
    const databaseUrl = databaseFile();
    const first = await router({ databaseUrl });
    const newer = await connectPairedHub(first, { ...person, generation: 2 });
    await newer.hub.close();
    const second = await restart(first, databaseUrl);
    const older = await connectPairedHub(second, { ...person, generation: 1 });
    expect(older.first).toEqual({ type: "superseded" });
    expect((await older.hub.closed).code).toBe(1000);
  });

  test("a pairing after the restart gets a generation above every stored one, even one ahead of the clock, and connects", async () => {
    const databaseUrl = databaseFile();
    const first = await router({ databaseUrl });
    const ahead = await connectPairedHub(first, { ...person, generation: first.clock.now() + 30 * day });
    await ahead.hub.close();
    const second = await restart(first, databaseUrl);
    const { keys, credential } = await pairThroughSlack(second, person);
    const hub = await TestHub.connect(second.router.url, keys);
    expect(await hub.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("a pairing issues a generation above one a hub stored after the router picked its candidate, so that stored generation is superseded", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const ahead = one.clock.now() + day;
    await beside(databaseUrl)`INSERT INTO user_settings (team, user_id, min_generation, updated_at) VALUES (${person.team}, ${person.user}, ${ahead}, 0)`;
    const { keys, credential } = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, keys);
    expect(await hub.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const stalerKeys = await createHubKeys();
    const staler = await TestHub.connect(one.router.url, stalerKeys);
    expect(await staler.reconnect(credentialFor(one, { ...person, generation: ahead }, stalerKeys))).toEqual({ type: "superseded" });
  });
});

describe("a claim is a mark the router keeps for 25 hours", () => {
  test("a claim granted before a restart is granted again to the same pairing after it, and refused to a newer one", async () => {
    const databaseUrl = databaseFile();
    const first = await router({ databaseUrl });
    const { hub, credential } = await connectPairedHub(first, person);
    const event = reactionAdded(person.team, person.user);
    await first.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    await hub.close();
    const second = await restart(first, databaseUrl);
    const again = await TestHub.connect(second.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    const newer = await connectPairedHub(second, { ...person, generation: 2 });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
  });

  test("a claim of an event the router never delivered to that person is refused", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const other = await connectPairedHub(one, { ...person, user: "U0000000002" });
    const theirs = reactionAdded(person.team, "U0000000002");
    await one.slack.send(theirs);
    await other.hub.nextOf("event");
    hub.claim(theirs.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: theirs.event_id, granted: false });
    hub.claim("Ev0000000999");
    expect(await hub.next()).toEqual({ type: "claimed", id: "Ev0000000999", granted: false });
  });

  test("an event delivered within the hour can still be claimed after it left the ten-minute buffer, and not after the hour", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const kept = reactionAdded(person.team, person.user);
    const late = reactionAdded(person.team, person.user);
    await one.slack.send(late);
    await hub.nextOf("event");
    one.clock.advance(30 * 60_000);
    await one.slack.send(kept);
    await hub.nextOf("event");
    one.clock.advance(30 * 60_000);
    hub.claim(kept.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: kept.event_id, granted: true });
    hub.claim(late.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: late.event_id, granted: false });
  });

  test("a claimed event replays on the next connection until the hub acks it, and its claim is granted again", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    await hub.nextOf("claimed");
    await hub.close();
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ type: "event", id: event.event_id });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    again.ack(event.event_id);
    await again.close();
    const third = await TestHub.connect(one.router.url, hub.keys);
    expect(await third.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const later = reactionAdded(person.team, person.user);
    await one.slack.send(later);
    expect(await third.next()).toMatchObject({ type: "event", id: later.event_id });
  });

  test("the hourly sweep deletes a mark once its 25 hours pass, and the mark holds no message text", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const { hub } = await connectPairedHub(one, person);
    const words = "the quartz zebra plan for tuesday";
    const event = reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: `<@U0000000BOT> ${words}`, ts: "1700000000.000300", channel: "C0000000001" } });
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    await hub.nextOf("claimed");
    const sql = beside(databaseUrl);
    const stored = JSON.stringify([...(await sql`SELECT * FROM marks`), ...(await sql`SELECT * FROM user_settings`)]);
    expect(stored).toContain(event.event_id);
    expect(stored).not.toContain("quartz");
    const afterTheSweep = async () => {
      hub.claim("Ev0000000999");
      await hub.nextOf("claimed");
      return (await sql`SELECT id FROM marks`).length;
    };
    one.clock.advance(24 * hour);
    expect(await afterTheSweep()).toBe(1);
    one.clock.advance(hour);
    expect(await afterTheSweep()).toBe(0);
  });

  test("a sweep due while one still runs starts once it ends, so a mark that its 25 hours passed during that sweep goes too", async () => {
    const databaseUrl = databaseFile();
    let at = Date.parse("2026-12-05T10:00:00Z");
    const store = await openStore(databaseUrl, { now: () => at, after: () => () => undefined, counts: createCounts(() => at, () => undefined) });
    const sql = beside(databaseUrl);
    try {
      await store.resume(person, 1);
      expect(await store.claim(person, 1, "Ev0000000001", { channel: "C0000000001", ts: "1700000000.000100", threadTs: "" })).toBe("inserted");
      at += markLifetimeMs - 1;
      const running = store.sweep();
      at += 1;
      const due = store.sweep();
      const later = store.sweep();
      await Promise.all([running, due, later]);
      expect(await sql`SELECT id FROM marks`).toEqual([]);
    } finally {
      await store.close();
    }
  });

  test("a mention's mark keeps the thread it was written in, and a top-level mention keeps an empty thread", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const { hub } = await connectPairedHub(one, person);
    const mention = (ts: string, thread?: string) => reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: "<@U0000000BOT> look", ts, channel: "C0000000001", ...(thread ? { thread_ts: thread } : {}) } });
    const events = [mention("1700000000.000300", "1700000000.000100"), mention("1700000000.000400"), mention("1700000000.000500", "1700000000.000500")];
    for (const event of events) {
      await one.slack.send(event);
      await hub.nextOf("event");
      hub.claim(event.event_id);
      await hub.nextOf("claimed");
    }
    const marks = await beside(databaseUrl)`SELECT ts, thread_ts FROM marks ORDER BY ts`;
    expect(marks).toEqual([
      { ts: "1700000000.000300", thread_ts: "1700000000.000100" },
      { ts: "1700000000.000400", thread_ts: "" },
      { ts: "1700000000.000500", thread_ts: "" },
    ]);
  });
});

describe("a store that fails", () => {
  test("a claim the store cannot answer closes an older hub's socket with 1011 and no answer, and the event replays once the store is back", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const { hub, credential } = await connectPairedHub(one, person);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    const sql = beside(databaseUrl);
    await sql`ALTER TABLE marks RENAME TO marks_away`;
    hub.claim(event.event_id);
    expect(hub.next()).rejects.toThrow("1011");
    expect((await hub.closed).code).toBe(1011);
    await sql`ALTER TABLE marks_away RENAME TO marks`;
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ type: "event", id: event.event_id });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a claim the store cannot answer is refused as retryable to a hub that writes, which stays connected", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    const sql = beside(databaseUrl);
    await sql`ALTER TABLE marks RENAME TO marks_away`;
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    await sql`ALTER TABLE marks_away RENAME TO marks`;
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a reconnect the store cannot answer closes with 1011 and no re-pair or superseded, and the hour's counts name it", async () => {
    const databaseUrl = databaseFile();
    const one = await router({ databaseUrl });
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    await beside(databaseUrl)`ALTER TABLE user_settings RENAME TO user_settings_away`;
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(again.reconnect(credential)).rejects.toThrow("1011");
    expect((await again.closed).code).toBe(1011);
    one.clock.advance(hour);
    expect(one.logs.map((line) => JSON.parse(line).storeFailed)).toEqual([1]);
  });

  test("a router whose database cannot open does not start", async () => {
    expect(startTestRouter({ databaseUrl: `sqlite://${join(folder, "missing", "router.db")}` })).rejects.toThrow("the database at DATABASE_URL did not answer");
  });
});

describe("one person never reaches another's events or pairing", () => {
  test("a hub cannot claim or ack another person's event, even with its exact id", async () => {
    const one = await router();
    const mine = await connectPairedHub(one, person);
    const theirs = await connectPairedHub(one, { ...person, user: "U0000000002" });
    const event = reactionAdded(person.team, "U0000000002");
    await one.slack.send(event);
    await theirs.hub.nextOf("event");
    mine.hub.claim(event.event_id);
    expect(await mine.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
    mine.hub.ack(event.event_id);
    await theirs.hub.close();
    const again = await TestHub.connect(one.router.url, theirs.hub.keys);
    expect(await again.reconnect(theirs.credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await again.next()).toMatchObject({ type: "event", id: event.event_id });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
  });

  test("a newer pairing of one person leaves another person's older pairing connected, also after a restart", async () => {
    const databaseUrl = databaseFile();
    const first = await router({ databaseUrl });
    await connectPairedHub(first, { ...person, generation: first.clock.now() + day });
    const theirs = await connectPairedHub(first, { ...person, user: "U0000000002", generation: 1 });
    expect(theirs.first).toEqual({ type: "ready", claims: true, writes: true });
    await theirs.hub.close();
    const second = await restart(first, databaseUrl);
    const again = await TestHub.connect(second.router.url, theirs.hub.keys);
    expect(await again.reconnect(theirs.credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("an event from another workspace, by a Slack Connect actor from one, or by a bot, is dropped before the dedupe and the counts, also on a retry, reaches no hub, and cannot be claimed", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const sharedId = reactionAdded(person.team, person.user);
    await one.slack.send({ ...sharedId, team_id: "T0000000009" });
    const external = [
      reactionAdded(person.team, person.user, { event: { ...sharedId.event, user_team: "T0000000009" } }),
      reactionAdded(person.team, person.user, { event: { ...sharedId.event, team: "T0000000009" } }),
    ];
    const mention = reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, bot_id: "B0000000001", text: "<@U0000000BOT> from a bot", ts: "1700000000.000300", channel: "C0000000001" } });
    for (const envelope of [...external, mention]) {
      await one.slack.send(envelope);
      await one.slack.retry(envelope);
    }
    await one.slack.retry({ ...sharedId, team_id: "T0000000009" });
    await one.slack.send(sharedId);
    expect(await hub.next()).toMatchObject({ type: "event", id: sharedId.event_id });
    for (const envelope of [...external, mention]) {
      hub.claim(envelope.event_id);
      expect(await hub.next()).toEqual({ type: "claimed", id: envelope.event_id, granted: false });
    }
    one.clock.advance(hour);
    expect(one.logs.map((line) => JSON.parse(line)).map(({ received, duplicates, retried }) => ({ received, duplicates, retried }))).toEqual([{ received: { reaction_added: 1 }, duplicates: 0, retried: 0 }]);
  });

  test("an event that arrived while no hub held the person's route cannot be claimed once a hub connects", async () => {
    const one = await router();
    const early = reactionAdded(person.team, person.user);
    await one.slack.send(early);
    const { hub } = await connectPairedHub(one, person);
    hub.claim(early.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: early.event_id, granted: false });
  });
});

describe("marks of messages sent from the shortcut", () => {
  const place = { channel: "C0000000001", ts: "1700000000.000100", threadTs: "" };
  const shortcutId = "shortcut:V0000000002";

  test("live only in their own table, so a router of the release before finds no mark to post or react on, and stay private even when visible replies are on", async () => {
    const databaseUrl = databaseFile();
    let at = Date.parse("2026-12-05T10:00:00Z");
    const store = await openStore(databaseUrl, { now: () => at, after: () => () => undefined, counts: createCounts(() => at, () => undefined) });
    const sql = beside(databaseUrl);
    try {
      await store.resume(person, 1);
      await sql`UPDATE user_settings SET visible_replies = 1`;
      expect(await store.claim(person, 1, shortcutId, place)).toBe("inserted");
      expect(await store.claim(person, 1, "Ev0000000001", place)).toBe("inserted");
      expect(await store.claim(person, 1, shortcutId, undefined)).toBe("held");
      expect(await store.claim(person, 2, shortcutId, place)).toBe("refused");
      expect((await sql`SELECT id FROM marks`).map((row: { id: string }) => row.id)).toEqual(["Ev0000000001"]);
      expect((await sql`SELECT id FROM shortcut_marks`).map((row: { id: string }) => row.id)).toEqual([shortcutId]);
      expect(await store.writeMark(person, 1, shortcutId)).toEqual({ ...place, visibleReplies: false, expiresAt: at + markLifetimeMs, muted: false, epoch: 0, muteChannel: place.channel, broadcastAllowed: false, broadcastEpoch: 0 });
      expect((await store.writeMark(person, 1, "Ev0000000001"))?.visibleReplies).toBe(true);
      await store.resolveThread(person, shortcutId, "1699999999.000100");
      expect((await sql`SELECT thread_ts FROM shortcut_marks`)[0]).toEqual({ thread_ts: "" });
      await sql`UPDATE shortcut_marks SET thread_ts = NULL`;
      await store.resolveThread(person, shortcutId, "1699999999.000100");
      expect((await store.writeMark(person, 1, shortcutId))?.threadTs).toBe("1699999999.000100");
      await store.endMark(person, shortcutId);
      expect(await store.writeMark(person, 1, shortcutId)).toBeUndefined();
      expect(await store.writeMark(person, 1, "Ev0000000001")).toBeDefined();
      expect(await store.claim(person, 1, "shortcut:V0000000003", place)).toBe("inserted");
      at += markLifetimeMs;
      await store.sweep();
      expect(await sql`SELECT id FROM shortcut_marks`).toEqual([]);
      expect(await sql`SELECT id FROM marks`).toEqual([]);
    } finally {
      await store.close();
    }
  });
});

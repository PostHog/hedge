import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL, type Socket } from "bun";
import { allowStoreCases, openAllowStore } from "./allow-store-cases.ts";
import { appMention, channelIdChanged, homeClick, homeOpened, messageShortcut, muteClick, reactionAdded, viewSubmission } from "./fake-slack.ts";
import { issuedAtOf, muteKeyOf, signMute } from "./mute-button.ts";
import { markSweepIntervalMs } from "./router.ts";
import { createCounts } from "./counts.ts";
import { markLifetimeMs, openStore, statusLifetimeMs, type StatusPlace, type ThreadPlace } from "./store.ts";
import { writeBudgetMs, type StatusLimits } from "./writes.ts";
import { connectPairedHub, createHubKeys, credentialFor as credentialOf, pairThroughSlack, startTestRouter, TestHub, type HubKeys, type TestRouter } from "./test-hub.ts";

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
  await admin`DROP TABLE IF EXISTS marks, shortcut_marks, user_settings, unmarked_pairings, mark_status, muted_threads, unmute_keys, mute_clicks, channel_aliases, bot_posts, channel_post_grants, allow_marks, allow_posts`;
  await admin`DROP FUNCTION IF EXISTS hold_mark(), note_timeout(), refuse_generation_two(), refuse_unmarked(), note_status_change(), pause_insert() CASCADE`;
  await admin`DROP TABLE IF EXISTS timeouts_seen, status_changes`;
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
const holdMarkInserts = async () => {
  await admin.unsafe("CREATE FUNCTION hold_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(42); RETURN NEW; END $$");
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
const shareSettings = (sql: SQL) => sql`SELECT * FROM user_settings FOR SHARE`;

type Leg = { upstream?: Socket<Leg>; queued: Uint8Array[]; replies: Buffer; cut?: "drop" | "hold"; tag?: string; held: Buffer[]; cutOrder?: number };
type Cut = { tag: string; how: "drop" | "hold" };
async function startConnectionDropper() {
  const target = new URL(databaseUrl);
  const loopback = new Map([["127.0.0.1", "127.0.0.1"], ["[::1]", "::1"]]).get(target.hostname);
  if (!loopback) throw new Error("the connection-loss tests need TEST_DATABASE_URL at 127.0.0.1 or [::1], since their proxy speaks plain text");
  const legs = new Set<Socket<Leg>>();
  const upstreams = new Set<Socket<Leg>>();
  let armed: Cut | undefined;
  let cuts = 0;
  const relay = (client: Socket<Leg>, chunk: Uint8Array) => {
    const leg = client.data;
    let replies = Buffer.concat([leg.replies, chunk]);
    while (replies.length >= 5 && replies.length >= 1 + replies.readInt32BE(1)) {
      const message = replies.subarray(0, 1 + replies.readInt32BE(1));
      replies = replies.subarray(message.length);
      const type = String.fromCharCode(message[0] ?? 0);
      if (type === "C" && armed && message.subarray(5).toString().startsWith(armed.tag)) {
        leg.cut = armed.how;
        leg.tag = armed.tag;
        leg.cutOrder = cuts += 1;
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
  const holding = (tag?: string) =>
    [...legs].filter((leg) => leg.data.cut === "hold" && (tag === undefined || leg.data.tag === tag) && leg.data.held.at(-1)?.[0] === "Z".charCodeAt(0)).sort((one, other) => (one.data.cutOrder ?? 0) - (other.data.cutOrder ?? 0));
  const release = (leg: Socket<Leg>) => {
    leg.data.cut = undefined;
    for (const message of leg.data.held.splice(0)) leg.write(message);
  };
  return {
    url: url.toString(),
    dropAfterCommitOf: (tag: string) => void (armed = { tag, how: "drop" }),
    holdAnswerOf: (tag: string) => void (armed = { tag, how: "hold" }),
    isArmed: async () => {
      await admin`SELECT 1`;
      return armed !== undefined;
    },
    dropAnswersOf(tag: string) {
      for (const leg of holding(tag)) leg.terminate();
    },
    async holdsAnAnswer() {
      await admin`SELECT 1`;
      return holding().length > 0;
    },
    async holdsAnswerOf(tag: string, count = 1) {
      await admin`SELECT 1`;
      return holding(tag).length >= count;
    },
    releaseAnswers(tag?: string) {
      for (const leg of holding(tag)) release(leg);
    },
    releaseFirstAnswerOf(tag: string) {
      const [first] = holding(tag);
      if (first) release(first);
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
    const sweeper = await openStore(databaseUrl, { now: () => one.clock.now() + day + 2 * 60 * 60_000, after: () => () => undefined, counts: createCounts(one.clock.now, () => undefined) });
    await sweeper.sweep();
    await sweeper.close();
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: event.event_id }]);
  });

  test("a mark past its 25 hours is not held, even before the hourly sweep deletes it", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    one.clock.time += 25 * 60 * 60_000;
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: event.event_id }]);
  });

  test("a claim from a generation below the stored one is refused while the router still routes to it, also for an event that generation holds", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    const held = reactionAdded(person.team, person.user);
    await one.slack.send(held);
    await hub.nextOf("event");
    hub.claim(held.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: held.event_id, granted: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    await admin`UPDATE user_settings SET min_generation = min_generation + 1`;
    hub.claim(held.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: held.event_id, granted: false });
    hub.claim(event.event_id);
    expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: held.event_id }]);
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
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    again.claim(event.event_id);
    expect(await again.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    const older = await connectPairedHub(second, { ...person, generation: generation - 1 });
    expect(older.first).toEqual({ type: "superseded" });
    expect(await storedGenerations()).toEqual([generation]);
  });

  test("a router that starts on the schema of the release before adds the table of unmarked pairings, keeps every setting, and counts each new pairing's first mark once, also across a restart", async () => {
    const first = await router();
    const paired = await connectPairedHub(first, { ...person, generation: first.clock.now() });
    await paired.hub.close();
    await admin`DROP TABLE unmarked_pairings`;
    const second = await restart(first);
    const markOnce = async (one: TestRouter, keys: HubKeys, credential: string) => {
      const hub = await TestHub.connect(one.router.url, keys);
      expect(await hub.reconnect(credential)).toMatchObject({ type: "ready" });
      const event = reactionAdded(person.team, person.user);
      await one.slack.send(event);
      hub.ack((await hub.nextOf("event")).id);
      hub.claim(event.event_id);
      expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
      await hub.close();
    };
    await markOnce(second, paired.hub.keys, paired.credential);
    const fresh = await pairThroughSlack(second, person);
    expect((await admin`SELECT COUNT(*) AS waiting FROM unmarked_pairings`)[0].waiting).toBe("1");
    const third = await restart(second);
    await markOnce(third, fresh.keys, fresh.credential);
    await markOnce(third, fresh.keys, fresh.credential);
    third.clock.advance(60 * 60_000);
    const counted = [...second.logs, ...third.logs].map((line) => JSON.parse(line) as { firstMarks: number; signIns: { paired?: number } });
    expect([counted.reduce((sum, line) => sum + line.firstMarks, 0), counted.reduce((sum, line) => sum + (line.signIns.paired ?? 0), 0)]).toEqual([1, 1]);
    expect([...second.logs, ...third.logs].join("\n")).not.toMatch(/[TU]0{3,}|Ev0/);
    expect((await admin`SELECT COUNT(*) AS waiting FROM unmarked_pairings`)[0].waiting).toBe("0");
    expect(await storedGenerations()).toHaveLength(1);
  });

  const unmarked = async () => (await admin`SELECT generation FROM unmarked_pairings`).map((row: { generation: unknown }) => Number(row.generation));
  const firstMarksOf = (one: TestRouter) => {
    one.clock.advance(60 * 60_000);
    return one.logs.map((line) => JSON.parse(line) as { firstMarks: number; storeFailed: number }).reduce((sum, line) => ({ firstMarks: sum.firstMarks + line.firstMarks, storeFailed: sum.storeFailed + line.storeFailed }), { firstMarks: 0, storeFailed: 0 });
  };
  const claimOnce = async (one: TestRouter, hub: TestHub, event = reactionAdded(person.team, person.user)) => {
    await one.slack.send(event);
    hub.ack((await hub.nextOf("event")).id);
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    return event;
  };

  test("a mark of a higher generation that a router of the release before issued, on the same database, does not take a new router's pending first mark", async () => {
    const one = await router();
    await pairThroughSlack(one, person);
    const [pending] = await unmarked();
    const fromOlderRelease = await connectPairedHub(one, { ...person, generation: pending! + 1 });
    await claimOnce(one, fromOlderRelease.hub);
    expect([await unmarked(), firstMarksOf(one).firstMarks]).toEqual([[pending], 0]);
  });

  test("a pairing never moves the pending first mark back to an older generation", async () => {
    const one = await router();
    const newer = one.clock.now() + 30 * day;
    await admin`INSERT INTO unmarked_pairings (team, user_id, generation, paired_at) VALUES (${person.team}, ${person.user}, ${newer}, ${one.clock.now()})`;
    await pairThroughSlack(one, person);
    expect(await unmarked()).toEqual([newer]);
  });

  test("a claim whose first-mark delete fails is still granted and counts the failure, and the same pairing's next claim of the event clears the row and counts the first mark once", async () => {
    const one = await router();
    const { keys, credential } = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, keys);
    expect(await hub.reconnect(credential)).toMatchObject({ type: "ready" });
    await admin.unsafe("CREATE FUNCTION refuse_unmarked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
    await admin.unsafe("CREATE TRIGGER refuse_unmarked BEFORE DELETE ON unmarked_pairings FOR EACH ROW EXECUTE FUNCTION refuse_unmarked()");
    const event = await claimOnce(one, hub);
    expect(await unmarked()).toHaveLength(1);
    await admin.unsafe("DROP TRIGGER refuse_unmarked ON unmarked_pairings");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    expect([await unmarked(), firstMarksOf(one)]).toEqual([[], { firstMarks: 1, storeFailed: 1 }]);
  });

  test("the hourly sweep drops a pending first mark 30 days after its pairing, and keeps a younger one", async () => {
    const one = await router();
    await pairThroughSlack(one, person);
    const sweepAt = async (at: number) => {
      const sweeper = await openStore(databaseUrl, { now: () => at, after: () => () => undefined, counts: createCounts(() => at, () => undefined) });
      await sweeper.sweep();
      await sweeper.close();
      return unmarked();
    };
    expect(await sweepAt(one.clock.now() + 30 * day - 60_000)).toHaveLength(1);
    expect(await sweepAt(one.clock.now() + 30 * day)).toEqual([]);
  });

  test("a lock on a pending first mark fails its write within the short limit, and the pairing and the claim still commit and count the failure", async () => {
    const at = Date.parse("2026-12-05T10:00:00Z");
    const logs: string[] = [];
    const counts = createCounts(() => at, (line) => logs.push(line));
    const store = await openStore(databaseUrl, { now: () => at, after: () => () => undefined, counts, unmarkedWriteMs: 50 });
    const first = await store.issueGeneration(person, at);
    const [second, claim] = await lockedRow(
      (sql) => sql`SELECT * FROM unmarked_pairings FOR UPDATE`,
      async () => {
        const issued = await store.issueGeneration(person, at);
        await store.resume(person, first);
        return [issued, await store.claim(person, first, "Ev0000000001", { channel: "C0000000001", ts: "1700000000.000100", threadTs: null })] as const;
      },
    );
    await store.close();
    counts.writeAllHours();
    expect([second > first, claim]).toEqual([true, "inserted"]);
    expect((await admin`SELECT issued_generation FROM user_settings`).map((row: { issued_generation: unknown }) => Number(row.issued_generation))).toEqual([second]);
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: "Ev0000000001" }]);
    expect([await unmarked(), JSON.parse(logs[0]!).storeFailed]).toEqual([[first], 2]);
  });

  test("a router that starts on the first shape of the table of unmarked pairings adds the pairing time and stamps the rows it finds", async () => {
    await admin`CREATE TABLE unmarked_pairings (team TEXT NOT NULL, user_id TEXT NOT NULL, generation BIGINT NOT NULL, PRIMARY KEY (team, user_id))`;
    await admin`INSERT INTO unmarked_pairings (team, user_id, generation) VALUES (${person.team}, ${person.user}, 7)`;
    const one = await router();
    expect((await admin`SELECT generation, paired_at FROM unmarked_pairings`).map((row: { generation: unknown; paired_at: unknown }) => [Number(row.generation), Number(row.paired_at)])).toEqual([[7, one.clock.now()]]);
    await pairThroughSlack(one, person);
    expect(await unmarked()).toHaveLength(1);
    expect(firstMarksOf(one).storeFailed).toBe(0);
  });

  test("a pairing still sends its credential when the database refuses to note that it has no mark yet, and counts the failure", async () => {
    const one = await router();
    await admin.unsafe("CREATE FUNCTION refuse_unmarked() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
    await admin.unsafe("CREATE TRIGGER refuse_unmarked BEFORE INSERT OR UPDATE ON unmarked_pairings FOR EACH ROW EXECUTE FUNCTION refuse_unmarked()");
    const paired = await pairThroughSlack(one, person);
    expect(paired.credential).toBeString();
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0]!)).toMatchObject({ signIns: { signedIn: 1, paired: 1 }, storeFailed: 1, firstMarks: 0 });
  });
});

describe("reconnects that race", () => {
  test.each([
    ["the newer one", [3, 2], ["superseded"]],
    ["the older one", [2, 3], ["superseded", "the router closed the hub socket (1011 store)"]],
  ])("two generations that wait on the same row, with %s first in line, end with the newer one connected, and the older one superseded or told to try again before ready", async (_, order, olderEndings) => {
    const one = await router();
    const keys = await createHubKeys();
    await connectPairedHub(one, { ...person, generation: 1 }).then(({ hub }) => hub.close());
    const hubs = new Map<number, Promise<unknown>>();
    await lockedRow(lockSettings, async () => {
      for (const generation of order) {
        hubs.set(generation, connectPairedHub(one, { ...person, generation, keys }).then(({ first }) => first, (error: Error) => error.message));
        await waitForLock(hubs.size);
      }
    });
    const [newer, older] = await Promise.all([hubs.get(3), hubs.get(2)]);
    expect(newer).toEqual({ type: "ready", claims: true, writes: true });
    expect(olderEndings).toContain(typeof older === "string" ? older : (older as { type: string }).type);
    expect((await connectPairedHub(one, { ...person, generation: 2, keys })).first).toEqual({ type: "superseded" });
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
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true, writes: true });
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
    expect(await hub.reconnect(paired.credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect((await storedGenerations())[0]).toBeGreaterThan(ahead);
    const later = reactionAdded(person.team, person.user);
    await one.slack.send(later);
    expect(await hub.next()).toMatchObject({ type: "event", id: later.event_id });
    const back = await TestHub.connect(one.router.url, keys);
    expect(await back.reconnect(credentialFor(one, keys, ahead))).toEqual({ type: "superseded" });
  });

  test("an older hub is fenced while a newer generation's reconnect waits on the database: its acks are ignored and its claims are retryable, so the newer hub gets the event", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    const newerKeys = await createHubKeys();
    const event = reactionAdded(person.team, person.user);
    const newer = await lockedRow(lockSettings, async () => {
      const hub = await TestHub.connect(one.router.url, newerKeys);
      const ready = hub.reconnect(credentialFor(one, newerKeys, 2));
      await waitForLock();
      await one.slack.send(event);
      older.hub.ack(event.event_id);
      older.hub.claim(event.event_id);
      expect(await older.hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
      return { hub, ready };
    });
    expect(await newer.ready).toEqual({ type: "ready", claims: true, writes: true });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    expect(await older.hub.nextOf("superseded")).toEqual({ type: "superseded" });
  });

  test("a reconnect of the same generation that waits on the database leaves the connected hub its events", async () => {
    const one = await router();
    const connected = await connectPairedHub(one, { ...person, generation: 1 });
    const event = reactionAdded(person.team, person.user);
    await lockedRow(lockSettings, async () => {
      const again = await TestHub.connect(one.router.url, connected.hub.keys);
      void again.reconnect(connected.credential).catch(() => undefined);
      await waitForLock();
      await one.slack.send(event);
      expect(await connected.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    });
  });

  test("events an older hub missed while a newer reconnect waited reach the hub of the stored generation once the database supersedes that reconnect", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    await admin`UPDATE user_settings SET min_generation = 5`;
    const newerKeys = await createHubKeys();
    const event = reactionAdded(person.team, person.user);
    const answer = await lockedRow(lockSettings, async () => {
      const hub = await TestHub.connect(one.router.url, newerKeys);
      const reply = hub.reconnect(credentialFor(one, newerKeys, 2));
      await waitForLock();
      await one.slack.send(event);
      return { reply };
    });
    expect(await answer.reply).toEqual({ type: "superseded" });
    const ownerKeys = await createHubKeys();
    const owner = await TestHub.connect(one.router.url, ownerKeys);
    expect(await owner.reconnect(credentialFor(one, ownerKeys, 5))).toEqual({ type: "ready", claims: true, writes: true });
    expect(await owner.nextOf("event")).toMatchObject({ type: "event", id: event.event_id });
    expect(await older.hub.nextOf("superseded")).toEqual({ type: "superseded" });
  });

  test("a pairing whose generation the database cannot store closes with 1011 and sends no credential", async () => {
    const one = await router();
    await admin.unsafe("CREATE FUNCTION refuse_generation_two() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$");
    await admin.unsafe("CREATE TRIGGER refuse_generation_two BEFORE INSERT OR UPDATE ON user_settings FOR EACH ROW EXECUTE FUNCTION refuse_generation_two()");
    await expect(pairThroughSlack(one, person)).rejects.toThrow("1011");
  });

  test("a pairing issues a generation above one a hub stored after the router picked its candidate", async () => {
    const one = await router();
    const ahead = one.clock.now() + day;
    await admin`INSERT INTO user_settings (team, user_id, min_generation, updated_at) VALUES (${person.team}, ${person.user}, ${ahead}, 0)`;
    const paired = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, paired.keys);
    expect(await hub.reconnect(paired.credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("an older hub's claim whose answer comes while a newer reconnect waits is retryable, not granted", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    await holdMarkInserts();
    const inserts = await admin.reserve();
    const settings = await admin.reserve();
    try {
      await inserts`BEGIN`;
      await inserts`SELECT pg_advisory_xact_lock(42)`;
      older.hub.claim(event.event_id);
      await waitForLock();
      await settings`BEGIN`;
      await lockSettings(settings);
      const newerKeys = await createHubKeys();
      const newer = await TestHub.connect(one.router.url, newerKeys);
      void newer.reconnect(credentialFor(one, newerKeys, 2)).catch(() => undefined);
      await waitForLock(2);
      await inserts`ROLLBACK`;
      expect(await older.hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    } finally {
      await inserts`ROLLBACK`;
      await settings`ROLLBACK`;
      inserts.release();
      settings.release();
    }
  });

  test("a pairing that never connected keeps a lower generation than a replacement issued after a restart with the clock set back", async () => {
    const first = await router();
    const earlier = await pairThroughSlack(first, person);
    first.stop();
    const one = await router(first.clock.now() - 2 * day);
    const later = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, later.keys);
    expect(await hub.reconnect(later.credential)).toEqual({ type: "ready", claims: true, writes: true });
    const abandoned = await TestHub.connect(one.router.url, earlier.keys);
    expect(await abandoned.reconnect(earlier.credential)).toEqual({ type: "superseded" });
  });

  test("a hub's next claim is retryable at once while its last claim's insert still runs after the 5 seconds", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    await holdMarkInserts();
    await holdingMarkInserts(async () => {
      hub.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
      hub.claim(event.event_id);
      expect(await hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    });
  });

  test("a mark sweep waits for the last one to end, so a blocked delete never piles up", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, person);
    await lockedRow((sql) => sql`LOCK TABLE marks IN SHARE MODE`, async () => {
      one.clock.advance(60 * 60_000);
      await waitForLock();
      one.clock.advance(60 * 60_000);
      hub.claim("Ev999999999");
      expect(await hub.next()).toEqual({ type: "claimed", id: "Ev999999999", granted: false });
      const [waiting] = await admin`SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
      expect(Number(waiting?.count)).toBe(1);
    });
  });

  test("a claim the database grants after a newer pairing took over is granted to neither hub, so no hub starts the event twice", async () => {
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
      expect(await hub.reconnect(credentialFor(one, newerKeys, 2))).toEqual({ type: "ready", claims: true, writes: true });
      expect(await older.hub.next()).toEqual({ type: "superseded" });
      expect(await hub.next()).toMatchObject({ type: "event", id: event.event_id });
      return hub;
    });
    await until(async () => (await admin`SELECT id FROM marks`).length === 1);
    newer.claim(event.event_id);
    expect(await newer.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
  });

  test("a claim whose insert commits but whose answer the connection loses is retryable, then granted to the same pairing and refused to a newer one", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await older.hub.nextOf("event");
    dropper.dropAfterCommitOf("COMMIT");
    older.hub.claim(event.event_id);
    expect(await older.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    older.hub.claim(event.event_id);
    expect(await older.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: true });
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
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
    expect(await back.reconnect(older.credential)).toEqual({ type: "ready", claims: true, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    expect(await back.next()).toMatchObject({ type: "event", id: event.event_id });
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
    expect(await back.reconnect(newerCredential)).toEqual({ type: "ready", claims: true, writes: true });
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

  test("every transaction of the router ends once it stays idle for 10 seconds, so a connection whose client stalls cannot hold a row lock longer, and the setting is not a startup parameter", async () => {
    const one = await router();
    await admin.unsafe("CREATE TABLE timeouts_seen (setting TEXT NOT NULL)");
    await admin.unsafe("CREATE FUNCTION note_timeout() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO timeouts_seen VALUES (TG_TABLE_NAME || ' ' || current_setting('idle_in_transaction_session_timeout')); RETURN NEW; END $$");
    await admin.unsafe("CREATE TRIGGER note_timeout BEFORE INSERT ON marks FOR EACH ROW EXECUTE FUNCTION note_timeout()");
    await admin.unsafe("CREATE TRIGGER note_timeout BEFORE INSERT ON user_settings FOR EACH ROW EXECUTE FUNCTION note_timeout()");
    const store = await openStore(databaseUrl, { now: one.clock.now, after: () => () => undefined, counts: createCounts(one.clock.now, () => undefined) });
    const generation = await store.issueGeneration(person, one.clock.now());
    await store.resume(person, generation);
    await store.claim(person, generation, "Ev1", { channel: "C1", ts: "100.1", threadTs: null });
    await store.close();

    expect(await admin`SELECT setting FROM timeouts_seen`).toEqual([{ setting: "user_settings 10s" }, { setting: "user_settings 0" }, { setting: "marks 10s" }]);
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

  test("a reconnect that waits on the database counts as unproven, so the sweep still closes it after its 10 seconds", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(50_000);
    await lockedRow(lockSettings, async () => {
      const again = await TestHub.connect(one.router.url, hub.keys);
      one.clock.advance(8_000);
      const answer = again.reconnect(credential);
      await waitForLock();
      one.clock.advance(2_000);
      expect(answer).rejects.toThrow("1008");
      expect((await again.closed).code).toBe(1008);
    });
  });

  test("a reconnect whose database answer comes after its 10 seconds, between two sweeps, closes with 1008 and never gets ready", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, person);
    await hub.close();
    one.clock.advance(30_000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    one.clock.advance(9_000);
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

  test("a claim whose insert commits after its 5 seconds keeps its mark: the same pairing's retry is granted and a newer pairing's claim is refused", async () => {
    const one = await router();
    const writer = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await writer.hub.nextOf("event");
    await holdMarkInserts();
    await holdingMarkInserts(async () => {
      writer.hub.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect(await writer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false, retryable: true });
    });
    await until(async () => (await admin`SELECT id FROM marks`).length === 1);
    expect(await claimUntilAnswered(writer.hub, event.event_id)).toEqual({ type: "claimed", id: event.event_id, granted: true });
    const newer = await connectPairedHub(one, { ...person, generation: 2 });
    expect(await newer.hub.next()).toMatchObject({ type: "event", id: event.event_id });
    newer.hub.claim(event.event_id);
    expect(await newer.hub.next()).toEqual({ type: "claimed", id: event.event_id, granted: false });
    expect(await admin`SELECT id FROM marks`).toEqual([{ id: event.event_id }]);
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
    expect(await older.reconnect(writer.credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await older.next()).toMatchObject({ type: "event", id: event.event_id });
    await lockedRow(lockMarks, async () => {
      older.claim(event.event_id);
      await waitForLock();
      one.clock.advance(5_000);
      expect((await older.closed).code).toBe(1011);
    });
  });
});

describe("the revoke command on Postgres", () => {
  test("runs only its update, so a transaction that reads the pairings table does not hold it up", async () => {
    const one = await router();
    await connectPairedHub(one, person);
    const revoked = await lockedRow(
      (sql) => sql`SELECT * FROM unmarked_pairings`,
      async () => {
        const command = Bun.spawn(["bun", `${import.meta.dir}/main.ts`, "revoke", person.user], { env: { ...process.env, DATABASE_URL: databaseUrl, HEDGE_ROUTER_ALLOWED_TEAM: person.team }, stdout: "pipe", stderr: "pipe" });
        return { exitCode: await command.exited, stdout: await new Response(command.stdout).text() };
      },
    );
    expect(revoked).toEqual({ exitCode: 0, stdout: `revoked ${person.user}: recorded; connected hubs stop when the router next reads it, within a minute while its database answers, and they pair again to come back\n` });
  });

  test("a check whose answer stalls ends at the 5-second deadline and counts storeFailed, so the next check 30 seconds later cuts a hub revoked meanwhile", async () => {
    const dropper = await startConnectionDropper();
    const one = await router(undefined, dropper.url);
    const paired = await pairThroughSlack(one, person);
    const hub = await TestHub.connect(one.router.url, paired.keys);
    expect(await hub.reconnect(paired.credential)).toMatchObject({ type: "ready" });
    dropper.holdAnswerOf("SELECT");
    one.clock.advance(30_000);
    await until(() => dropper.holdsAnswerOf("SELECT"));
    one.clock.advance(5_000);
    const command = Bun.spawn(["bun", `${import.meta.dir}/main.ts`, "revoke", person.user], { env: { ...process.env, DATABASE_URL: databaseUrl, HEDGE_ROUTER_ALLOWED_TEAM: person.team } });
    expect(await command.exited).toBe(0);
    one.clock.advance(25_000);
    expect(await hub.next()).toEqual({ type: "superseded" });
    dropper.releaseAnswers();
    one.clock.advance(60 * 60_000);
    expect(one.logs.map((line) => JSON.parse(line))[0]).toMatchObject({ storeFailed: 1 });
  });
});

describe("writes on Postgres", () => {
  const marked = async (one: TestRouter, hub: TestHub) => {
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    return event.event_id;
  };

  test("a write finds its own mark, stores the thread once, rechecks consent, and refuses another person's mark", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    const other = await connectPairedHub(one, { team: person.team, user: "U0000000002", writes: true });
    one.slackApi.threadReply("1700000000.000100", "1700000000.000050");
    const id = await marked(one, writer.hub);
    other.hub.send({ type: "write", requestId: "theirs", id, action: "react", emoji: "eyes" });
    expect(await other.hub.nextOf("written")).toEqual({ type: "written", requestId: "theirs", ok: false, code: "denied" });
    writer.hub.send({ type: "write", requestId: "first", id, action: "ephemeral", parts: [{ text: "hi" }] });
    expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "first", ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.thread_ts)).toEqual(["1700000000.000050"]);
    writer.hub.send({ type: "write", requestId: "denied", id, action: "post", text: "hi" });
    expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "denied", ok: false, code: "denied" });
    await admin`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    writer.hub.send({ type: "write", requestId: "posted", id, action: "post", text: "hi" });
    expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "posted", ok: true });
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => call.args.thread_ts)).toEqual(["1700000000.000050"]);
  });

  test("a write whose mark lookup answers while a newer hub's reconnect fences the route is denied, and so is one sent during the fence", async () => {
    const one = await startTestRouter({ databaseUrl });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    const id = await marked(one, writer.hub);
    await lockedRow(lockSettings, async () => {
      await lockedRow((sql) => sql`LOCK TABLE marks IN ACCESS EXCLUSIVE MODE`, async () => {
        writer.hub.send({ type: "write", requestId: "late", id, action: "react", emoji: "eyes" });
        await waitForLock();
        void connectPairedHub(one, { ...person, generation: 2, writes: true }).catch(() => undefined);
        await waitForLock(2);
      });
      expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "late", ok: false, code: "denied" });
      writer.hub.send({ type: "write", requestId: "fenced", id, action: "react", emoji: "eyes" });
      expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "fenced", ok: false, code: "denied" });
    });
    expect(one.slackApi.callsOf("reactions.add")).toEqual([]);
  });
});

describe("sticky statuses on Postgres", () => {
  const statusKey = (n = 1) => n.toString(16).padStart(32, "0");
  const status = (text: string, n = 1) => ({ action: "status", statusKey: statusKey(n), text });
  const place: StatusPlace = { ...person, channel: "C0000000001", rootTs: "1700000000.000100", statusKey: statusKey() };
  const onMessage = (ts: string) => reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "C0000000001", ts }, event_ts: "1700000000.000200" } });
  const marked = async (one: TestRouter, hub: TestHub, event: { event_id: string }) => {
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    return event.event_id;
  };
  const written = async (hub: TestHub, requestId: string, id: string, action: Record<string, unknown>) => {
    hub.send({ type: "write", requestId, id, ...action });
    const { type: _type, requestId: answered, ...answer } = await hub.nextOf("written");
    expect(answered).toBe(requestId);
    return answer;
  };
  const openStatusStore = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const store = await openStore(databaseUrl, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    droppers.push({ stop: () => void store.close() });
    return { store, advance: (ms: number) => (time += ms) };
  };

  test("of two reservations at once exactly one wins, and of ten edit claims at once only the cap and the cooldown let through", async () => {
    const { store, advance } = await openStatusStore();
    expect((await Promise.all(Array.from({ length: 10 }, () => store.reserveStatus(place, "token")))).filter(Boolean)).toHaveLength(1);
    await store.postedStatus(place, "token", "1700000001.000200");
    advance(5_000);
    const cooled = await Promise.all(Array.from({ length: 10 }, () => store.claimStatusEdit(place, 30, 5_000)));
    expect(cooled.filter((claimed) => claimed !== undefined).map((claimed) => claimed?.statusTs)).toEqual(["1700000001.000200"]);
    advance(5_000);
    const capped = await Promise.all(Array.from({ length: 10 }, () => store.claimStatusEdit(place, 3, 0)));
    expect(capped.filter((ts) => ts !== undefined)).toHaveLength(2);
    expect(await store.statusOf(place)).toEqual({ state: "live", statusTs: "1700000001.000200", edits: 3, updatedAt: Date.parse("2026-12-05T10:00:10Z") });
  });

  test("a posting, ambiguous or deleted status outlives the 25 hour mark sweep and goes 32 days after its last change", async () => {
    const { store, advance } = await openStatusStore();
    const ambiguous = { ...place, statusKey: statusKey(2) };
    const deleted = { ...place, statusKey: statusKey(3) };
    for (const one of [place, ambiguous, deleted]) expect(await store.reserveStatus(one, "token")).toBe(true);
    await store.doubtStatus(ambiguous, "token");
    await store.postedStatus(deleted, "token", "1700000001.000200");
    advance(day);
    await store.deletedStatus(deleted);
    advance(26 * 60 * 60_000);
    await store.sweep();
    const states = () => Promise.all([place, ambiguous, deleted].map(async (one) => (await store.statusOf(one))?.state));
    expect(await states()).toEqual(["posting", "ambiguous", "deleted"]);
    advance(statusLifetimeMs - day - 26 * 60 * 60_000);
    await store.sweep();
    expect(await states()).toEqual([undefined, undefined, "deleted"]);
    advance(day);
    await store.sweep();
    expect(await states()).toEqual([undefined, undefined, undefined]);
  });

  test("a second mark in the same Slack thread edits the same status message, and a mark in another thread posts its own", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    await admin`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    one.slackApi.threadReply("1700000000.000600", "1700000000.000100");
    const first = await marked(one, writer.hub, onMessage("1700000000.000100"));
    const reply = await marked(one, writer.hub, onMessage("1700000000.000600"));
    const elsewhere = await marked(one, writer.hub, onMessage("1700000000.000700"));
    expect(await written(writer.hub, "first", first, status("one"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await written(writer.hub, "reply", reply, status("two"))).toEqual({ ok: true });
    expect(await written(writer.hub, "elsewhere", elsewhere, status("three"))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.update").map((call) => call.args.ts)).toEqual(["1700000001.000200"]);
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => call.args.thread_ts)).toEqual(["1700000000.000100", "1700000000.000700"]);
    expect([...(await admin`SELECT root_ts, state, edits FROM mark_status ORDER BY root_ts`)]).toEqual([
      { root_ts: "1700000000.000100", state: "live", edits: 1 },
      { root_ts: "1700000000.000700", state: "live", edits: 0 },
    ]);
  });

  test("edits of several statuses whose claims wait on the database at once still keep to the router's minute budget", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, statusLimits: { updatesPerMinute: 2 } });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    await admin`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    const ids = [await marked(one, writer.hub, onMessage("1700000000.000100")), await marked(one, writer.hub, onMessage("1700000000.000600")), await marked(one, writer.hub, onMessage("1700000000.000700"))];
    for (const n of [1, 2, 3]) expect(await written(writer.hub, `start-${n}`, ids[n - 1]!, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    await lockedRow((sql) => sql`SELECT * FROM mark_status FOR UPDATE`, async () => {
      for (const n of [1, 2, 3]) writer.hub.send({ type: "write", requestId: `edit-${n}`, id: ids[n - 1], ...status("edit", n) });
      await waitForLock(2);
      expect(await writer.hub.nextOf("written")).toMatchObject({ ok: false, code: "rate_limited" });
    });
    expect([await writer.hub.nextOf("written"), await writer.hub.nextOf("written")]).toMatchObject([{ ok: true }, { ok: true }]);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
    expect([...(await admin`SELECT edits FROM mark_status ORDER BY status_key`)].map((row) => Number(row.edits)).toSorted()).toEqual([0, 1, 1]);
  });

  const statusRouter = async (statusLimits?: Partial<StatusLimits>) => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, statusLimits });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    await admin`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    const id = await marked(one, writer.hub, onMessage("1700000000.000100"));
    writer.hub.ack(id);
    return { one, hub: writer.hub, id };
  };
  const shareLockStatuses = (sql: SQL) => sql`LOCK TABLE mark_status IN SHARE MODE`;

  test("an opt-out that lands while the first status's reservation waits on a lock stops the post and removes the reservation", async () => {
    const { one, hub, id } = await statusRouter();
    await lockedRow(shareLockStatuses, async () => {
      hub.send({ type: "write", requestId: "first", id, ...status("one") });
      await waitForLock();
      await admin`UPDATE user_settings SET visible_replies = 0 WHERE user_id = ${person.user}`;
    });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "first", ok: false, code: "denied" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
    expect([...(await admin`SELECT state FROM mark_status`)]).toEqual([]);
  });

  test("a first status whose reservation outlasts its 5 seconds removes the reservation once it commits, so the next write posts", async () => {
    const { one, hub, id } = await statusRouter();
    await admin`CREATE TABLE status_changes (seq SERIAL PRIMARY KEY, operation TEXT NOT NULL, state TEXT NOT NULL)`;
    await admin.unsafe(`CREATE FUNCTION note_status_change() RETURNS trigger AS $$ BEGIN
      INSERT INTO status_changes (operation, state) VALUES (TG_OP, CASE WHEN TG_OP = 'DELETE' THEN OLD.state ELSE NEW.state END);
      RETURN NULL;
    END $$ LANGUAGE plpgsql`);
    await admin`CREATE TRIGGER note_status_change AFTER INSERT OR DELETE ON mark_status FOR EACH ROW EXECUTE FUNCTION note_status_change()`;
    const changes = async () => [...(await admin`SELECT operation, state FROM status_changes ORDER BY seq`)];
    await lockedRow(shareLockStatuses, async () => {
      hub.send({ type: "write", requestId: "slow", id, ...status("one") });
      await waitForLock();
      one.clock.advance(5_000);
      expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "slow", ok: false, code: "unavailable" });
      expect(await changes()).toEqual([]);
    });
    await until(async () => (await changes()).length === 2);
    expect(await changes()).toEqual([
      { operation: "INSERT", state: "posting" },
      { operation: "DELETE", state: "posting" },
    ]);
    expect([...(await admin`SELECT state FROM mark_status`)]).toEqual([]);
    expect(await written(hub, "again", id, status("one"))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
  });

  test("an edit claim that commits after its write ran out of time gives its edit back, so the status's edits never run ahead of its Mute button", async () => {
    const { one, hub, id } = await statusRouter();
    expect(await written(hub, "first", id, status("one"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    await admin`CREATE TABLE status_changes (seq SERIAL PRIMARY KEY, operation TEXT NOT NULL, state TEXT NOT NULL)`;
    await admin.unsafe(`CREATE FUNCTION note_status_change() RETURNS trigger AS $$ BEGIN
      INSERT INTO status_changes (operation, state) VALUES (TG_OP, NEW.edits::text);
      RETURN NULL;
    END $$ LANGUAGE plpgsql`);
    await admin`CREATE TRIGGER note_status_change AFTER UPDATE ON mark_status FOR EACH ROW EXECUTE FUNCTION note_status_change()`;
    await lockedRow(shareLockStatuses, async () => {
      hub.send({ type: "write", requestId: "late", id, ...status("two") });
      await waitForLock();
      one.clock.advance(writeBudgetMs);
      expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "late", ok: false, code: "unavailable" });
    });
    await until(async () => (await admin`SELECT state FROM status_changes`).length >= 2);
    expect([...(await admin`SELECT operation, state FROM status_changes ORDER BY seq`)]).toEqual([
      { operation: "UPDATE", state: "1" },
      { operation: "UPDATE", state: "0" },
    ]);
    expect(await admin`SELECT edits FROM mark_status`).toEqual([{ edits: 0 }]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });

  test("a route fence that lands while an edit claim waits on a lock stops the edit and gives its minute slot back", async () => {
    const { one, hub, id } = await statusRouter({ updatesPerMinute: 1 });
    expect(await written(hub, "first", id, status("one"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    const newerKeys = await createHubKeys();
    let newer: Promise<TestHub> | undefined;
    await lockedRow(shareSettings, async () => {
      await lockedRow(shareLockStatuses, async () => {
        hub.send({ type: "write", requestId: "fenced", id, ...status("two") });
        await waitForLock();
        newer = TestHub.connect(one.router.url, newerKeys).then(async (next) => {
          await next.reconnect(credentialFor(one, newerKeys, 2), { writes: true });
          await next.nextOf("permissions");
          return next;
        });
        await waitForLock(2);
      });
      expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "fenced", ok: false, code: "denied" });
    });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await admin`SELECT edits FROM mark_status`).toEqual([{ edits: 0 }]);
    const next = await newer!;
    const later = await marked(one, next, onMessage("1700000000.000100"));
    one.clock.advance(5_000);
    expect(await written(next, "newer", later, status("three"))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
  });

  test("an edit whose claim waits on a lock while another thread's edit gets Slack's Retry-After makes no Slack call", async () => {
    const { one, hub, id: first } = await statusRouter();
    const other = await marked(one, hub, onMessage("1700000000.000700"));
    const ids = [first, other];
    for (const n of [1, 2]) expect(await written(hub, `start-${n}`, ids[n - 1]!, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "20" });
    const update = one.slackApi.holdBot("chat.update");
    hub.send({ type: "write", requestId: "limited", id: first, ...status("edit", 1) });
    await update.callArrived;
    await lockedRow(shareLockStatuses, async () => {
      hub.send({ type: "write", requestId: "waiting", id: other, ...status("edit", 2) });
      await waitForLock();
      update.release();
      expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "limited", ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 20 seconds before retrying" });
    });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "waiting", ok: false, code: "rate_limited", message: "Slack rate-limited status edits; wait before retrying" });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
  });

  test("an edit's minute slot counts from when it reaches Slack, not from before its claim waited on the database", async () => {
    const { one, hub, id } = await statusRouter({ updatesPerMinute: 1 });
    for (const n of [1, 2]) expect(await written(hub, `start-${n}`, id, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    await lockedRow(shareLockStatuses, async () => {
      hub.send({ type: "write", requestId: "slow", id, ...status("edit", 1) });
      await waitForLock();
      one.clock.advance(4_000);
    });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "slow", ok: true });
    one.clock.advance(57_000);
    expect(await written(hub, "inside", id, status("edit", 2))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 1 status edits per minute" });
    one.clock.advance(4_000);
    expect(await written(hub, "after", id, status("edit", 2))).toEqual({ ok: true });
  });

  test("a status write that waits behind another write of the same status is denied when a newer hub's reconnect fences the route before its own mark lookup answers", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, statusLimits: { editCooldownMs: 0 } });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    await admin`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    one.slackApi.threadReply("1700000000.000600", "1700000000.000100");
    const first = await marked(one, writer.hub, onMessage("1700000000.000100"));
    const second = await marked(one, writer.hub, onMessage("1700000000.000600"));
    const post = one.slackApi.holdBot("chat.postMessage");
    writer.hub.send({ type: "write", requestId: "first", id: first, ...status("one") });
    await post.callArrived;
    const lookup = one.slackApi.holdBot("reactions.get");
    writer.hub.send({ type: "write", requestId: "queued", id: second, ...status("two") });
    await lookup.callArrived;
    lookup.release();
    await until(async () => (await admin`SELECT thread_ts FROM marks WHERE id = ${second}`)[0]?.thread_ts === "1700000000.000100");
    await lockedRow(lockSettings, async () => {
      await lockedRow((sql) => sql`LOCK TABLE marks IN ACCESS EXCLUSIVE MODE`, async () => {
        post.release();
        expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "first", ok: true });
        await waitForLock();
        void connectPairedHub(one, { ...person, generation: 2, writes: true }).catch(() => undefined);
        await waitForLock(2);
      });
      expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "queued", ok: false, code: "denied" });
    });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
  });
});

describe("the App Home on Postgres", () => {
  const click = (one: TestRouter, value: string, actionTs: string) => one.slack.interact(homeClick(person.team, person.user, value, actionTs));

  test("two clicks that wait on the same locked row end with the later action time, whichever commits first, and the hub hears only committed changes", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub, permissions } = await connectPairedHub(one, { ...person, writes: true });
    expect(permissions).toEqual({ visibleReplies: false });
    expect((await click(one, "on", "1700000001.000001")).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const answers = await lockedRow(lockSettings, async () => {
      const later = click(one, "off", "1700000003.000001");
      const earlier = click(one, "on", "1700000002.000001");
      await waitForLock(2);
      return [later, earlier];
    });
    expect((await Promise.all(answers)).map((answer) => answer.status)).toEqual([200, 200]);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: false } });
    await one.slack.send(reactionAdded(person.team, person.user));
    expect((await hub.next()).type).toBe("event");
    const held = one.slackApi.holdBot("views.publish");
    await one.slack.send(homeOpened(person.team, person.user));
    await held.callArrived;
    held.release();
    const view = JSON.parse(one.slackApi.callsOf("views.publish").at(-1)?.args.view ?? "{}");
    expect(view.blocks.map((block: { text: { text: string } }) => block.text.text)).toEqual(["Your hub is connected.", "Allow Hedge to post visible replies in threads you react to or mention @Hedge in.\nVisible replies are off.", "<https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=home|How the Hedge app works> · <https://posthog.github.io/hedge/?utm_source=slack&amp;utm_content=home|What is Hedge?>"]);
  });

  test("a click whose update waits 2.5 seconds on a locked row answers 500 within Slack's 3 seconds, and once it commits the hub and the Home tab learn the stored choice", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const published = one.slackApi.holdBot("views.publish");
    await lockedRow(lockSettings, async () => {
      const answer = click(one, "on", "1700000001.000001");
      await waitForLock();
      one.clock.advance(2_500);
      expect((await answer).status).toBe(500);
    });
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    await published.callArrived;
    published.release();
    const view = JSON.parse(one.slackApi.callsOf("views.publish").at(-1)?.args.view ?? "{}");
    expect(view.blocks.find((block: { accessory?: unknown }) => block.accessory).text.text).toEndWith("Visible replies are on.");
    await hub.close();
    expect((await connectPairedHub(one, { ...person, generation: 2, writes: true })).permissions).toEqual({ visibleReplies: true });
  });

  test("a click whose connection drops after the commit answers 500, and the router reads the stored choice back for the hub and the Home tab", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    const published = one.slackApi.holdBot("views.publish");
    dropper.dropAfterCommitOf("UPDATE 1");
    expect((await click(one, "on", "1700000001.000001")).status).toBe(500);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    await published.callArrived;
    published.release();
    const view = JSON.parse(one.slackApi.callsOf("views.publish").at(-1)?.args.view ?? "{}");
    expect(view.blocks.find((block: { accessory?: unknown }) => block.accessory).text.text).toEndWith("Visible replies are on.");
  });

  test("a click whose answer is lost, and whose read-back fails too, reaches the hub and the Home tab when the person clicks the same button again", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    dropper.holdAnswerOf("UPDATE 1");
    const lost = click(one, "on", "1700000001.000001");
    await until(() => dropper.holdsAnswerOf("UPDATE 1"));
    one.clock.advance(2_500);
    expect((await lost).status).toBe(500);
    dropper.dropAfterCommitOf("SELECT 1");
    dropper.dropAnswersOf("UPDATE 1");
    await until(async () => !(await dropper.isArmed()));
    expect(one.slackApi.callsOf("views.publish")).toHaveLength(0);
    const published = one.slackApi.holdBot("views.publish");
    expect((await click(one, "on", "1700000001.000001")).status).toBe(200);
    await published.callArrived;
    published.release();
    await one.slack.send(reactionAdded(person.team, person.user));
    expect(await hub.next()).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const view = JSON.parse(one.slackApi.callsOf("views.publish").at(-1)?.args.view ?? "{}");
    expect(view.blocks.find((block: { accessory?: unknown }) => block.accessory).text.text).toEndWith("Visible replies are on.");
  });

  test("a click whose committed answer reaches the router after a newer click's never turns the hub back to the older choice", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    dropper.holdAnswerOf("UPDATE 1");
    const older = click(one, "on", "1700000001.000001");
    await until(dropper.holdsAnAnswer);
    one.clock.advance(2_500);
    expect((await older).status).toBe(500);
    const published = one.slackApi.holdBot("views.publish");
    expect((await click(one, "off", "1700000002.000001")).status).toBe(200);
    await published.callArrived;
    dropper.releaseAnswers();
    published.release();
    const next = one.slackApi.holdBot("views.publish");
    await next.callArrived;
    next.release();
    await one.slack.send(reactionAdded(person.team, person.user));
    expect((await hub.next()).type).toBe("event");
    await hub.close();
    expect((await connectPairedHub(one, { ...person, generation: 2, writes: true })).permissions).toEqual({ visibleReplies: false });
  });

  test("a hub that attaches after two clicks whose answers came back in reverse order during its reconnect gets the newer click", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    await connectPairedHub(one, { ...person, generation: 1, writes: true });
    dropper.holdAnswerOf("INSERT 0 1");
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    const ready = newer.reconnect(credentialFor(one, newerKeys, 2), { writes: true });
    await until(() => dropper.holdsAnswerOf("INSERT 0 1"));
    dropper.holdAnswerOf("UPDATE 1");
    const older = click(one, "on", "1700000001.000001");
    await until(() => dropper.holdsAnswerOf("UPDATE 1"));
    one.clock.advance(2_500);
    expect((await older).status).toBe(500);
    const published = one.slackApi.holdBot("views.publish");
    expect((await click(one, "off", "1700000002.000001")).status).toBe(200);
    await published.callArrived;
    dropper.dropAfterCommitOf("SELECT 1");
    dropper.releaseAnswers("UPDATE 1");
    published.release();
    await until(async () => !(await dropper.isArmed()));
    dropper.releaseAnswers("INSERT 0 1");
    expect(await ready).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
    expect(await newer.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: false } });
  });

  test("an older pairing's hub whose reconnect finishes while a newer pairing's reconnect waits on the database is told to try again, before any ready or permissions", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    const keys = await createHubKeys();
    const first = await connectPairedHub(one, { ...person, generation: 1, keys, writes: true });
    await first.hub.close();
    dropper.holdAnswerOf("INSERT 0 1");
    const again = await TestHub.connect(one.router.url, keys);
    const olderAnswer = again.reconnect(first.credential, { writes: true }).catch((error: Error) => error.message);
    await until(() => dropper.holdsAnswerOf("INSERT 0 1"));
    dropper.holdAnswerOf("INSERT 0 1");
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    const ready = newer.reconnect(credentialFor(one, newerKeys, 2), { writes: true });
    await until(() => dropper.holdsAnswerOf("INSERT 0 1", 2));
    dropper.releaseFirstAnswerOf("INSERT 0 1");
    expect(await olderAnswer).toBe("the router closed the hub socket (1011 store)");
    dropper.releaseAnswers("INSERT 0 1");
    expect(await ready).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
  });

  test("a click while a newer pairing's reconnect waits on the database tells the hub it replaces nothing, and the newer hub hears the click once it attaches", async () => {
    const dropper = await startConnectionDropper();
    const one = await startTestRouter({ databaseUrl: dropper.url, allowVisibleReplies: true });
    started.push(one);
    const older = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    dropper.holdAnswerOf("INSERT 0 1");
    const newerKeys = await createHubKeys();
    const newer = await TestHub.connect(one.router.url, newerKeys);
    const ready = newer.reconnect(credentialFor(one, newerKeys, 2), { writes: true });
    await until(dropper.holdsAnAnswer);
    expect((await click(one, "on", "1700000001.000001")).status).toBe(200);
    dropper.releaseAnswers();
    expect(await ready).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
    expect(await newer.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect(await older.hub.next().then((frame) => frame.type, () => "closed")).toBe("superseded");
  });

  test("a reply to a person no longer in the channel ends the mark, so later writes are denied and its id stays taken through the router's next mark sweep", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const writer = await connectPairedHub(one, { ...person, writes: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await writer.hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const first = reactionAdded(person.team, person.user);
    await one.slack.send(first);
    await writer.hub.nextOf("event");
    writer.hub.claim(first.event_id);
    expect(await writer.hub.nextOf("claimed")).toMatchObject({ granted: true });
    writer.hub.ack(first.event_id);
    one.clock.advance(25 * markSweepIntervalMs - 60_000);
    const event = appMention(person.team, person.user);
    await one.slack.send(event);
    await writer.hub.nextOf("event");
    writer.hub.claim(event.event_id);
    expect(await writer.hub.nextOf("claimed")).toMatchObject({ granted: true });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    writer.hub.send({ type: "write", requestId: "gone", id: event.event_id, action: "ephemeral", parts: [{ text: "hi" }] });
    expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "gone", ok: false, code: "unavailable" });
    one.clock.advance(60_000);
    await until(async () => (await admin`SELECT id FROM marks WHERE id = ${first.event_id}`).length === 0);
    writer.hub.send({ type: "write", requestId: "after", id: event.event_id, action: "post", text: "hi" });
    expect(await writer.hub.nextOf("written")).toEqual({ type: "written", requestId: "after", ok: false, code: "denied" });
    writer.hub.claim(event.event_id);
    expect(await writer.hub.nextOf("claimed")).toMatchObject({ granted: false });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });
});

describe("marks of messages sent from the shortcut on Postgres", () => {
  test("live only in their own table, which a router of the release before never reads, stay private with visible replies on, end on a gone person, and go with the mark sweep", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true, shortcuts: true });
    await admin`UPDATE user_settings SET visible_replies = 1`;
    expect((await one.slack.interact(messageShortcut(person.team, person.user))).status).toBe(200);
    const nonce = String(JSON.parse(one.slackApi.callsOf("views.open")[0]?.args.view ?? "{}").private_metadata);
    expect((await one.slack.interact(viewSubmission(person.team, person.user, nonce))).status).toBe(200);
    const { id } = await hub.nextOf("event");
    expect(id).toBe("shortcut:V0000000002");
    hub.claim(id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id, granted: true });
    hub.claim(id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id, granted: true });
    expect(await admin`SELECT id FROM marks`).toEqual([]);
    expect(await admin`SELECT id, team, user_id, channel, ts, thread_ts FROM shortcut_marks`).toEqual([{ id, team: person.team, user_id: person.user, channel: "C0000000001", ts: "1700000000.000100", thread_ts: "" }]);
    hub.send({ type: "write", requestId: "post", id, action: "post", text: "hi" });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "post", ok: false, code: "denied" });
    hub.send({ type: "write", requestId: "note", id, action: "ephemeral", parts: [{ text: "Sent" }] });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "note", ok: true });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    hub.send({ type: "write", requestId: "gone", id, action: "ephemeral", parts: [{ text: "Sent" }] });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "gone", ok: false, code: "unavailable" });
    expect((await admin`SELECT expires_at FROM shortcut_marks`).map((row: { expires_at: unknown }) => Number(row.expires_at))).toEqual([0]);
    hub.send({ type: "write", requestId: "after", id, action: "ephemeral", parts: [{ text: "Sent" }] });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: "after", ok: false, code: "denied" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
    const sweeper = await openStore(databaseUrl, { now: () => one.clock.now() + markLifetimeMs, after: () => () => undefined, counts: createCounts(one.clock.now, () => undefined) });
    await sweeper.sweep();
    await sweeper.close();
    expect(await admin`SELECT id FROM shortcut_marks`).toEqual([]);
  });
});

describe("muted threads on Postgres", () => {
  const place: ThreadPlace = { ...person, channel: "C0000000001", rootTs: "1700000000.000100" };
  const unmuteKey = (n: number) => n.toString(16).padStart(32, "0");
  const start = Date.parse("2026-12-05T10:00:00Z");
  const openMuteStore = async () => {
    let time = start;
    const store = await openStore(databaseUrl, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    droppers.push({ stop: () => void store.close() });
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    expect(await store.claim(person, 1, "Ev0000000001", { channel: place.channel, ts: place.rootTs, threadTs: "" })).toBe("inserted");
    return { store, writer: { ...person, generation: 1, id: "Ev0000000001" }, advance: (ms: number) => (time += ms) };
  };

  test("of many clicks at once exactly one mutes, and of many retries of one unmute beside a click of the old epoch the thread ends unmuted at the next epoch", async () => {
    const { store, writer } = await openMuteStore();
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => store.muteThread(place, 0)));
    expect(outcomes.filter((outcome) => outcome === "muted")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "already")).toHaveLength(9);
    await Promise.all([...Array.from({ length: 5 }, () => store.unmuteThread(writer, place, unmuteKey(1))), store.muteThread(place, 0)]);
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("remuted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
    expect(await store.muteOf({ ...place, rootTs: "1700000000.000500" })).toEqual({ muted: false, epoch: 0 });
  });

  test("an unmute and an edit claim check the opt-in and the pairing in their own statement", async () => {
    const { store, writer, advance } = await openMuteStore();
    const statusPlace = { ...place, statusKey: "a".repeat(32) };
    expect(await store.reserveStatus(statusPlace, "token")).toBe(true);
    await store.postedStatus(statusPlace, "token", "1700000001.000200");
    expect(await store.muteThread(place, 0)).toBe("muted");
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toBeUndefined();
    await admin`UPDATE user_settings SET visible_replies = 0`;
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("refused");
    await admin`UPDATE user_settings SET visible_replies = 1, min_generation = 2`;
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("refused");
    await admin`UPDATE user_settings SET min_generation = 1`;
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("unmuted");
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toMatchObject({ statusTs: "1700000001.000200", edits: 1, epoch: start + 5_000 });
  });

  test("a channel ID change keeps a mute and the higher epoch where both IDs hold the thread", async () => {
    const { store, writer } = await openMuteStore();
    expect(await store.muteThread({ ...place, channel: "G0000000001" }, 0)).toBe("muted");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("unmuted");
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
    expect(await admin`SELECT channel FROM muted_threads`).toEqual([{ channel: "C0000000001" }]);
  });

  test("keeps every unmuteKey, so a late retry of an older key after a newer unmute and a new mute never clears that mute", async () => {
    const { store, writer } = await openMuteStore();
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("unmuted");
    expect(await store.unmuteThread(writer, place, unmuteKey(2))).toBe("unmuted");
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await Promise.all([store.unmuteThread(writer, place, unmuteKey(1)), store.unmuteThread(writer, place, unmuteKey(2))])).toEqual(["remuted", "remuted"]);
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
    expect((await admin`SELECT unmute_key FROM unmute_keys ORDER BY unmute_key`).map((row: { unmute_key: string }) => row.unmute_key)).toEqual([unmuteKey(1), unmuteKey(2)]);
  });

  test("a channel ID change moves the row as a mute committed while the move waited on its lock left it, and chains of changes keep one hop", async () => {
    const { store } = await openMuteStore();
    const oldPlace = { ...place, channel: "G0000000001" };
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    await admin`UPDATE muted_threads SET muted = 0, epoch = 4`;
    const holder = await admin.reserve();
    try {
      await holder`BEGIN`;
      await holder`UPDATE muted_threads SET muted = 1, updated_at = updated_at + 1 WHERE channel = 'G0000000001'`;
      const moving = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await waitForLock();
      await holder`COMMIT`;
      expect(await moving).toEqual({ moved: 1, to: "C0000000001" });
    } finally {
      holder.release();
    }
    expect(await admin`SELECT channel, muted, epoch FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 1, epoch: "4" }]);
    expect(await store.moveMutedChannel(person.team, "C0000000001", "C0000000002", 200)).toEqual({ moved: 1, to: "C0000000002" });
    expect(await admin`SELECT old_channel, new_channel, event_order FROM channel_aliases ORDER BY old_channel`).toEqual([
      { old_channel: "C0000000001", new_channel: "C0000000002", event_order: "200" },
      { old_channel: "G0000000001", new_channel: "C0000000002", event_order: "200" },
    ]);
    expect(await store.muteOf(oldPlace)).toEqual({ muted: true, epoch: 4 });
  });

  const oldPlace = { ...place, channel: "G0000000001" };
  const pauseInsertsInto = async (table: "muted_threads" | "unmute_keys" | "channel_aliases" | "bot_posts" | "channel_post_grants") => {
    await admin.unsafe("CREATE FUNCTION pause_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(43); RETURN NEW; END $$");
    await admin.unsafe(`CREATE TRIGGER pause_insert AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION pause_insert()`);
  };
  const oldMark = async (store: Awaited<ReturnType<typeof openMuteStore>>["store"]) => {
    expect(await store.claim(person, 1, "Ev0000000002", { channel: oldPlace.channel, ts: place.rootTs, threadTs: "" })).toBe("inserted");
    return { ...person, generation: 1, id: "Ev0000000002" };
  };

  test("a channel ID change waits for a first mute of the old ID that is still in flight, so the mute moves to the new ID and is never left behind", async () => {
    const { store } = await openMuteStore();
    await pauseInsertsInto("muted_threads");
    const results = await pausing(async (release) => {
      const muting = store.muteThread(oldPlace, 0);
      await waitForLock();
      const moving = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await blockedOrSettled(moving, 2);
      await release();
      return Promise.all([muting, moving]);
    });
    expect(results).toEqual(["muted", { moved: 1, to: "C0000000001" }]);
    expect(await admin`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 1 }]);
    expect(await store.muteOf(oldPlace)).toEqual({ muted: true, epoch: 0 });
  });

  test("an unmute that starts while a channel ID change is in flight waits for it and unmutes the thread at the new ID", async () => {
    const { store } = await openMuteStore();
    const writer = await oldMark(store);
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    await pauseInsertsInto("muted_threads");
    const results = await pausing(async (release) => {
      const moving = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await waitForLock();
      const unmuting = store.unmuteThread(writer, oldPlace, unmuteKey(1));
      await blockedOrSettled(unmuting, 2);
      await release();
      return Promise.all([moving, unmuting]);
    });
    expect(results).toEqual([{ moved: 1, to: "C0000000001" }, "unmuted"]);
    expect(await admin`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 0 }]);
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
  });

  test("a change G1 to C1 and a change back C1 to G1 at once end in one alias, never a loop", async () => {
    const { store } = await openMuteStore();
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    await pauseInsertsInto("channel_aliases");
    const results = await pausing(async (release) => {
      const forward = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await waitForLock();
      const back = store.moveMutedChannel(person.team, "C0000000001", "G0000000001", 200);
      await blockedOrSettled(back, 2);
      await release();
      return Promise.all([forward, back]);
    });
    expect(results).toEqual([{ moved: 1, to: "C0000000001" }, { moved: 1, to: "G0000000001" }]);
    expect(await admin`SELECT old_channel, new_channel, event_order FROM channel_aliases`).toEqual([{ old_channel: "C0000000001", new_channel: "G0000000001", event_order: "200" }]);
    expect(await admin`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "G0000000001", muted: 1 }]);
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 0 });
  });

  test("an unmute waits on an opt-out or a revocation still in flight and then refuses, so neither can be passed by an unmute that read the older settings", async () => {
    const { store, writer } = await openMuteStore();
    expect(await store.muteThread(place, 0)).toBe("muted");
    for (const [n, change] of ["visible_replies = 0", "min_generation = 2"].entries()) {
      const holder = await admin.reserve();
      try {
        await holder`BEGIN`;
        await holder.unsafe(`UPDATE user_settings SET ${change}`);
        const unmuting = store.unmuteThread(writer, place, unmuteKey(n + 1));
        await blockedOrSettled(unmuting);
        await holder`COMMIT`;
        expect(await unmuting).toBe("refused");
      } finally {
        holder.release();
      }
      await admin`UPDATE user_settings SET visible_replies = 1, min_generation = 1`;
      expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 0 });
    }
  });

  test("an opt-out waits for two unmutes of the same key that are in flight, with no deadlock, and the next unmute refuses", async () => {
    const { store, writer } = await openMuteStore();
    expect(await store.muteThread(place, 0)).toBe("muted");
    await pauseInsertsInto("unmute_keys");
    const results = await pausing(async (release) => {
      const first = store.unmuteThread(writer, place, unmuteKey(1));
      await waitForLock();
      const second = store.unmuteThread(writer, place, unmuteKey(1));
      await blockedOrSettled(second, 2);
      let optedOut = false;
      const optOut = store.chooseVisibleReplies(person, false, 2).finally(() => (optedOut = true));
      await blockedOrSettled(optOut, 3);
      expect(optedOut).toBe(false);
      await release();
      return Promise.all([first, second, optOut]);
    });
    expect(results).toEqual(["unmuted", "unmuted", { visibleReplies: false, actionTs: 2 }]);
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.unmuteThread(writer, place, unmuteKey(2))).toBe("refused");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
  });

  test("an unmute moves the epoch to at least its own time, so after the 32 day sweep a new mute and unmute never give back an epoch an older button carries", async () => {
    const { store, writer, advance } = await openMuteStore();
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, unmuteKey(1))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    advance(statusLifetimeMs);
    await store.sweep();
    expect(await admin`SELECT * FROM muted_threads`).toEqual([]);
    advance(3 * day);
    expect(await store.claim(person, 1, "Ev0000000003", { channel: place.channel, ts: place.rootTs, threadTs: "" })).toBe("inserted");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread({ ...writer, id: "Ev0000000003" }, place, unmuteKey(2))).toBe("unmuted");
    expect(await store.muteThread(place, start)).toBe("stale");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start + statusLifetimeMs + 3 * day });
  });

  test("a mute row outlives the 25 hour mark sweep and goes 32 days after its last change", async () => {
    const { store, advance } = await openMuteStore();
    expect(await store.muteThread(place, 0)).toBe("muted");
    advance(26 * 60 * 60_000);
    await store.sweep();
    expect((await store.muteOf(place)).muted).toBe(true);
    advance(statusLifetimeMs - 26 * 60 * 60_000);
    await store.sweep();
    expect(await admin`SELECT * FROM muted_threads`).toEqual([]);
  });

  test("an owner's click on a status mutes the thread for every visible write, and a click that waits 2.5 seconds on a lock answers 500 and still mutes once it commits", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true, threadMute: true });
    await admin`UPDATE user_settings SET visible_replies = 1`;
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    const written = async (requestId: string, action: Record<string, unknown>) => {
      hub.send({ type: "write", requestId, id: event.event_id, ...action });
      const { type: _type, requestId: answered, ...answer } = await hub.nextOf("written");
      expect(answered).toBe(requestId);
      return answer;
    };
    expect(await written("status", { action: "status", statusKey: "a".repeat(32), text: "working" })).toEqual({ ok: true });
    const value = signMute(muteKeyOf(one.credentialKey), { place, epoch: 0, revision: 0, issuedAt: issuedAtOf(one.clock.now()) });
    const confirmed = one.slackApi.holdBot("chat.postEphemeral");
    await lockedRow((sql) => sql`LOCK TABLE muted_threads IN ACCESS EXCLUSIVE MODE`, async () => {
      const answer = one.slack.interact(muteClick(person.team, person.user, value, "1700000002.000100", { container: { type: "message", is_ephemeral: true, thread_ts: place.rootTs }, message: undefined }));
      await waitForLock();
      one.clock.advance(2_500);
      expect((await answer).status).toBe(500);
    });
    await confirmed.callArrived;
    confirmed.release();
    expect(await written("post", { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied", message: "muted by owner" });
    expect(await written("react", { action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "denied", message: "muted by owner" });
    expect(await written("unmute", { action: "unmute", unmuteKey: unmuteKey(1) })).toEqual({ ok: true });
    expect(await written("again", { action: "post", text: "hi" })).toEqual({ ok: true });
  });
  const botPost = (channel: string, messageTs: string) => ({ team: person.team, channel, messageTs, user: person.user, rootTs: place.rootTs, kind: "post" as const, statusKey: null, broadcast: false, hasMute: false });

  test("the bot_posts table keeps no text, and a channel ID change waits for a post row of the old ID still in flight, so the row moves to the new ID", async () => {
    const { store } = await openMuteStore();
    expect((await admin`SELECT column_name FROM information_schema.columns WHERE table_name = 'bot_posts' ORDER BY ordinal_position`).map((row: { column_name: string }) => row.column_name)).toEqual(["team", "channel", "message_ts", "user_id", "root_ts", "kind", "status_key", "broadcast", "has_mute", "created_at"]);
    await pauseInsertsInto("bot_posts");
    const results = await pausing(async (release) => {
      const recording = store.recordBotPost(botPost("G0000000001", "1700000100.000001"));
      await waitForLock();
      const moving = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await blockedOrSettled(moving, 2);
      await release();
      return Promise.all([recording, moving]);
    });
    expect(results[1]).toEqual({ moved: 0, to: "C0000000001" });
    expect(await admin`SELECT channel, message_ts FROM bot_posts`).toEqual([{ channel: "C0000000001", message_ts: "1700000100.000001" }]);
    expect(await store.botPostOf(person.team, "G0000000001", "1700000100.000001")).toEqual({ ...botPost("C0000000001", "1700000100.000001"), createdAt: start });
  });

  test("a broadcast mark after a channel ID change finds a bot post by its old or its new ID and marks only that post", async () => {
    const { store } = await openMuteStore();
    await store.recordBotPost(botPost("G0000000001", "1700000100.000001"));
    await store.recordBotPost(botPost("G0000000001", "1700000100.000002"));
    await store.recordBotPost(botPost("C0000000002", "1700000100.000001"));
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toMatchObject({ to: "C0000000001" });
    expect(await store.markReplyBroadcast(person.team, "G0000000001", "1700000100.000001")).toBe("marked");
    expect(await store.markReplyBroadcast(person.team, "C0000000001", "1700000100.000001")).toBe("already");
    expect(await store.markReplyBroadcast(person.team, "C0000000001", "1700000100.999999")).toBe("missing");
    expect(await admin`SELECT channel, message_ts, broadcast FROM bot_posts ORDER BY channel, message_ts`).toEqual([
      { channel: "C0000000001", message_ts: "1700000100.000001", broadcast: 1 },
      { channel: "C0000000001", message_ts: "1700000100.000002", broadcast: 0 },
      { channel: "C0000000002", message_ts: "1700000100.000001", broadcast: 0 },
    ]);
    await store.clearReplyBroadcast(person.team, "G0000000001", "1700000100.000001");
    expect(await store.botPostOf(person.team, "C0000000001", "1700000100.000001")).toMatchObject({ broadcast: false });
    expect(await store.markReplyBroadcast(person.team, "C0000000001", "1700000100.000001")).toBe("marked");
    expect(await store.markReplyBroadcast(person.team, "C0000000001", "1700000100.000002")).toBe("marked");
    expect(await store.botPostOf(person.team, "G0000000001", "1700000100.000002")).toEqual({ ...botPost("C0000000001", "1700000100.000002"), broadcast: true, createdAt: start });
    expect(await store.botPostOf(person.team, "C0000000002", "1700000100.000001")).toMatchObject({ broadcast: false });
  });

  test("a channel ID change waits for an Allow of the old ID still in flight, so channel posts stay allowed at the new ID", async () => {
    const { store } = await openMuteStore();
    await pauseInsertsInto("channel_post_grants");
    const results = await pausing(async (release) => {
      const allowing = store.toggleChannelPosts(oldPlace, 0, 0, true);
      await waitForLock();
      const moving = store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100);
      await blockedOrSettled(moving, 2);
      await release();
      return Promise.all([allowing, moving]);
    });
    expect(results).toEqual([{ outcome: "allowed", allowed: true, epoch: start, muteEpoch: 0, channel: "G0000000001" }, { moved: 0, to: "C0000000001" }]);
    expect(await admin`SELECT channel, allowed FROM channel_post_grants`).toEqual([{ channel: "C0000000001", allowed: 1 }]);
  });

  test("of many Allow clicks at once exactly one allows, and an Allow racing a mute never leaves channel posts allowed on a muted thread", async () => {
    const { store } = await openMuteStore();
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => store.toggleChannelPosts(place, 0, 0, true)));
    expect(outcomes.filter((toggle) => toggle.outcome === "allowed")).toHaveLength(1);
    expect(outcomes.filter((toggle) => toggle.outcome === "already")).toHaveLength(9);
    for (let round = 1; round <= 5; round += 1) {
      const thread = { ...place, rootTs: `1700000000.00020${round}` };
      const [mute, ...toggles] = await Promise.all([store.muteThread(thread, 0), ...Array.from({ length: 5 }, () => store.toggleChannelPosts(thread, 0, 0, true))]);
      expect(mute).toBe("muted");
      expect(toggles.every((toggle) => ["allowed", "already", "muted", "stale"].includes(toggle.outcome))).toBe(true);
      expect(await admin`SELECT allowed FROM channel_post_grants WHERE thread_ts = ${thread.rootTs}`).toEqual([{ allowed: 0 }]);
    }
  });

  test("the sweep skips a bot post or a grant row another transaction holds, so it never waits on it, and deletes the rest past 32 days", async () => {
    const { store, advance } = await openMuteStore();
    await store.recordBotPost(botPost("C0000000001", "1700000100.000001"));
    await store.recordBotPost(botPost("C0000000001", "1700000100.000002"));
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts({ ...place, rootTs: "1700000000.000900" }, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    advance(statusLifetimeMs);
    await lockedRow(
      async (sql) => {
        await sql`SELECT * FROM bot_posts WHERE message_ts = '1700000100.000001' FOR UPDATE`;
        await sql`SELECT * FROM channel_post_grants WHERE thread_ts = ${place.rootTs} FOR UPDATE`;
      },
      () => store.sweep(),
    );
    expect(await admin`SELECT message_ts FROM bot_posts`).toEqual([{ message_ts: "1700000100.000001" }]);
    expect(await admin`SELECT thread_ts FROM channel_post_grants`).toEqual([{ thread_ts: place.rootTs }]);
    await store.sweep();
    expect(await admin`SELECT * FROM bot_posts`).toEqual([]);
    expect(await admin`SELECT * FROM channel_post_grants`).toEqual([]);
  });

  test("a mute stops channel posts in its own transaction, and a channel ID change stops them where the moved mute lands", async () => {
    const { store } = await openMuteStore();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await admin`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
    const other = { ...place, rootTs: "1700000000.000900" };
    expect(await store.toggleChannelPosts(other, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.muteThread({ ...other, channel: "G0000000001" }, 0)).toBe("muted");
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await admin`SELECT thread_ts, allowed FROM channel_post_grants ORDER BY thread_ts`).toEqual([
      { thread_ts: place.rootTs, allowed: 0 },
      { thread_ts: other.rootTs, allowed: 0 },
    ]);
  });
  test("an Allow holds the owner's settings row, so an App Home opt-out that starts while it runs waits for it and commits after it", async () => {
    const { store } = await openMuteStore();
    await pauseInsertsInto("channel_post_grants");
    let optedOut = false;
    const results = await pausing(async (release) => {
      const allowing = store.toggleChannelPosts(place, 0, 0, true);
      await waitForLock();
      const optingOut = store.chooseVisibleReplies(person, false, 2).then((choice) => {
        optedOut = true;
        return choice;
      });
      await blockedOrSettled(optingOut, 2);
      expect(optedOut).toBe(false);
      await release();
      return Promise.all([allowing, optingOut]);
    });
    expect(results).toEqual([{ outcome: "allowed", allowed: true, epoch: start, muteEpoch: 0, channel: "C0000000001" }, { visibleReplies: false, actionTs: 2 }]);
    expect(await store.toggleChannelPosts({ ...place, rootTs: "1700000000.000900" }, 0, 0, true)).toMatchObject({ outcome: "optedOut" });
  });

  test("an Allow and a mute of one thread run one after the other in either order, so the thread never ends muted with channel posts allowed", async () => {
    const { store } = await openMuteStore();
    await pauseInsertsInto("channel_post_grants");
    const allowFirst = await pausing(async (release) => {
      const allowing = store.toggleChannelPosts(place, 0, 0, true);
      await waitForLock();
      const muting = store.muteThread(place, 0);
      await blockedOrSettled(muting, 2);
      await release();
      return Promise.all([allowing, muting]);
    });
    expect(allowFirst).toEqual([{ outcome: "allowed", allowed: true, epoch: start, muteEpoch: 0, channel: "C0000000001" }, "muted"]);
    expect(await admin`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
    const other = { ...place, rootTs: "1700000000.000900" };
    const muteFirst = await pausing(async (release) => {
      const muting = store.muteThread(other, 0);
      await waitForLock();
      const allowing = store.toggleChannelPosts(other, 0, 0, true);
      await blockedOrSettled(allowing, 2);
      await release();
      return Promise.all([muting, allowing]);
    });
    expect(muteFirst).toEqual(["muted", { outcome: "muted", allowed: false, epoch: start, muteEpoch: 0, channel: "C0000000001" }]);
    expect(await admin`SELECT thread_ts, allowed FROM channel_post_grants ORDER BY thread_ts`).toEqual([
      { thread_ts: place.rootTs, allowed: 0 },
      { thread_ts: other.rootTs, allowed: 0 },
    ]);
  });

  test("an edit claim that starts while a mute is still in flight waits for it and spends no edit", async () => {
    const { store, writer, advance } = await openMuteStore();
    const statusPlace = { ...place, statusKey: "a".repeat(32) };
    expect(await store.reserveStatus(statusPlace, "token")).toBe(true);
    await store.postedStatus(statusPlace, "token", "1700000001.000200");
    advance(5_000);
    await pauseInsertsInto("channel_post_grants");
    const [muting, claimed] = await pausing(async (release) => {
      const mute = store.muteThread(place, 0);
      await waitForLock();
      const claim = store.claimStatusEdit(statusPlace, 30, 5_000, writer);
      await blockedOrSettled(claim, 2);
      await release();
      return Promise.all([mute, claim]);
    });
    expect([muting, claimed]).toEqual(["muted", undefined]);
    expect(await admin`SELECT edits FROM mark_status`).toEqual([{ edits: 0 }]);
  });

  test("a mute and unmute by an older router, which leave the grant alone, stop channel posts, also when a channel ID change brings them to the grant later", async () => {
    const { store, writer, advance } = await openMuteStore();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: true });
    await admin`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, ${place.channel}, ${place.rootTs}, 1, 0, ${start})`;
    await admin`UPDATE muted_threads SET muted = 0, epoch = ${start + 1}`;
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: false, muted: false });
    await admin`DELETE FROM muted_threads`;
    const other = { ...place, rootTs: "1700000000.000900" };
    expect(await store.claim(person, 1, "Ev0000000002", { channel: place.channel, ts: other.rootTs, threadTs: "" })).toBe("inserted");
    expect(await store.toggleChannelPosts(other, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    await admin`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, 'G0000000001', ${other.rootTs}, 0, ${start + 7}, ${start})`;
    advance(1_000);
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await admin`SELECT allowed FROM channel_post_grants WHERE thread_ts = ${other.rootTs}`).toEqual([{ allowed: 0 }]);
    expect(await store.writeMark(person, 1, "Ev0000000002", other.rootTs)).toMatchObject({ broadcastAllowed: false });
  });
  test("a grant 32 days old allows nothing before the sweep, a Stop stores its revocation, and a grant an older router kept on an old ID loses to it in the move", async () => {
    const { store, writer, advance } = await openMuteStore();
    await admin`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${person.team}, ${person.user}, ${place.channel}, ${place.rootTs}, 1, 7, 0, ${start - statusLifetimeMs + 1})`;
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: true, broadcastEpoch: 7 });
    advance(1);
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: false, broadcastEpoch: 0 });
    expect(await store.toggleChannelPosts(place, 7, 0, true)).toMatchObject({ outcome: "stale", epoch: 0 });
    expect(await store.toggleChannelPosts(place, 7, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1, muteEpoch: 0, channel: "C0000000001" });
    expect(await store.toggleChannelPosts(place, start + 1, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1, muteEpoch: 0, channel: "C0000000001" });
    await admin`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${person.team}, ${person.user}, 'G0000000001', ${place.rootTs}, 1, ${start}, 0, ${start + 1})`;
    advance(1_000);
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toMatchObject({ to: "C0000000001" });
    expect(await admin`SELECT channel, allowed, epoch FROM channel_post_grants`).toEqual([{ channel: "C0000000001", allowed: 0, epoch: String(start + 1) }]);
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: false });
  });

  test("an Allow signed before an older router muted and unmuted the thread is stale, and a Stop with an older mute epoch stops at the current one", async () => {
    const { store, writer } = await openMuteStore();
    await admin`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, ${place.channel}, ${place.rootTs}, 0, ${start + 5}, ${start})`;
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "stale", allowed: false, epoch: 0, muteEpoch: start + 5, channel: "C0000000001" });
    expect(await store.toggleChannelPosts(place, 0, start + 5, true)).toEqual({ outcome: "allowed", allowed: true, epoch: start, muteEpoch: start + 5, channel: "C0000000001" });
    expect(await store.writeMark(person, 1, writer.id, place.rootTs)).toMatchObject({ broadcastAllowed: true });
    expect(await store.toggleChannelPosts(place, start, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1, muteEpoch: start + 5, channel: "C0000000001" });
    expect(await admin`SELECT allowed, mute_epoch FROM channel_post_grants`).toEqual([{ allowed: 0, mute_epoch: String(start + 5) }]);
  });

  test("a channel ID change stops a grant on an epoch tie, also when both IDs allowed it", async () => {
    const { store } = await openMuteStore();
    for (const where of ["G0000000001", "C0000000001"]) await admin`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${person.team}, ${person.user}, ${where}, ${place.rootTs}, 1, 7, 0, ${start})`;
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toMatchObject({ to: "C0000000001" });
    expect(await admin`SELECT channel, allowed FROM channel_post_grants`).toEqual([{ channel: "C0000000001", allowed: 0 }]);
  });

  test("an edit claim reads whether its status message had the Mute button, and a note of the button through an old channel ID holds", async () => {
    const { store, writer, advance } = await openMuteStore();
    const statusPlace = { ...place, statusKey: "a".repeat(32) };
    expect(await store.reserveStatus(statusPlace, "token")).toBe(true);
    await store.postedStatus(statusPlace, "token", "1700000001.000200");
    await store.recordBotPost({ ...botPost("C0000000001", "1700000001.000200"), kind: "status", statusKey: statusPlace.statusKey });
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toMatchObject({ edits: 1, hasMute: false });
    expect(await store.moveMutedChannel(person.team, "G0000000001", "C0000000001", 100)).toMatchObject({ to: "C0000000001" });
    await store.markBotPostHasMute(person.team, "G0000000001", "1700000001.000200");
    expect(await admin`SELECT channel, has_mute FROM bot_posts`).toEqual([{ channel: "C0000000001", has_mute: 1 }]);
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toMatchObject({ edits: 2, hasMute: true });
  });
});

describe("muted threads on a Postgres router", () => {
  const place: ThreadPlace = { ...person, channel: "C0000000001", rootTs: "1700000000.000100" };
  const markedRouter = async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true, threadMute: true });
    await admin`UPDATE user_settings SET visible_replies = 1`;
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    let n = 0;
    const send = (action: Record<string, unknown>) => {
      const requestId = `request-${(n += 1)}`;
      hub.send({ type: "write", requestId, id: event.event_id, ...action });
      return requestId;
    };
    const answerOf = async (requestId: string) => {
      const { type: _type, requestId: answered, ...answer } = await hub.nextOf("written");
      expect(answered).toBe(requestId);
      return answer;
    };
    return { one, send, answerOf, written: async (action: Record<string, unknown>) => answerOf(send(action)) };
  };

  test("an edit whose claim waited on the status row's lock while the owner muted reads the mute again and sends no chat.update", async () => {
    const { one, send, answerOf, written } = await markedRouter();
    expect(await written({ action: "status", statusKey: "a".repeat(32), text: "working" })).toEqual({ ok: true });
    one.clock.advance(5_000);
    const requestId = await lockedRow(
      (sql) => sql`SELECT * FROM mark_status FOR UPDATE`,
      async () => {
        const sent = send({ action: "status", statusKey: "a".repeat(32), text: "edit" });
        await waitForLock();
        await admin`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, ${place.channel}, ${place.rootTs}, 1, 0, 0)`;
        return sent;
      },
    );
    expect(await answerOf(requestId)).toEqual({ ok: false, code: "denied", message: "muted by owner" });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await admin`SELECT edits, updated_at FROM mark_status`).toEqual([{ edits: 0, updated_at: String(one.clock.now() - 5_000) }]);
  });

  test("a post whose bot_posts row waits on a lock still answers ok after two seconds, and the row lands once the lock goes", async () => {
    const { one, send, answerOf } = await markedRouter();
    await admin.unsafe("CREATE FUNCTION pause_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(43); RETURN NEW; END $$");
    await admin.unsafe("CREATE TRIGGER pause_insert AFTER INSERT ON bot_posts FOR EACH ROW EXECUTE FUNCTION pause_insert()");
    await pausing(async () => {
      const requestId = send({ action: "post", text: "hi" });
      await waitForLock();
      one.clock.advance(1_999);
      expect(await blockedSessions()).toBe(1);
      one.clock.advance(1);
      expect(await answerOf(requestId)).toEqual({ ok: true });
    });
    await until(async () => (await admin`SELECT * FROM bot_posts`).length === 1);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
  });

  test("a channel ID change whose move waits 2.5 seconds on a lock answers 500 and keeps the event unseen, so Slack's retry moves the mutes", async () => {
    const { one, written } = await markedRouter();
    const moved = channelIdChanged(person.team, "C0000000001", "C0000000002", "1700000000.000700");
    await admin`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, ${place.channel}, ${place.rootTs}, 1, 0, 0)`;
    await lockedRow(
      (sql) => sql`LOCK TABLE channel_aliases IN ACCESS EXCLUSIVE MODE`,
      async () => {
        const answer = one.slack.send(moved);
        await waitForLock();
        one.clock.advance(2_500);
        expect((await answer).status).toBe(500);
      },
    );
    expect((await one.slack.retry(moved)).status).toBe(200);
    one.clock.advance(1_000);
    expect((await one.slack.retry(moved, 2)).status).toBe(200);
    expect(await admin`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000002", muted: 1 }]);
    expect(await written({ action: "post", text: "hi" })).toEqual({ ok: false, code: "denied", message: "muted by owner" });
    one.stop();
    const counts = one.logs.map((line) => JSON.parse(line) as { writes: Record<string, number>; duplicates: number }).reduce((all, hour) => ({ failed: all.failed + (hour.writes["channelMove failed"] ?? 0), ok: all.ok + (hour.writes["channelMove ok"] ?? 0), duplicates: all.duplicates + hour.duplicates }), { failed: 0, ok: 0, duplicates: 0 });
    expect(counts).toEqual({ failed: 1, ok: 1, duplicates: 1 });
  });
});

async function claimUntilAnswered(hub: TestHub, id: string) {
  for (let tries = 0; tries < 1_000; tries += 1) {
    hub.claim(id);
    const reply = await hub.nextOf("claimed");
    if (!reply.retryable) return reply;
  }
  throw new Error("the router kept the claim retryable");
}

async function until(holds: () => Promise<boolean>) {
  for (let tries = 0; tries < 20_000; tries += 1) if (await holds()) return;
  throw new Error("the database never reached the state the test waits for");
}

async function blockedSessions() {
  const [waiting] = await admin`SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
  return Number(waiting?.count);
}

async function waitForLock(waiters = 1) {
  await until(async () => (await blockedSessions()) >= waiters);
}

async function blockedOrSettled(work: Promise<unknown>, waiters = 1) {
  let settled = false;
  void work.then(
    () => (settled = true),
    () => (settled = true),
  );
  await until(async () => settled || (await blockedSessions()) >= waiters);
}

async function pausing<T>(run: (release: () => Promise<void>) => Promise<T>) {
  const holder = await admin.reserve();
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    await holder`ROLLBACK`;
  };
  try {
    await holder`BEGIN`;
    await holder`SELECT pg_advisory_xact_lock(43)`;
    return await run(release);
  } finally {
    await release();
    holder.release();
  }
}

const allowStores: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  for (const store of allowStores.splice(0)) await store.close();
});

allowStoreCases("Postgres", async (before) => {
  await before?.(admin);
  const harness = await openAllowStore(databaseUrl, admin);
  allowStores.push(harness.store);
  return harness;
});

describe("Allow Hedge to post here on Postgres", () => {
  const allowSubmission = (nonce: string, trigger: string) => {
    const payload = viewSubmission(person.team, person.user, nonce, { viewId: "V0000000301" }, { trigger_id: trigger });
    const values = {
      hedge_target_block: { hedge_target_thread: { type: "external_select", selected_option: { text: { type: "plain_text", text: "Fix the build", emoji: true }, value: "thread-1" } } },
      hedge_allow_mode_block: { hedge_allow_mode: { type: "radio_buttons", selected_option: { text: { type: "plain_text", text: "This Slack thread", emoji: true }, value: "thread" } } },
    };
    return { ...payload, view: { ...payload.view, callback_id: "hedge_allow_thread", state: { values } } };
  };

  test("a second submission while the first waits on the store is answered at once and sends nothing more", async () => {
    const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(one);
    const { hub } = await connectPairedHub(one, { ...person, writes: true, shortcuts: true, replyEdit: true, allowTargets: true });
    await admin`UPDATE user_settings SET visible_replies = 1`;
    await one.slack.interact(messageShortcut(person.team, person.user, {}, { callback_id: "hedge_allow_thread", trigger_id: "1000000000301.1000000000001.0123456789abcdef0123456789abcdef" }));
    const nonce = String(JSON.parse(one.slackApi.callsOf("views.open").at(-1)?.args.view ?? "{}").private_metadata);
    const { waiting } = await lockedRow(
      (sql) => sql`LOCK TABLE user_settings IN ACCESS EXCLUSIVE MODE`,
      async () => {
        const waiting = one.slack.interact(allowSubmission(nonce, "1000000000302.1000000000001.0123456789abcdef0123456789abcdef"));
        await waitForLock();
        const second = await one.slack.interact(allowSubmission(nonce, "1000000000303.1000000000001.0123456789abcdef0123456789abcdef"));
        expect([second.status, await second.text()]).toEqual([200, ""]);
        return { waiting };
      },
    );
    const first = await waiting;
    expect([first.status, await first.text()]).toEqual([200, ""]);
    expect((await hub.nextOf("event")).id).toBe("allow:V0000000301");
    const after = reactionAdded(person.team, person.user);
    await one.slack.send(after);
    expect((await hub.nextOf("event")).id).toBe(after.event_id);
  });
});

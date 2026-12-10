import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { markLifetimeMs, openStore, statusLifetimeMs, type MarkPlace, type Store } from "./store.ts";

export type AllowStoreHarness = { store: Store; sql: SQL; clock: { time: number } };

const person = { team: "T0000000001", user: "U0000000001" };
const other = { team: "T0000000001", user: "U0000000002" };
const generation = 7;
const hour = 60 * 60_000;

export async function openAllowStore(url: string, sql: SQL, start = Date.parse("2026-12-05T10:00:00Z")): Promise<AllowStoreHarness> {
  const clock = { time: start };
  const now = () => clock.time;
  const store = await openStore(url, { now, after: () => () => undefined, counts: createCounts(now, () => undefined) });
  return { store, sql, clock };
}

const threadPlace = (expiresAt: number, target = "thread-1"): MarkPlace => ({ channel: "C0000000001", ts: "1700000000.000200", threadTs: "1700000000.000100", allow: { mode: "thread", target, expiresAt } });
const channelPlace = (expiresAt: number, target = "thread-1", includeThreads?: true): MarkPlace => ({ channel: "C0000000001", ts: "1700000000.000200", threadTs: "", allow: { mode: "channel", target, expiresAt, ...(includeThreads ? { includeThreads } : {}) } });

async function paired({ store, clock }: AllowStoreHarness, who = person, visible = true) {
  await store.resume(who, generation);
  if (visible) await store.chooseVisibleReplies(who, true, 1);
  return clock.time + markLifetimeMs;
}

export type BeforeOpen = (sql: SQL) => Promise<unknown>;

export function allowStoreCases(name: string, open: (before?: BeforeOpen) => Promise<AllowStoreHarness>) {
  describe(`${name}: allow marks`, () => {
    test.each([
      ["no grant", (expiresAt: number) => ({ ...threadPlace(expiresAt), allow: undefined })],
      ["a thread ts that is not known yet", (expiresAt: number) => ({ ...threadPlace(expiresAt), threadTs: null })],
      ["a channel grant with a thread ts", (expiresAt: number) => ({ ...channelPlace(expiresAt), threadTs: "1700000000.000100" })],
      ["a thread grant with includeThreads", (expiresAt: number) => ({ ...threadPlace(expiresAt), allow: { mode: "thread", target: "thread-1", expiresAt, includeThreads: true } }) as MarkPlace],
      ["a grant that already expired", () => threadPlace(Date.parse("2026-12-05T10:00:00Z"))],
      ["a grant expiry that is no safe integer", () => threadPlace(Number.MAX_SAFE_INTEGER + 2)],
      ["a target with a slash", (expiresAt: number) => threadPlace(expiresAt, "env-1/thread-1")],
      ["an unknown mode", (expiresAt: number) => ({ ...threadPlace(expiresAt), allow: { mode: "everywhere", target: "thread-1", expiresAt } }) as unknown as MarkPlace],
    ])("refuse a claim with %s and store nothing", async (_case, placeOf) => {
      const harness = await open();
      const expiresAt = await paired(harness);
      expect(await harness.store.claim(person, generation, "allow:V1", placeOf(expiresAt), true)).toBe("refused");
      expect(await harness.sql`SELECT id FROM allow_marks`).toEqual([]);
    });

    test("insert a whole grant once, hold it on retry, and keep the first expiry", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      expect(await harness.store.claim(person, generation, "allow:V1", threadPlace(expiresAt))).toBe("inserted");
      harness.clock.time += hour;
      expect(await harness.store.claim(person, generation, "allow:V1", threadPlace(expiresAt + hour))).toBe("held");
      expect(await harness.store.claim(person, generation, "allow:V1", undefined)).toBe("held");
      expect(await harness.store.claim(person, generation + 1, "allow:V1", threadPlace(expiresAt))).toBe("refused");
      const [row] = await harness.sql`SELECT mode, target, thread_ts, revoked, expires_at, claimed_at FROM allow_marks WHERE id = 'allow:V1'`;
      expect({ ...row, expires_at: Number(row.expires_at), claimed_at: Number(row.claimed_at), revoked: Number(row.revoked) }).toEqual({ mode: "thread", target: "thread-1", thread_ts: "1700000000.000100", revoked: 0, expires_at: expiresAt, claimed_at: expiresAt - markLifetimeMs });
      expect(await harness.sql`SELECT id FROM marks UNION ALL SELECT id FROM shortcut_marks`).toEqual([]);
    });

    test("a revoked grant stays revoked: a retried claim is refused and cannot bring it back", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      await harness.store.claim(person, generation, "allow:V1", channelPlace(expiresAt));
      expect(await harness.store.revokeAllowMark(other, "allow:V1")).toBe("expired");
      expect(await harness.store.revokeAllowMark(person, "allow:V1")).toBe("revoked");
      expect(await harness.store.revokeAllowMark(person, "allow:V1")).toBe("already_revoked");
      expect(await harness.store.claim(person, generation, "allow:V1", channelPlace(expiresAt + hour))).toBe("refused");
      const [row] = await harness.sql`SELECT revoked, expires_at FROM allow_marks WHERE id = 'allow:V1'`;
      expect([Number(row.revoked), Number(row.expires_at)]).toEqual([1, 0]);
      expect(await harness.store.writeMark(person, generation, "allow:V1")).toBeUndefined();
      expect(await harness.store.isRevokedAllowMark(person, generation, "allow:V1")).toBe(true);
      expect(await harness.store.isRevokedAllowMark(person, generation + 1, "allow:V1")).toBe(false);
      expect(await harness.store.isRevokedAllowMark(other, generation, "allow:V1")).toBe(false);
      await harness.store.resume(person, generation + 1);
      expect(await harness.store.isRevokedAllowMark(person, generation, "allow:V1")).toBe(false);
    });

    test("an ended grant is gone but not revoked by its owner", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      await harness.store.claim(person, generation, "allow:V1", threadPlace(expiresAt));
      await harness.store.endMark(person, "allow:V1");
      const [row] = await harness.sql`SELECT revoked, expires_at FROM allow_marks WHERE id = 'allow:V1'`;
      expect([Number(row.revoked), Number(row.expires_at)]).toEqual([0, 0]);
      expect(await harness.store.writeMark(person, generation, "allow:V1")).toBeUndefined();
      expect(await harness.store.isRevokedAllowMark(person, generation, "allow:V1")).toBe(false);
      expect(await harness.store.revokeAllowMark(person, "allow:V1")).toBe("expired");
    });

    test("a write gate names the grant, follows a thread mute only for a thread grant, and never reads a channel post grant", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      await harness.store.claim(person, generation, "allow:T1", threadPlace(expiresAt, "thread-a"));
      await harness.store.claim(person, generation, "allow:C1", channelPlace(expiresAt, "thread-b"));
      const at = harness.clock.time;
      await harness.sql`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, 'C0000000001', '1700000000.000100', 1, 3, ${at}), (${person.team}, ${person.user}, 'C0000000001', '', 1, 3, ${at})`;
      await harness.sql`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${person.team}, ${person.user}, 'C0000000001', '', 1, 5, 0, ${at}), (${person.team}, ${person.user}, 'C0000000001', '1700000000.000100', 1, 5, 3, ${at})`;
      expect(await harness.store.writeMark(person, generation, "allow:T1", "1700000000.000100")).toEqual({ channel: "C0000000001", ts: "1700000000.000200", threadTs: "1700000000.000100", visibleReplies: true, expiresAt, muted: true, epoch: 0, muteChannel: "C0000000001", broadcastAllowed: false, broadcastEpoch: 0, mode: "thread", target: "thread-a" });
      expect(await harness.store.writeMark(person, generation, "allow:C1", "")).toEqual({ channel: "C0000000001", ts: "1700000000.000200", threadTs: "", visibleReplies: true, expiresAt, muted: false, epoch: 0, muteChannel: "C0000000001", broadcastAllowed: false, broadcastEpoch: 0, mode: "channel", target: "thread-b" });
      expect(await harness.store.writeMark(person, generation + 1, "allow:C1")).toBeUndefined();
      await harness.store.chooseVisibleReplies(person, false, 2);
      expect((await harness.store.writeMark(person, generation, "allow:C1"))?.visibleReplies).toBe(false);
    });

    test("a channel grant with includeThreads tracks its flag, ignores root-less mutes, and honors a thread mute when gated on a thread root", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      expect(await harness.store.claim(person, generation, "allow:CT-DENIED", channelPlace(expiresAt, "thread-c", true), false)).toBe("refused");
      expect(await harness.store.claim(person, generation, "allow:CT", channelPlace(expiresAt, "thread-c", true), true)).toBe("inserted");
      expect(await harness.store.claim(person, generation, "allow:CT", undefined, false)).toBe("refused");
      expect(await harness.store.claim(person, generation, "allow:CT", undefined, true)).toBe("held");
      const at = harness.clock.time;
      await harness.sql`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, 'C0000000001', '1700000000.000100', 1, 3, ${at}), (${person.team}, ${person.user}, 'C0000000001', '', 1, 3, ${at})`;
      expect(await harness.store.writeMark(person, generation, "allow:CT", "")).toMatchObject({ mode: "channel", includeThreads: true, muted: false });
      expect(await harness.store.writeMark(person, generation, "allow:CT", "1700000000.000100")).toMatchObject({ mode: "channel", includeThreads: true, muted: true });
      expect(await harness.store.writeMark(person, generation, "allow:CT", "1700000000.000999")).toMatchObject({ mode: "channel", includeThreads: true, muted: false });
    });

    test("an allow_marks table of the release before gets include_threads defaulted to 0 on open", async () => {
      const at = Date.parse("2026-12-05T10:00:00Z");
      const harness = await open(async (sql) => {
        await sql`CREATE TABLE allow_marks (id TEXT PRIMARY KEY, team TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread_ts TEXT NOT NULL, mode TEXT NOT NULL, target TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, generation BIGINT NOT NULL, claimed_at BIGINT NOT NULL, expires_at BIGINT NOT NULL)`;
        await sql`INSERT INTO allow_marks VALUES ('allow:OLD', ${person.team}, ${person.user}, 'C0000000001', '1700000000.000200', '', 'channel', 'thread-1', 0, ${generation}, ${at}, ${at + markLifetimeMs})`;
      });
      await paired(harness);
      const gate = await harness.store.writeMark(person, generation, "allow:OLD", "");
      expect(gate).toMatchObject({ mode: "channel", target: "thread-1" });
      expect(gate?.includeThreads).toBeUndefined();
    });

    test("never stands in for a consented mark, so it cannot unmute a thread", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      await harness.store.claim(person, generation, "allow:T1", threadPlace(expiresAt));
      await harness.sql`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, 'C0000000001', '1700000000.000100', 1, 3, ${harness.clock.time})`;
      const place = { ...person, channel: "C0000000001", rootTs: "1700000000.000100" };
      expect(await harness.store.unmuteThread({ ...person, generation, id: "allow:T1" }, place, "a".repeat(32))).toBe("refused");
      expect((await harness.store.muteOf(place)).muted).toBe(true);
    });

    test("the open state reads pairing, generation, visible replies and the thread mute in one answer", async () => {
      const harness = await open();
      expect(await harness.store.allowOpenState(person, generation)).toEqual({ paired: false, issued: false, visibleReplies: false, generationAllowed: false, muted: false });
      await paired(harness);
      const thread = { channel: "C0000000001", rootTs: "1700000000.000100" };
      expect(await harness.store.allowOpenState(person, generation, thread)).toEqual({ paired: true, issued: false, visibleReplies: true, generationAllowed: true, muted: false });
      expect((await harness.store.allowOpenState(person, generation - 1)).generationAllowed).toBe(false);
      await harness.sql`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${person.team}, ${person.user}, 'C0000000009', '1700000000.000100', 1, 3, ${harness.clock.time})`;
      await harness.sql`INSERT INTO channel_aliases (team, old_channel, new_channel, event_order, updated_at) VALUES (${person.team}, 'C0000000001', 'C0000000009', 1, ${harness.clock.time})`;
      expect((await harness.store.allowOpenState(person, generation, thread)).muted).toBe(true);
      expect((await harness.store.allowOpenState(person, generation)).muted).toBe(false);
    });

    test("an allow_posts table of the release before gets an unset broadcast flag on open", async () => {
      const harness = await open(async (sql) => {
        await sql`CREATE TABLE allow_posts (team TEXT NOT NULL, channel TEXT NOT NULL, message_ts TEXT NOT NULL, user_id TEXT NOT NULL, mode TEXT NOT NULL, root_ts TEXT NOT NULL, target TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (team, channel, message_ts))`;
        await sql`INSERT INTO allow_posts VALUES (${person.team}, 'C0000000001', '1700000001.000200', ${person.user}, 'thread', '1700000000.000100', 'thread-1', ${Date.parse("2026-12-05T10:00:00Z")})`;
      });
      expect(await harness.store.allowPostOf(person.team, "C0000000001", "1700000001.000200")).toMatchObject({ target: "thread-1", broadcast: false });
      expect(await harness.store.markReplyBroadcast(person.team, "C0000000001", "1700000001.000200", "allow_posts")).toBe("marked");
      expect(await harness.store.allowPostOf(person.team, "C0000000001", "1700000001.000200")).toMatchObject({ broadcast: true });
    });

    test("an allow post sent to the channel stays marked through a channel move, also when the new channel holds the same post", async () => {
      const harness = await open();
      const post = { team: person.team, channel: "C0000000001", messageTs: "1700000001.000200", user: person.user, mode: "thread" as const, rootTs: "1700000000.000100", target: "thread-1" };
      await harness.store.recordAllowPost(post);
      await harness.store.recordAllowPost({ ...post, channel: "C0000000002" });
      expect(await harness.store.markReplyBroadcast(person.team, "C0000000001", post.messageTs, "allow_posts")).toBe("marked");
      await harness.store.moveMutedChannel(person.team, "C0000000001", "C0000000002", 10);
      expect(await harness.store.allowPostOf(person.team, "C0000000002", post.messageTs)).toMatchObject({ channel: "C0000000002", broadcast: true });
      expect(await harness.store.markReplyBroadcast(person.team, "C0000000001", post.messageTs, "allow_posts")).toBe("already");
      await harness.store.clearReplyBroadcast(person.team, "C0000000001", post.messageTs, "allow_posts");
      expect(await harness.store.allowPostOf(person.team, "C0000000002", post.messageTs)).toMatchObject({ broadcast: false });
      expect(await harness.store.markReplyBroadcast(person.team, "C0000000002", "1700000001.000999", "allow_posts")).toBe("missing");
    });

    test("allow posts are kept apart from Hedge's own posts, found through a channel move, and deleted on request", async () => {
      const harness = await open();
      const post = { team: person.team, channel: "C0000000001", messageTs: "1700000001.000200", user: person.user, mode: "channel" as const, rootTs: "", target: "thread-1" };
      await harness.store.recordAllowPost(post);
      await harness.store.recordAllowPost({ ...post, target: "thread-2" });
      expect(await harness.store.botPostOf(person.team, "C0000000001", post.messageTs)).toBeUndefined();
      expect(await harness.store.allowPostOf(person.team, "C0000000001", post.messageTs)).toEqual({ ...post, createdAt: harness.clock.time, broadcast: false });
      await harness.store.recordAllowPost({ ...post, channel: "C0000000002", target: "thread-3" });
      expect((await harness.store.moveMutedChannel(person.team, "C0000000001", "C0000000002", 10)).to).toBe("C0000000002");
      expect(await harness.sql`SELECT channel, target FROM allow_posts ORDER BY target`).toEqual([{ channel: "C0000000002", target: "thread-3" }]);
      await harness.store.recordAllowPost({ ...post, messageTs: "1700000001.000300" });
      await harness.store.moveMutedChannel(person.team, "C0000000002", "C0000000003", 20);
      expect(await harness.store.allowPostOf(person.team, "C0000000001", "1700000001.000300")).toMatchObject({ channel: "C0000000003", target: "thread-1" });
      await harness.store.deleteAllowPost(person.team, "C0000000001", "1700000001.000300");
      expect(await harness.store.allowPostOf(person.team, "C0000000003", "1700000001.000300")).toBeUndefined();
      harness.clock.time += statusLifetimeMs;
      expect(await harness.store.allowPostOf(person.team, "C0000000003", post.messageTs)).toBeUndefined();
    });

    test("the sweep keeps a revoked or ended grant for 25 hours after its claim and drops allow posts after 32 days", async () => {
      const harness = await open();
      const expiresAt = await paired(harness);
      await harness.store.claim(person, generation, "allow:V1", threadPlace(expiresAt));
      await harness.store.claim(person, generation, "allow:V2", threadPlace(expiresAt));
      await harness.store.revokeAllowMark(person, "allow:V1");
      await harness.store.endMark(person, "allow:V2");
      await harness.store.recordAllowPost({ team: person.team, channel: "C0000000001", messageTs: "1700000001.000200", user: person.user, mode: "thread", rootTs: "1700000000.000100", target: "thread-1" });
      harness.clock.time += markLifetimeMs - 1;
      await harness.store.sweep();
      expect((await harness.sql`SELECT id FROM allow_marks ORDER BY id`).map((row: { id: string }) => row.id)).toEqual(["allow:V1", "allow:V2"]);
      expect(await harness.store.claim(person, generation, "allow:V1", threadPlace(harness.clock.time + hour))).toBe("refused");
      harness.clock.time += 1;
      await harness.store.sweep();
      expect(await harness.sql`SELECT id FROM allow_marks`).toEqual([]);
      harness.clock.time += statusLifetimeMs - markLifetimeMs - 1;
      await harness.store.sweep();
      expect(await harness.sql`SELECT message_ts FROM allow_posts`).toHaveLength(1);
      harness.clock.time += 1;
      await harness.store.sweep();
      expect(await harness.sql`SELECT message_ts FROM allow_posts`).toEqual([]);
    });

    test("the tables refuse a channel grant or post with a thread, and an unknown mode", async () => {
      const harness = await open();
      const at = harness.clock.time;
      await expect(harness.sql`INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, target, generation, claimed_at, expires_at) VALUES ('allow:X', 'T0000000001', 'U0000000001', 'C0000000001', '1.000001', '1.000001', 'channel', 't', 1, ${at}, ${at})`).rejects.toThrow();
      await expect(harness.sql`INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, target, generation, claimed_at, expires_at) VALUES ('allow:Y', 'T0000000001', 'U0000000001', 'C0000000001', '1.000001', '', 'all', 't', 1, ${at}, ${at})`).rejects.toThrow();
      await expect(harness.sql`INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, target, revoked, generation, claimed_at, expires_at) VALUES ('allow:Z', 'T0000000001', 'U0000000001', 'C0000000001', '1.000001', '', 'channel', 't', 2, 1, ${at}, ${at})`).rejects.toThrow();
      await expect(harness.sql`INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at) VALUES ('T0000000001', 'C0000000001', '1.000001', 'U0000000001', 'channel', '1.000001', 't', ${at})`).rejects.toThrow();
      await harness.sql`INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at) VALUES ('T0000000001', 'C0000000001', '1.000001', 'U0000000001', 'thread', '1.000001', 't', ${at})`;
      expect(await harness.sql`SELECT message_ts FROM allow_posts`).toEqual([{ message_ts: "1.000001" }]);
    });
  });
}


import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { channelPostsElement, channelPostsKeyOf, channelPostsValueLimit, readChannelPosts, signChannelPosts, type ChannelPostsButton } from "./channel-posts-button.ts";
import { channelPostsText, createChannelPosts } from "./channel-posts.ts";
import { createCounts } from "./counts.ts";
import { channelIdChanged, messageShortcut, muteClick, reactionAdded } from "./fake-slack.ts";
import { messageMenuAccessory, statusBlockId } from "./message-menu.ts";
import { issuedAtOf, muteKeyOf, signMute } from "./mute-button.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { openStore, statusLifetimeMs, type After, type BotPost, type Store, type ThreadPlace } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import { parseHubFrame } from "./wire.ts";
import { defaultLinkHosts } from "./slack-text.ts";
import { broadcastEditDenied, channelPostsDenied, createWrites, messageGone, mutedByOwner, notHedgePost, slackHeldEdits, slackHeldStatusEdits, slackRateLimited, statusLimits, unknownDelivery, writeBudgetMs, type QueueStatus } from "./writes.ts";
import type { Written } from "./wire.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-edit-broadcast-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
  for (const close of closers.splice(0)) await close();
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const teammate = { team, user: "U0000000002" };
const channel = "C0000000001";
const root = "1700000000.000100";
const place: ThreadPlace = { ...person, channel, rootTs: root };
const statusTs = "1700000001.000200";
const day = 24 * 60 * 60_000;
const start = Date.parse("2026-12-05T10:00:00Z");
const issued = issuedAtOf(start);
const replyTs = (n: number) => `1700000100.${String(n).padStart(6, "0")}`;
const databaseFile = () => `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
const threadLink = { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Checkout breaks" };
const quiet = { unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };
const statusKey = (n = 1) => n.toString(16).padStart(32, "0");
const status = (text: string, n = 1) => ({ action: "status", statusKey: statusKey(n), text });
const unqueued: QueueStatus = (_place, _signal, work) => work();
const limitMessage = (message: string) => ({ ok: false as const, code: "rate_limited" as const, message });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}, { replyEdit = true, broadcast = true, consent = true, threadMute = true } = {}) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub, first } = await connectPairedHub(one, { ...person, writes: true, threadMute, replyEdit, broadcast });
  if (consent) await database`UPDATE user_settings SET visible_replies = 1`;
  const key = muteKeyOf(one.credentialKey);
  return { one, hub, first, database, key, postsKey: channelPostsKeyOf(key) };
}

async function marked(one: TestRouter, hub: TestHub, event: { event_id: string } = reactionAdded(person.team, person.user)) {
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

const onMessage = (who: { user: string }, ts: string, at = channel) => reactionAdded(team, who.user, { event: { type: "reaction_added", user: who.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: at, ts }, event_ts: "1700000000.000200" } });

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: answered, ...written } = await hub.nextOf("written");
  expect(answered).toBe(requestId);
  return written;
}

const answerPost = (one: TestRouter, ts: string, at = channel) => one.slackApi.answerBot("chat.postMessage", { ok: true, channel: at, ts, message: { type: "message", ts } });
const argsOf = (one: TestRouter, method: string, index = -1) => one.slackApi.callsOf(method).at(index)?.args ?? {};
const blocksOf = (args: Record<string, string>) => JSON.parse(args.blocks ?? "[]") as Record<string, unknown>[];
const muteBlockOf = (key: Buffer, epoch: number, revision: number | undefined, at: ThreadPlace, issuedAt: number) => ({ type: "button", action_id: "hedge_mute_thread", value: signMute(key, { place: at, epoch, ...(revision === undefined ? {} : { revision }), issuedAt }), text: { type: "plain_text", text: "Mute" } });
const postsButton = (key: Buffer, button: Partial<ChannelPostsButton> = {}) => signChannelPosts(key, { place, epoch: 0, muteEpoch: 0, allow: true, issuedAt: issued, ...button });
const channelPostsClick = (user: string, value: string, overrides: Record<string, unknown> = {}) =>
  muteClick(team, user, value, "1700000002.000100", { actions: [{ type: "button", action_id: "hedge_channel_posts", block_id: "bC1", value, action_ts: "1700000002.000100", text: { type: "plain_text", text: "Allow channel posts", emoji: true } }], ...overrides });
const broadcastShortcut = (user: string, message: Record<string, unknown>, overrides: Record<string, unknown> = {}) => messageShortcut(team, user, { bot_id: "B0000000BOT", thread_ts: root, ...message }, { callback_id: "hedge_broadcast_reply", ...overrides });

async function held(one: TestRouter, method: string, act: () => Promise<Response>) {
  const hold = one.slackApi.holdBot(method);
  const response = await act();
  await hold.callArrived;
  hold.release();
  return response.status;
}

async function eventually(check: () => Promise<boolean>) {
  for (let turn = 0; turn < 500; turn += 1) {
    if (await check()) return true;
    await new Promise((wake) => setImmediate(wake));
  }
  return false;
}

const logged = (one: TestRouter) => {
  one.stop();
  return one.logs.map((line) => JSON.parse(line) as { writes: Record<string, number> }).reduce<Record<string, number>>((all, hour) => {
    for (const [name, count] of Object.entries(hour.writes)) all[name] = (all[name] ?? 0) + count;
    return all;
  }, {});
};

describe("the hub's replyEdit and broadcast abilities", () => {
  test("a hub that sends writes, replyEdit and broadcast hears both on ready, and a hub that sends them without writes hears neither", async () => {
    const { one, first } = await setup();
    expect(first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, threadMute: true, replyEdit: true, broadcast: true });
    expect((await connectPairedHub(one, { ...teammate, replyEdit: true, broadcast: true })).first).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("an older hub hears neither, gets no ts on its writes, and may send no edit, broadcast or broadcastButton, and none of them reaches Slack", async () => {
    const { one, hub, first } = await setup({}, { replyEdit: false, broadcast: false });
    expect(first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, threadMute: true });
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    const calls = one.slackApi.botCalls.length;
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "edited" })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "post", text: "hi", broadcast: true })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true })).toEqual({ ok: false, code: "invalid" });
    expect(one.slackApi.botCalls.length).toBe(calls);
  });

  test("the edit, broadcast and broadcastButton fields are read strictly", () => {
    const frame = (fields: Record<string, unknown>) => parseHubFrame(JSON.stringify({ type: "write", requestId: "r1", id: "Ev1", ...fields }));
    const writeOf = (fields: Record<string, unknown>) => {
      const parsed = frame(fields);
      return parsed?.type === "write" ? parsed.write : undefined;
    };
    expect(writeOf({ action: "edit", ts: replyTs(1), text: "hi" })).toEqual({ action: "edit", ts: replyTs(1), text: "hi" });
    expect(writeOf({ action: "edit", ts: replyTs(1), text: "hi", link: threadLink })).toEqual({ action: "edit", ts: replyTs(1), text: "hi", link: threadLink });
    for (const bad of [{ ts: "1700000100.1" }, { ts: 1700000100.1 }, { ts: undefined }, { text: 7 }, { link: null }, { link: { url: threadLink.url } }, { extra: true }, { statusKey: statusKey() }]) expect(writeOf({ action: "edit", ts: replyTs(1), text: "hi", ...bad })).toBeUndefined();
    expect(writeOf({ action: "post", text: "hi", broadcast: true })).toEqual({ action: "post", text: "hi", broadcast: true });
    for (const broadcast of [false, "true", 1, null]) expect(writeOf({ action: "post", text: "hi", broadcast })).toBeUndefined();
    for (const extra of [{ channel }, { ts: replyTs(1) }, { thread_ts: root }, { reply_broadcast: true }, { muteButton: true }]) expect(writeOf({ action: "post", text: "hi", ...extra })).toBeUndefined();
    for (const extra of [{ channel }, { ts: replyTs(1) }, { text: "hi" }, { broadcast: true }]) expect(writeOf({ action: "ephemeral", parts: [{ text: "hi" }], ...extra })).toBeUndefined();
    expect(writeOf({ action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true, muteButton: true })).toEqual({ action: "ephemeral", parts: [{ text: "hi" }], muteButton: true, broadcastButton: true });
    for (const broadcastButton of [false, "true", 1, null]) expect(writeOf({ action: "ephemeral", parts: [{ text: "hi" }], broadcastButton })).toBeUndefined();
    const hello = parseHubFrame(JSON.stringify({ type: "hello", credential: "c", signingKey: "k", writes: true, replyEdit: true, broadcast: "yes" }));
    expect(hello).toEqual({ type: "hello", credential: "c", signingKey: "k", writes: true, replyEdit: true });
  });
});

describe("the bot_posts table", () => {
  test("keeps the ids of each post and first status, and never their text", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    answerPost(one, replyTs(1));
    expect(await write(hub, id, { action: "post", text: "a secret plan" })).toEqual({ ok: true, ts: replyTs(1) });
    expect(await write(hub, id, status("a secret status"))).toEqual({ ok: true, ts: statusTs });
    const columns = (await database`SELECT name FROM pragma_table_info('bot_posts')`).map((row: { name: string }) => row.name);
    expect(columns).toEqual(["team", "channel", "message_ts", "user_id", "root_ts", "kind", "status_key", "broadcast", "has_mute", "created_at"]);
    const rows = await database`SELECT * FROM bot_posts ORDER BY message_ts`;
    expect(rows).toEqual([
      { team, channel, message_ts: statusTs, user_id: person.user, root_ts: root, kind: "status", status_key: statusKey(), broadcast: 0, has_mute: 1, created_at: start },
      { team, channel, message_ts: replyTs(1), user_id: person.user, root_ts: root, kind: "post", status_key: null, broadcast: 0, has_mute: 1, created_at: start },
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });

  test("a post whose row the database cannot store is still a post, since Slack shows it, and counts the failure", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    await database.unsafe("CREATE TRIGGER refuse_bot_post BEFORE INSERT ON bot_posts BEGIN SELECT RAISE(ABORT, 'refused'); END");
    answerPost(one, replyTs(1));
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true, ts: replyTs(1) });
    expect(await database`SELECT * FROM bot_posts`).toEqual([]);
    expect(logged(one)).toMatchObject({ "post ok": 1, "botPost failed": 1 });
  });
});

describe("an edit of a reply", () => {
  const replied = async (settings: Parameters<typeof startTestRouter>[0] = {}) => {
    const ready = await setup(settings);
    const id = await marked(ready.one, ready.hub);
    answerPost(ready.one, replyTs(1));
    expect(await write(ready.hub, id, { action: "post", text: "first" })).toEqual({ ok: true, ts: replyTs(1) });
    return { ...ready, id };
  };

  test("re-renders the text, mentions, link and footer exactly as a post would, on the reply itself, and answers its ts", async () => {
    const { one, hub, id } = await replied();
    answerPost(one, replyTs(3));
    expect(await write(hub, id, { action: "post", text: "for <@U0000000002>" })).toEqual({ ok: true, ts: replyTs(3) });
    const edit = { text: "**done** for <@U0000000002> see `code`", link: threadLink };
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), ...edit })).toEqual({ ok: true, ts: replyTs(1) });
    answerPost(one, replyTs(2));
    expect(await write(hub, id, { action: "post", ...edit })).toEqual({ ok: true, ts: replyTs(2) });
    const { blocks, text, ...args } = argsOf(one, "chat.update");
    const posted = argsOf(one, "chat.postMessage");
    expect(args).toEqual({ channel, ts: replyTs(1), link_names: "false", parse: "none" });
    expect([text, blocks]).toEqual([posted.text, posted.blocks]);
    expect(blocksOf(posted).map((block) => block.type)).toEqual(["section", "context"]);
  });

  test("an edit text over 12,000 characters is invalid before the router renders it, and one of 12,000 is sent", async () => {
    const { one, hub, id } = await replied();
    const fence = (length: number) => "`".repeat(length);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: fence(12_001) })).toEqual({ ok: false, code: "invalid" });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: fence(12_000) })).toEqual({ ok: true, ts: replyTs(1) });
  });

  test("a mark's posts, statuses and edits mention at most 10 people besides its owner, and a newer mark in the thread edits an earlier reply that keeps its mentions", async () => {
    const { one, hub, id } = await replied();
    const pings = (from: number, count = 5) => Array.from({ length: count }, (_, at) => `<@U00000001${String(from + at).padStart(2, "0")}>`).join(" ");
    expect(await write(hub, id, { action: "edit", ts: "1700000000.999999", text: `${pings(50)} ${pings(55)}` })).toEqual(notHedgePost);
    answerPost(one, replyTs(2));
    expect(await write(hub, id, { action: "post", text: `${pings(10)} please look` })).toEqual({ ok: true, ts: replyTs(2) });
    expect(await write(hub, id, status(`${pings(20)} working`))).toEqual({ ok: true, ts: statusTs });
    const tooMany = { ok: false, code: "rate_limited", message: "the router allows at most 10 people mentioned per Slack mark" } as const;
    expect(await write(hub, id, { action: "post", text: `${pings(30, 1)} please look` })).toEqual(tooMany);
    expect(await write(hub, id, status(`${pings(30, 1)} working`, 2))).toEqual(tooMany);
    answerPost(one, replyTs(3));
    expect(await write(hub, id, { action: "post", text: `${pings(10)} ${pings(20)} again` })).toEqual({ ok: true, ts: replyTs(3) });
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: `first, for ${pings(12, 1)}` })).toEqual({ ok: true, ts: replyTs(1) });
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: `first, for ${pings(40, 1)}` })).toEqual(tooMany);
    const sent = [...one.slackApi.callsOf("chat.postMessage"), ...one.slackApi.callsOf("chat.update")].map((call) => call.args.text ?? "").join("\n");
    expect(sent).not.toContain(pings(30, 1));
    expect(sent).not.toContain(pings(40, 1));
    const newer = await marked(one, hub, onMessage(person, root));
    expect(await write(hub, newer, { action: "edit", ts: replyTs(2), text: `${pings(10)} done` })).toEqual({ ok: true, ts: replyTs(2) });
    expect(await write(hub, newer, { action: "edit", ts: replyTs(3), text: `${pings(20)} done` })).toEqual({ ok: true, ts: replyTs(3) });
    expect(await write(hub, newer, { action: "edit", ts: replyTs(1), text: `first, for ${pings(40, 1)}` })).toEqual(tooMany);
    expect(await write(hub, newer, { action: "edit", ts: replyTs(2), text: `${pings(10, 4)} and <@${person.user}>` })).toEqual({ ok: true, ts: replyTs(2) });
  });

  test("a status write or status edit refused by its cooldown names no one, so the mark's 10 places stay free", async () => {
    const { one, hub, id } = await replied();
    const pings = (from: number) => Array.from({ length: 5 }, (_, at) => `<@U00000001${String(from + at).padStart(2, "0")}>`).join(" ");
    expect(await write(hub, id, status("working"))).toEqual({ ok: true, ts: statusTs });
    expect(await write(hub, id, status(`${pings(20)} working`))).toEqual({ ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" });
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: `${pings(25)} working` })).toEqual({ ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" });
    answerPost(one, replyTs(2));
    expect(await write(hub, id, { action: "post", text: `${pings(30)} please look` })).toEqual({ ok: true, ts: replyTs(2) });
    answerPost(one, replyTs(3));
    expect(await write(hub, id, { action: "post", text: `${pings(35)} please look too` })).toEqual({ ok: true, ts: replyTs(3) });
  });

  test("is refused, with no Slack call, on another person's reply, a reply in another thread, an unrecorded message, and a reply past its 32 days", async () => {
    const { one, hub, id, database } = await replied();
    const theirs = await connectPairedHub(one, { ...teammate, writes: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const theirMark = await marked(one, theirs.hub, onMessage(teammate, root));
    answerPost(one, replyTs(2));
    expect(await write(theirs.hub, theirMark, { action: "post", text: "theirs" })).toEqual({ ok: true, ts: replyTs(2) });
    const elsewhere = await marked(one, hub, onMessage(person, "1700000000.000900"));
    answerPost(one, replyTs(3));
    expect(await write(hub, elsewhere, { action: "post", text: "elsewhere" })).toEqual({ ok: true, ts: replyTs(3) });
    for (const ts of [replyTs(2), replyTs(3), replyTs(9)]) expect(await write(hub, id, { action: "edit", ts, text: "no" })).toEqual(notHedgePost);
    expect(await write(theirs.hub, theirMark, { action: "edit", ts: replyTs(1), text: "no" })).toEqual(notHedgePost);
    await database`UPDATE bot_posts SET created_at = ${start - statusLifetimeMs} WHERE message_ts = ${replyTs(1)}`;
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "no" })).toEqual(notHedgePost);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });

  test("on a muted thread is muted by owner, and with visible replies off is denied, with no Slack call", async () => {
    const { one, hub, id, database } = await replied();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 0, 0)`;
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "no" })).toEqual(mutedByOwner);
    await database`DELETE FROM muted_threads`;
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "no" })).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });

  test("of a reply someone deleted is denied and forgets the reply, and one Slack leaves unanswered is unknown", async () => {
    const { one, hub, id, database } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "ambiguous" }, 503);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "maybe" })).toEqual(unknownDelivery);
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "gone" })).toEqual(messageGone);
    expect(await database`SELECT * FROM bot_posts`).toEqual([]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "again" })).toEqual(notHedgePost);
  });

  test("a mark takes 120 reply edits, and refusals before the edit use none of them", async () => {
    const { one, hub, id, database } = await replied();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 0, 0)`;
    for (let n = 0; n < 5; n += 1) expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "muted" })).toEqual(mutedByOwner);
    for (let n = 0; n < 5; n += 1) expect(await write(hub, id, { action: "edit", ts: replyTs(9), text: "not ours" })).toEqual(mutedByOwner);
    await database`DELETE FROM muted_threads`;
    for (let n = 0; n < 5; n += 1) expect(await write(hub, id, { action: "edit", ts: replyTs(9), text: "not ours" })).toEqual(notHedgePost);
    for (let n = 0; n < 120; n += 1) {
      if (n % 20 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: `edit ${n}` })).toEqual({ ok: true, ts: replyTs(1) });
    }
    one.clock.advance(60_000);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "one more" })).toEqual(limitMessage("the router allows at most 120 reply edits per Slack mark"));
  });
});

describe("an edit of a status message", () => {
  test("keeps the signed Mute button at the next revision, counts toward the status's edits, waits its cooldown, and answers its ts", async () => {
    const { one, hub, key, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "too soon" })).toEqual(limitMessage("wait 5 seconds between status edits"));
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "second" })).toEqual({ ok: true, ts: statusTs });
    const args = argsOf(one, "chat.update");
    expect([args.channel, args.ts, String(args.text).startsWith("second\n")]).toEqual([channel, statusTs, true]);
    expect(blocksOf(args)[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 1 }]);
    one.clock.advance(5_000);
    expect(await write(hub, id, status("third"))).toEqual({ ok: true, ts: statusTs });
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 2 }]);
  });

  test("after its owner muted it from its button is muted by owner and leaves the stripped status alone", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    const message = { ts: statusTs, thread_ts: root, text: argsOf(one, "chat.postMessage").text, blocks: blocksOf(argsOf(one, "chat.postMessage")) };
    expect(await held(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, signMute(key, { place, epoch: 0, revision: 0, issuedAt: issued }), "1700000002.000100", { message })))).toBe(200);
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "after mute" })).toEqual(mutedByOwner);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
  });

  test("after a channel ID change edits on the new ID and signs the Mute button with it", async () => {
    const { one, hub, key, database } = await setup();
    const id = await marked(one, hub, onMessage(person, root, "G0000000001"));
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    expect(await database`SELECT channel FROM bot_posts`).toEqual([{ channel }]);
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "second" })).toEqual({ ok: true, ts: statusTs });
    expect(argsOf(one, "chat.update").channel).toBe(channel);
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
  });

  test("of a status that is no longer live is refused, and of another person's status is not Hedge's", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    await database`UPDATE mark_status SET state = 'deleted'`;
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "no" })).toEqual({ ok: false, code: "denied", message: "that status message is no longer live, so the router does not edit it" });
    await database`UPDATE bot_posts SET user_id = ${teammate.user}`;
    await database`UPDATE mark_status SET state = 'live', user_id = ${teammate.user}`;
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "no" })).toEqual(notHedgePost);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });
});

describe("channel posts", () => {
  test("are off by default: a broadcast post is denied and uses none of the mark's 50 posts", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (let n = 0; n < 50; n += 1) {
      if (n % 20 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, { action: "post", text: "hi", broadcast: true })).toEqual(channelPostsDenied);
    }
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
    one.clock.advance(60_000);
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: true });
  });

  test("an ephemeral with broadcastButton carries Allow channel posts beside Mute in one actions block, and alone without muteButton, but not on a muted thread", async () => {
    const { one, hub, key, postsKey, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true, broadcastButton: true })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true })).toEqual({ ok: true });
    const allow = channelPostsElement(postsKey, { place, epoch: 0, muteEpoch: 0, allow: true, issuedAt: issued });
    expect(allow.text).toEqual({ type: "plain_text", text: "Allow channel posts" });
    expect(blocksOf(argsOf(one, "chat.postEphemeral", 0))[1]).toEqual({ type: "actions", elements: [muteBlockOf(key, 0, undefined, place, issued), allow] });
    expect(blocksOf(argsOf(one, "chat.postEphemeral", 1))[1]).toEqual({ type: "actions", elements: [allow] });
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 0, 0)`;
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true })).toEqual({ ok: true });
    expect(argsOf(one, "chat.postEphemeral").blocks).toBeUndefined();
  });

  test("the owner's click allows them and confirms privately with Stop channel posts, a broadcast post then goes to the channel, and Stop turns them off again", async () => {
    const { one, hub, postsKey, database } = await setup();
    const id = await marked(one, hub);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey))))).toBe(200);
    expect(await database`SELECT team, user_id, channel, thread_ts, allowed, epoch FROM channel_post_grants`).toEqual([{ team, user_id: person.user, channel, thread_ts: root, allowed: 1, epoch: start }]);
    const confirmation = argsOf(one, "chat.postEphemeral");
    const stop = channelPostsElement(postsKey, { place, epoch: start, muteEpoch: 0, allow: false, issuedAt: issued });
    expect([confirmation.channel, confirmation.user, confirmation.text, confirmation.thread_ts]).toEqual([channel, person.user, channelPostsText.allowed, root]);
    expect(blocksOf(confirmation)[1]).toEqual({ type: "actions", elements: [stop] });
    expect(stop.text.text).toBe("Stop channel posts");
    answerPost(one, replyTs(1));
    expect(await write(hub, id, { action: "post", text: "to everyone", broadcast: true })).toEqual({ ok: true, ts: replyTs(1) });
    expect(argsOf(one, "chat.postMessage")).toMatchObject({ channel, thread_ts: root, reply_broadcast: "true", ...quiet });
    one.clock.advance(1_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, stop.value)))).toBe(200);
    expect(await database`SELECT allowed, epoch FROM channel_post_grants`).toEqual([{ allowed: 0, epoch: start + 1_000 }]);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.stopped);
    expect(await write(hub, id, { action: "post", text: "no", broadcast: true })).toEqual(channelPostsDenied);
    expect(logged(one)).toMatchObject({ "channelPosts ok": 2 });
  });

  test("a teammate's click changes nothing and tells only the teammate", async () => {
    const { one, postsKey, database } = await setup();
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(teammate.user, postsButton(postsKey))))).toBe(200);
    expect(await database`SELECT * FROM channel_post_grants`).toEqual([]);
    expect([argsOf(one, "chat.postEphemeral").user, argsOf(one, "chat.postEphemeral").text]).toEqual([teammate.user, channelPostsText.notOwner]);
  });

  test("a Mute value is refused as a channel posts button and a channel posts value as a Mute button, and a forged or future value is refused", async () => {
    const { one, key, postsKey, database } = await setup();
    const mute = signMute(key, { place, epoch: 0, issuedAt: issued });
    expect((await one.slack.interact(channelPostsClick(person.user, mute))).status).toBe(400);
    expect((await one.slack.interact(muteClick(team, person.user, postsButton(postsKey), "1700000002.000100"))).status).toBe(400);
    expect((await one.slack.interact(channelPostsClick(person.user, postsButton(key)))).status).toBe(400);
    expect((await one.slack.interact(channelPostsClick(person.user, postsButton(postsKey).replace(":0:1:", ":0:0:")))).status).toBe(400);
    expect((await one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { issuedAt: issued + 301 })))).status).toBe(400);
    expect(readChannelPosts(postsKey, "T0000000002", postsButton(postsKey))).toBeUndefined();
    expect(await database`SELECT * FROM channel_post_grants`).toEqual([]);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
  });

  test("an older Allow button after a newer change is stale, a button past its 31 days has expired, and Allow on a muted thread is refused", async () => {
    const { one, postsKey, database } = await setup();
    const allow = postsButton(postsKey);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, allow)))).toBe(200);
    one.clock.advance(1_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { epoch: start, allow: false }))))).toBe(200);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, allow)))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.stale);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { epoch: start + 1_000, issuedAt: issued - 31 * 86_400 - 1 }))))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.expired);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 0, 0)`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { epoch: start + 1_000 }))))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.muted);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
  });

  test("a Mute click stops channel posts in the same commit, so after an unmute a broadcast post stays denied until the owner allows it again", async () => {
    const { one, hub, key, postsKey, database } = await setup();
    const id = await marked(one, hub);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey))))).toBe(200);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    const message = { ts: statusTs, thread_ts: root, text: argsOf(one, "chat.postMessage").text, blocks: blocksOf(argsOf(one, "chat.postMessage")) };
    one.clock.advance(1_000);
    expect(await held(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, signMute(key, { place, epoch: 0, revision: 0, issuedAt: issued }), "1700000002.000100", { message })))).toBe(200);
    expect(await database`SELECT allowed, epoch FROM channel_post_grants`).toEqual([{ allowed: 0, epoch: start + 1_000 }]);
    expect(await write(hub, id, { action: "unmute", unmuteKey: statusKey(7) })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "no", broadcast: true })).toEqual(channelPostsDenied);
  });

  test("the owner may stop channel posts even after turning visible replies off, but not allow them", async () => {
    const { one, postsKey, database } = await setup();
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey))))).toBe(200);
    await database`UPDATE user_settings SET visible_replies = 0`;
    one.clock.advance(1_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { epoch: start, allow: false }))))).toBe(200);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey, { epoch: start + 1_000 }))))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.optedOut);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
  });
});

describe("Send reply to channel", () => {
  const replied = async (settings: Parameters<typeof startTestRouter>[0] = {}, at = channel) => {
    const ready = await setup(settings);
    const id = await marked(ready.one, ready.hub, onMessage(person, root, at));
    answerPost(ready.one, replyTs(1), at);
    expect(await write(ready.hub, id, { action: "post", text: "the answer" })).toMatchObject({ ok: true });
    const posted = argsOf(ready.one, "chat.postMessage");
    const message = { ts: replyTs(1), text: posted.text, blocks: blocksOf(posted) };
    return { ...ready, id, posted, message };
  };
  const posts = (one: TestRouter) => one.slackApi.callsOf("chat.postMessage").length;
  const updates = (one: TestRouter) => one.slackApi.callsOf("chat.update").length;
  const broadcastOf = async (database: SQL, ts = replyTs(1)) => (await database`SELECT broadcast FROM bot_posts WHERE message_ts = ${ts}`).map((row: { broadcast: number }) => row.broadcast);

  test("by the owner shows the same reply in the channel with chat.update and only channel, ts and reply_broadcast, posts no copy, and marks the reply as sent to the channel", async () => {
    const { one, hub, id, database } = await replied();
    const before = posts(one);
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, { ts: replyTs(1) })))).toBe(200);
    expect(one.slackApi.callsOf("chat.update").map((call) => call.args)).toEqual([{ channel, ts: replyTs(1), reply_broadcast: "true" }]);
    expect(posts(one)).toBe(before);
    expect(await eventually(async () => (await broadcastOf(database)).includes(1))).toBe(true);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "after" })).toEqual(broadcastEditDenied);
    expect(await database`SELECT message_ts, user_id, root_ts, kind, broadcast FROM bot_posts`).toEqual([{ message_ts: replyTs(1), user_id: person.user, root_ts: root, kind: "post", broadcast: 1 }]);
    await new Promise((wake) => setImmediate(wake));
    expect(logged(one)).toMatchObject({ "broadcastReply ok": 1 });
  });

  test("a reply shown in the channel needs Allow channel posts for its next edit, and a later click says it is already shown without calling Slack", async () => {
    const { one, hub, id, database } = await replied();
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "t1" })))).toBe(200);
    expect(await eventually(async () => (await broadcastOf(database)).includes(1))).toBe(true);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual(broadcastEditDenied);
    expect(updates(one)).toBe(1);
    one.clock.advance(60_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "t2" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").user, argsOf(one, "chat.postEphemeral").text]).toEqual([person.user, channelPostsText.alreadyBroadcast]);
    expect(updates(one)).toBe(1);
    expect(logged(one)).toMatchObject({ "broadcastReply ok": 1, "broadcastReply already": 1 });
  });

  test("by a teammate, on a message Hedge did not post, or on a reply past its 32 days tells only the clicker and calls no Slack method that changes a message", async () => {
    const { one, message, database } = await replied();
    const before = posts(one);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(teammate.user, message, { trigger_id: "t1" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").user, argsOf(one, "chat.postEphemeral").text, argsOf(one, "chat.postEphemeral").thread_ts]).toEqual([teammate.user, channelPostsText.notOwnReply, root]);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ...message, ts: replyTs(9) }, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    await database`UPDATE bot_posts SET created_at = ${start - statusLifetimeMs}`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t3" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    expect([posts(one), updates(one)]).toEqual([before, 0]);
  });

  test("needs the owner's visible replies and the workspace switch, and refuses a status message, the thread's parent, and a row whose root is no Slack timestamp, with no Slack call", async () => {
    const { one, message, database } = await replied();
    const before = posts(one);
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.optedOut);
    await database`UPDATE user_settings SET visible_replies = 1`;
    await database`UPDATE bot_posts SET kind = 'status', status_key = ${statusKey()}`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notReply);
    await database`UPDATE bot_posts SET kind = 'post', status_key = NULL, message_ts = ${root}`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ts: root }, { trigger_id: "t3" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    await database`UPDATE bot_posts SET message_ts = ${replyTs(1)}, root_ts = 'not-a-ts'`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ts: replyTs(1), thread_ts: undefined }, { trigger_id: "t4" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    expect([posts(one), updates(one)]).toEqual([before, 0]);
    const off = await setup({ allowVisibleReplies: false });
    expect(await held(off.one, "chat.postEphemeral", () => off.one.slack.interact(broadcastShortcut(person.user, message)))).toBe(200);
    expect(argsOf(off.one, "chat.postEphemeral").text).toBe(channelPostsText.notAllowed);
    expect(updates(off.one)).toBe(0);
  });

  test("a click Slack sends again, or a second click on the same reply within a minute, calls Slack once", async () => {
    const { one, message } = await replied();
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    one.clock.advance(1_000);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" }))).status).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" }))).status).toBe(200);
    expect(updates(one)).toBe(1);
    expect(logged(one)).toMatchObject({ "broadcastReply duplicate": 2 });
  });

  test("past 20 clicks a minute a person's clicks reach neither the database nor Slack", async () => {
    const { one, message } = await replied();
    const calls = one.slackApi.botCalls.length;
    for (let n = 0; n < 21; n += 1) expect((await one.slack.interact(broadcastShortcut(teammate.user, { ...message, ts: replyTs(100 + n) }, { trigger_id: `t${n}` }))).status).toBe(200);
    await eventually(async () => one.slackApi.botCalls.length >= calls + 10);
    expect(logged(one)).toMatchObject({ "broadcastReply limited": 1 });
  });

  test("after a channel ID change updates the reply on the new ID from the old one, and marks the row a click on the new ID finds", async () => {
    const { one, hub, id, message, database } = await replied({}, "G0000000001");
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1", channel: { id: "G0000000001", name: "old" } })))).toBe(200);
    expect(argsOf(one, "chat.update")).toEqual({ channel, ts: replyTs(1), reply_broadcast: "true" });
    expect(await eventually(async () => (await broadcastOf(database)).includes(1))).toBe(true);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual(broadcastEditDenied);
    one.clock.advance(60_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.alreadyBroadcast);
    expect(updates(one)).toBe(1);
  });

  test("Slack's Retry-After on chat.update holds back the next click without a Slack call, and still lets the private note through", async () => {
    const { one, message } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "30" });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.failed);
    one.clock.advance(1_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.failed);
    expect(updates(one)).toBe(1);
    expect(logged(one)).toMatchObject({ "broadcastReply failed": 1, "broadcastReply limited": 1 });
  });
});

describe.each([
  ["SQLite", databaseFile],
  ["memory", () => ":memory:"],
])("the bot_posts and channel_post_grants tables on %s", (_name, urlOf) => {
  const open = async () => {
    let time = start;
    const store = await openStore(urlOf(), { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    return { store, advance: (ms: number) => (time += ms), at: () => time };
  };
  const paired = async (store: Store, visible = true) => {
    await store.resume(person, 1);
    if (visible) await store.chooseVisibleReplies(person, true, 1);
  };
  const post = (overrides: Partial<BotPost> = {}): BotPost => ({ team, channel, messageTs: replyTs(1), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false, ...overrides });
  const recorded = (overrides: Partial<BotPost> = {}, createdAt = start) => ({ ...post(overrides), createdAt });

  test("a recorded post reads back by its channel or an old ID of it, goes at 32 days, and is deleted on request", async () => {
    const { store, advance } = await open();
    await store.recordBotPost(post({ channel: "G0000000001" }));
    expect(await store.botPostOf(team, "G0000000001", replyTs(1))).toEqual(recorded({ channel: "G0000000001" }));
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await store.botPostOf(team, "G0000000001", replyTs(1))).toEqual(recorded());
    expect(await store.botPostOf(team, channel, replyTs(1))).toEqual(recorded());
    expect(await store.botPostOf("T0000000002", channel, replyTs(1))).toBeUndefined();
    await store.recordBotPost(post({ messageTs: replyTs(2) }));
    await store.deleteBotPost(team, "G0000000001", replyTs(2));
    expect(await store.botPostOf(team, channel, replyTs(2))).toBeUndefined();
    advance(statusLifetimeMs);
    expect(await store.botPostOf(team, channel, replyTs(1))).toBeUndefined();
    await store.recordBotPost(post({ messageTs: replyTs(3) }));
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toEqual(recorded({ messageTs: replyTs(3) }, start + statusLifetimeMs));
    advance(statusLifetimeMs - 1);
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toEqual(recorded({ messageTs: replyTs(3) }, start + statusLifetimeMs));
    advance(1);
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toBeUndefined();
  });

  test("a toggle needs a pairing, allows only at the current epoch with visible replies on and no mute, stops at any epoch, and moves the epoch to at least its own time", async () => {
    const { store, advance, at } = await open();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "unpaired", allowed: false, epoch: 0, muteEpoch: 0, channel });
    await paired(store);
    expect(await store.toggleChannelPosts(place, 5, 0, true)).toEqual({ outcome: "stale", allowed: false, epoch: 0, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, 0, 3, true)).toEqual({ outcome: "stale", allowed: false, epoch: 0, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: start, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, start, 0, true)).toEqual({ outcome: "already", allowed: true, epoch: start, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, 0, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, start + 1, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1, muteEpoch: 0, channel });
    await store.chooseVisibleReplies(person, false, 2);
    expect(await store.toggleChannelPosts(place, start + 1, 0, true)).toEqual({ outcome: "optedOut", allowed: false, epoch: start + 1, muteEpoch: 0, channel });
    await store.chooseVisibleReplies(person, true, 3);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.toggleChannelPosts(place, start + 1, 0, true)).toEqual({ outcome: "muted", allowed: false, epoch: start + 2, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, start + 2, 0, true)).toEqual({ outcome: "muted", allowed: false, epoch: start + 2, muteEpoch: 0, channel });
    advance(5_000);
    expect(await store.toggleChannelPosts({ ...place, rootTs: "1700000000.000900" }, 0, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: at(), muteEpoch: 0, channel });
  });

  test("a mute stops channel posts in the same transaction and moves their epoch, so the Allow button from before the mute is stale", async () => {
    const { store, advance } = await open();
    await paired(store);
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    advance(1_000);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.toggleChannelPosts(place, 0, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1_000, muteEpoch: 0, channel });
    const writer = { ...person, generation: 1, id: "Ev0000000001" };
    expect(await store.claim(person, 1, writer.id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    expect(await store.unmuteThread(writer, place, statusKey(9))).toBe("unmuted");
    expect(await store.toggleChannelPosts(place, start, 0, true)).toMatchObject({ outcome: "stale" });
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false, broadcastEpoch: start + 1_000 });
  });

  test("after the sweep deleted a toggle 32 days old, the next toggle's epoch is past every epoch a 31 day old button carries", async () => {
    const { store, advance, at } = await open();
    await paired(store);
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ epoch: start });
    advance(statusLifetimeMs);
    await store.sweep();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: at(), muteEpoch: 0, channel });
    expect(at()).toBeGreaterThan(start);
  });

  test("a channel ID change moves the grants, the newer epoch's choice wins, and the move stops them where the thread is muted", async () => {
    const { store, advance } = await open();
    await paired(store);
    const at = (where: string, rootTs: string): ThreadPlace => ({ ...place, channel: where, rootTs });
    const [newerOld, newerNew, muted] = ["1700000000.000101", "1700000000.000102", "1700000000.000103"];
    expect(await store.toggleChannelPosts(at(channel, newerOld), 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, newerOld), 0, 0, false)).toMatchObject({ outcome: "stopped" });
    expect(await store.toggleChannelPosts(at("G0000000001", newerNew), 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, muted), 0, 0, true)).toMatchObject({ outcome: "allowed" });
    advance(1_000);
    expect(await store.toggleChannelPosts(at("G0000000001", newerOld), 0, 0, true)).toMatchObject({ outcome: "allowed", epoch: start + 1_000 });
    expect(await store.toggleChannelPosts(at(channel, newerNew), 0, 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, newerNew), start + 1_000, 0, false)).toMatchObject({ outcome: "stopped", epoch: start + 1_001 });
    expect(await store.muteThread(at("G0000000001", muted), 0)).toBe("muted");
    advance(1_000);
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await store.toggleChannelPosts(at("G0000000001", newerOld), 0, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 2_000, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(at(channel, newerNew), 0, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1_001, muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(at(channel, muted), 0, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1_000, muteEpoch: 0, channel });
  });

  test("a mute with no grant yet still writes a stop at its own time, so an Allow button from before the mute is stale after the unmute", async () => {
    const { store } = await open();
    await paired(store);
    const writer = { ...person, generation: 1, id: "Ev0000000001" };
    expect(await store.claim(person, 1, writer.id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.toggleChannelPosts(place, 0, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start, muteEpoch: 0, channel });
    expect(await store.unmuteThread(writer, place, statusKey(3))).toBe("unmuted");
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "stale", allowed: false, epoch: start, muteEpoch: start, channel });
    expect(await store.toggleChannelPosts(place, start, 0, true)).toEqual({ outcome: "stale", allowed: false, epoch: start, muteEpoch: start, channel });
    expect(await store.toggleChannelPosts(place, start, start, true)).toEqual({ outcome: "allowed", allowed: true, epoch: start + 1, muteEpoch: start, channel });
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: true, epoch: start });
  });

  if (urlOf() !== ":memory:") {
    test("a mute and unmute an older router stored, which left the grant alone, stop the grant, also when they reach it through a channel ID change", async () => {
      const url = databaseFile();
      let time = start;
      const store = await openStore(url, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
      closers.push(store.close);
      const database = new SQL(url);
      opened.push(database);
      await paired(store);
      const writer = { ...person, generation: 1, id: "Ev0000000001" };
      expect(await store.claim(person, 1, writer.id, { channel, ts: root, threadTs: "" })).toBe("inserted");
      const other = { ...place, rootTs: "1700000000.000900" };
      expect(await store.claim(person, 1, "Ev0000000002", { channel, ts: other.rootTs, threadTs: "" })).toBe("inserted");
      expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
      expect(await store.toggleChannelPosts(other, 0, 0, true)).toMatchObject({ outcome: "allowed" });
      await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 0, ${time})`;
      expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false });
      await database`UPDATE muted_threads SET muted = 0, epoch = ${time + 1}`;
      expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false, muted: false, epoch: time + 1 });
      expect(await store.toggleChannelPosts(place, start, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1, muteEpoch: start + 1, channel });
      expect(await store.toggleChannelPosts(place, start + 1, 0, true)).toMatchObject({ outcome: "stale" });
      expect(await store.toggleChannelPosts(place, start + 1, start + 1, true)).toMatchObject({ outcome: "allowed" });
      expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: true });
      await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'G0000000001', ${other.rootTs}, 0, ${time + 5}, ${time})`;
      time += 1_000;
      expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toEqual({ moved: 1, to: channel });
      expect(await database`SELECT thread_ts, allowed FROM channel_post_grants ORDER BY thread_ts`).toEqual([
        { thread_ts: root, allowed: 1 },
        { thread_ts: other.rootTs, allowed: 0 },
      ]);
      expect(await store.writeMark(person, 1, "Ev0000000002", other.rootTs)).toMatchObject({ broadcastAllowed: false });
    });

    test("a channel ID change keeps the broadcast and Mute flags of a bot post when both IDs hold it", async () => {
      const url = databaseFile();
      const store = await openStore(url, { now: () => start, after: () => () => undefined, counts: createCounts(() => start, () => undefined) });
      closers.push(store.close);
      await store.recordBotPost(post({ channel: "G0000000001", broadcast: true }));
      await store.recordBotPost(post({ channel, hasMute: true }));
      expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
      expect(await store.botPostOf(team, channel, replyTs(1))).toEqual(recorded({ broadcast: true, hasMute: true }));
    });
  }

  if (urlOf() !== ":memory:") {
    test("a channel ID change stops a grant on any epoch tie, and stops one past its 32 days, while a younger grant that only the old ID holds keeps its choice", async () => {
      const url = databaseFile();
      let time = start;
      const store = await openStore(url, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
      closers.push(store.close);
      const database = new SQL(url);
      opened.push(database);
      const rows = [
        ["G0000000001", "1700000000.000101", 1],
        [channel, "1700000000.000101", 0],
        ["G0000000001", "1700000000.000102", 1],
        [channel, "1700000000.000102", 1],
        ["G0000000001", "1700000000.000103", 0],
        [channel, "1700000000.000103", 1],
        ["G0000000001", "1700000000.000104", 1],
      ] as const;
      for (const [where, rootTs, allowed] of rows) await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, updated_at) VALUES (${team}, ${person.user}, ${where}, ${rootTs}, ${allowed}, 7, ${time})`;
      await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, updated_at) VALUES (${team}, ${person.user}, 'G0000000001', '1700000000.000105', 1, 7, ${time - statusLifetimeMs})`;
      time += 1_000;
      expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
      expect(await database`SELECT channel, thread_ts, allowed, epoch FROM channel_post_grants ORDER BY thread_ts`).toEqual([
        { channel, thread_ts: "1700000000.000101", allowed: 0, epoch: 7 },
        { channel, thread_ts: "1700000000.000102", allowed: 0, epoch: 7 },
        { channel, thread_ts: "1700000000.000103", allowed: 0, epoch: 7 },
        { channel, thread_ts: "1700000000.000104", allowed: 1, epoch: 7 },
        { channel, thread_ts: "1700000000.000105", allowed: 0, epoch: time },
      ]);
    });
  }
});

describe("channel posts and edits after the round 1 review", () => {
  const allowed = async (one: TestRouter, postsKey: Buffer) => {
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey))))).toBe(200);
    return channelPostsElement(postsKey, { place, epoch: start, muteEpoch: 0, allow: false, issuedAt: issued }).value;
  };
  const sendWrite = (hub: TestHub, requestId: string, id: string, action: Record<string, unknown>) => hub.send({ type: "write", requestId, id, ...action });
  const answers = async (hub: TestHub, count: number) => {
    const all: Record<string, unknown> = {};
    for (let n = 0; n < count; n += 1) {
      const { type: _type, requestId, ...written } = await hub.nextOf("written");
      all[requestId] = written;
    }
    return all;
  };

  test("a broadcast post waits in the thread's queue and reads the grant again there, so a Stop that lands while it waits keeps it out of Slack", async () => {
    const { one, hub, postsKey } = await setup();
    const id = await marked(one, hub);
    const stop = await allowed(one, postsKey);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    const posts = one.slackApi.callsOf("chat.postMessage").length;
    one.clock.advance(5_000);
    const hold = one.slackApi.holdBot("chat.update");
    sendWrite(hub, "edit", id, status("second"));
    await hold.callArrived;
    sendWrite(hub, "broadcast", id, { action: "post", text: "to everyone", broadcast: true });
    expect(await eventually(async () => one.slackApi.callsOf("chat.postMessage").length > posts)).toBe(false);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, stop)))).toBe(200);
    hold.release();
    expect(await answers(hub, 2)).toEqual({ edit: { ok: true, ts: statusTs }, broadcast: channelPostsDenied });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(posts);
  });

  test("a reply sent to the channel is recorded as a channel post, and its edit needs channel posts still allowed and uses none of the mark's edits when refused", async () => {
    const { one, hub, postsKey, database } = await setup();
    const id = await marked(one, hub);
    const stop = await allowed(one, postsKey);
    answerPost(one, replyTs(1));
    expect(await write(hub, id, { action: "post", text: "to everyone", broadcast: true })).toEqual({ ok: true, ts: replyTs(1) });
    answerPost(one, replyTs(2));
    expect(await write(hub, id, { action: "post", text: "in the thread" })).toEqual({ ok: true, ts: replyTs(2) });
    expect(await database`SELECT message_ts, broadcast FROM bot_posts ORDER BY message_ts`).toEqual([
      { message_ts: replyTs(1), broadcast: 1 },
      { message_ts: replyTs(2), broadcast: 0 },
    ]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual({ ok: true, ts: replyTs(1) });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, stop)))).toBe(200);
    const pings = (from: number) => Array.from({ length: 5 }, (_, at) => `<@U00000002${String(from + at).padStart(2, "0")}>`).join(" ");
    for (let n = 0; n < 5; n += 1) expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: `again for ${pings(n % 2 === 0 ? 0 : 10)}` })).toEqual(broadcastEditDenied);
    expect(await write(hub, id, { action: "edit", ts: replyTs(2), text: `still mine, for ${pings(20)}` })).toEqual({ ok: true, ts: replyTs(2) });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
    for (let n = 0; n < 118; n += 1) {
      if (n % 15 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, { action: "edit", ts: replyTs(2), text: `edit ${n}` })).toEqual({ ok: true, ts: replyTs(2) });
    }
  });

  test("an edit of a status from a hub without threadMute keeps the status's Mute button", async () => {
    const { one, hub, key, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    expect(await database`SELECT has_mute FROM bot_posts`).toEqual([{ has_mute: 1 }]);
    const again = await connectPairedHub(one, { ...person, writes: true, replyEdit: true });
    expect(again.first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    expect(await again.hub.nextOf("event")).toMatchObject({ id });
    const later = await marked(one, again.hub, onMessage(person, root));
    one.clock.advance(5_000);
    expect(await write(again.hub, later, { action: "edit", ts: statusTs, text: "second" })).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
  });

  test("an edit of a status posted more than 32 days ago is refused even when its last edit is recent, and a status Hedge has no row for is not Hedge's", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true, ts: statusTs });
    await database`UPDATE bot_posts SET created_at = ${start - statusLifetimeMs}`;
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "old" })).toEqual(notHedgePost);
    await database`DELETE FROM bot_posts`;
    expect(await write(hub, id, { action: "edit", ts: statusTs, text: "unrecorded" })).toEqual(notHedgePost);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 1 }]);
  });

  test("Slack's Retry-After on a reply edit holds every edit, reply or status, until it passes, and the held edits reach no Slack call", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    answerPost(one, replyTs(1));
    expect(await write(hub, id, { action: "post", text: "first" })).toEqual({ ok: true, ts: replyTs(1) });
    expect(await write(hub, id, status("working"))).toEqual({ ok: true, ts: statusTs });
    one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "20" });
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual(slackRateLimited("20"));
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual(slackHeldEdits);
    one.clock.advance(5_000);
    expect(await write(hub, id, status("later"))).toEqual(slackHeldStatusEdits);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    one.clock.advance(15_000);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited" })).toEqual({ ok: true, ts: replyTs(1) });
  });

  test("an Allow or Stop button signed before a channel ID change still works from either ID, confirms on the new ID, and signs the next button with it", async () => {
    const { one, postsKey, database } = await setup();
    const old = { ...place, channel: "G0000000001" };
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    const allow = signChannelPosts(postsKey, { place: old, epoch: 0, muteEpoch: 0, allow: true, issuedAt: issued });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, allow)))).toBe(200);
    expect(await database`SELECT channel, allowed FROM channel_post_grants`).toEqual([{ channel, allowed: 1 }]);
    const confirmation = argsOf(one, "chat.postEphemeral");
    expect([confirmation.channel, confirmation.thread_ts, confirmation.text]).toEqual([channel, root, channelPostsText.allowed]);
    expect(blocksOf(confirmation)[1]).toEqual({ type: "actions", elements: [channelPostsElement(postsKey, { place, epoch: start, muteEpoch: 0, allow: false, issuedAt: issued })] });
    one.clock.advance(1_000);
    const stop = signChannelPosts(postsKey, { place: old, epoch: start, muteEpoch: 0, allow: false, issuedAt: issued });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, stop, { channel: { id: "G0000000001", name: "old" } })))).toBe(200);
    expect(await database`SELECT channel, allowed FROM channel_post_grants`).toEqual([{ channel, allowed: 0 }]);
    expect([argsOf(one, "chat.postEphemeral").channel, argsOf(one, "chat.postEphemeral").text]).toEqual([channel, channelPostsText.stopped]);
    expect((await one.slack.interact(channelPostsClick(person.user, allow, { channel: { id: "C0000000002", name: "elsewhere" } }))).status).toBe(400);
  });
});

describe("Send reply to channel after the round 1 review", () => {
  const replied = async (text = "the answer", at = channel) => {
    const ready = await setup();
    const id = await marked(ready.one, ready.hub, onMessage(person, root, at));
    answerPost(ready.one, replyTs(1), at);
    expect(await write(ready.hub, id, { action: "post", text })).toMatchObject({ ok: true });
    const message = { ts: replyTs(1) };
    return { ...ready, id, message };
  };
  const updates = (one: TestRouter) => one.slackApi.callsOf("chat.update").length;
  const rowsOf = (database: SQL) => database`SELECT message_ts, broadcast FROM bot_posts`;

  test("a click on the old and the new ID of a renamed channel shares one cooldown, so Slack gets one chat.update", async () => {
    const { one, message } = await replied("the answer", "G0000000001");
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1", channel: { id: "G0000000001", name: "old" } })))).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" }))).status).toBe(200);
    expect(await eventually(async () => updates(one) > 1)).toBe(false);
    expect(logged(one)).toMatchObject({ "broadcastReply ok": 1, "broadcastReply duplicate": 1 });
  });

  test("a refused click lets Slack's redelivery of the same click through once the owner fixed the cause", async () => {
    const { one, message, database } = await replied();
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.optedOut);
    await database`UPDATE user_settings SET visible_replies = 1`;
    one.clock.advance(1_000);
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.update").reply_broadcast).toBe("true");
  });

  test("an update Slack may or may not have made tells the owner to check the channel, keeps the click and the cooldown, and keeps the row fenced for edits", async () => {
    const { one, hub, id, message, database } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "ambiguous" }, 503);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").text, argsOf(one, "chat.postEphemeral").user]).toEqual([channelPostsText.unconfirmed, person.user]);
    one.clock.advance(1_000);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" }))).status).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" }))).status).toBe(200);
    expect(await eventually(async () => updates(one) > 1)).toBe(false);
    expect(await rowsOf(database)).toEqual([{ message_ts: replyTs(1), broadcast: 1 }]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited after ambiguous" })).toEqual({ ok: false, code: "denied", message: "channel posts are not allowed for this thread, so this channel-shared reply cannot be edited" });
    expect(logged(one)).toMatchObject({ "broadcastReply unknown": 1, "broadcastReply duplicate": 2 });
  });

  test("Slack's cant_broadcast_message tells the owner privately and keeps the row fenced for edits", async () => {
    const { one, hub, id, message, database } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "cant_broadcast_message" });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").text, argsOf(one, "chat.postEphemeral").user]).toEqual([channelPostsText.cantBroadcast, person.user]);
    expect(await rowsOf(database)).toEqual([{ message_ts: replyTs(1), broadcast: 1 }]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "edited after refusal" })).toEqual({ ok: false, code: "denied", message: "channel posts are not allowed for this thread, so this channel-shared reply cannot be edited" });
    expect(logged(one)).toMatchObject({ "broadcastReply denied": 1 });
  });

  test("a definite Slack failure other than cant_broadcast_message clears the broadcast fence so edits and retries still work", async () => {
    const { one, hub, id, message, database } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "channel_not_found" });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(await rowsOf(database)).toEqual([{ message_ts: replyTs(1), broadcast: 0 }]);
    expect(await write(hub, id, { action: "edit", ts: replyTs(1), text: "still editable" })).toEqual({ ok: true, ts: replyTs(1) });
    one.slackApi.answerBot("chat.update", { ok: true });
    one.clock.advance(1_000);
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(await rowsOf(database)).toEqual([{ message_ts: replyTs(1), broadcast: 1 }]);
  });

  test("Slack's message_not_found deletes the row, tells the owner the reply is gone, and forgets the click and the cooldown", async () => {
    const { one, message, database } = await replied();
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").text, argsOf(one, "chat.postEphemeral").user]).toEqual([channelPostsText.gone, person.user]);
    expect(await rowsOf(database)).toEqual([]);
    one.clock.advance(1_000);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    expect(updates(one)).toBe(1);
    expect(logged(one)).toMatchObject({ "broadcastReply gone": 1, "broadcastReply denied": 1 });
  });

  test("a bot, or a person Slack does not name as the workspace's own outside a channel Slack marks unshared, can neither send a reply to the channel nor click Allow", async () => {
    const { one, message, postsKey, database } = await replied();
    const noTeam = { id: person.user, username: "someone", name: "someone" };
    for (const overrides of [{ user: { ...noTeam, team_id: team, is_bot: true } }, { user: { ...noTeam, team_id: team }, bot_id: "B0000000001" }, { user: noTeam }, { user: noTeam, is_ext_shared_channel: true }]) {
      expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: `t${JSON.stringify(overrides).length}`, ...overrides }))).status).toBe(400);
      expect((await one.slack.interact(channelPostsClick(person.user, postsButton(postsKey), overrides))).status).toBe(400);
    }
    expect(await database`SELECT * FROM channel_post_grants`).toEqual([]);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey), { user: noTeam, is_ext_shared_channel: false })))).toBe(200);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 1 }]);
    expect(updates(one)).toBe(0);
  });

  test("a click before a channel ID change and a click after it share one cooldown, so Slack gets one chat.update", async () => {
    const { one, message } = await replied("the answer", "G0000000001");
    expect(await held(one, "chat.update", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1", channel: { id: "G0000000001", name: "old" } })))).toBe(200);
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" }))).status).toBe(200);
    expect(await eventually(async () => updates(one) > 1)).toBe(false);
    expect(logged(one)).toMatchObject({ "broadcastReply ok": 1, "broadcastReply duplicate": 1 });
  });
});

describe("channel posts and edits after the round 2 review", () => {
  const openAt = async () => {
    const url = databaseFile();
    let time = start;
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const writer = { ...person, generation: 1, id: "Ev0000000001" };
    expect(await store.claim(person, 1, writer.id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    return { store, database, writer, advance: (ms: number) => (time += ms), at: () => time };
  };

  test("a grant past its 32 days allows nothing even before the sweep, and a Stop writes a revocation that a grant an older router kept on an old ID never undoes", async () => {
    const { store, database, writer, advance, at } = await openAt();
    await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 1, 7, 0, ${start - statusLifetimeMs + 1})`;
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: true, broadcastEpoch: 7 });
    advance(1);
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false, broadcastEpoch: 0 });
    expect(await store.toggleChannelPosts(place, 7, 0, true)).toMatchObject({ outcome: "stale", epoch: 0 });
    expect(await store.toggleChannelPosts(place, 7, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: at(), muteEpoch: 0, channel });
    expect(await store.toggleChannelPosts(place, at(), 0, false)).toEqual({ outcome: "already", allowed: false, epoch: at(), muteEpoch: 0, channel });
    await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${team}, ${person.user}, 'G0000000001', ${root}, 1, ${at() - 1}, 0, ${at()})`;
    advance(1_000);
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await database`SELECT channel, allowed, epoch FROM channel_post_grants`).toEqual([{ channel, allowed: 0, epoch: start + 1 }]);
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false });
    const other = { ...place, rootTs: "1700000000.000900" };
    expect(await store.toggleChannelPosts(other, 0, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: at(), muteEpoch: 0, channel });
    expect(await database`SELECT allowed, epoch FROM channel_post_grants WHERE thread_ts = ${other.rootTs}`).toEqual([{ allowed: 0, epoch: at() }]);
  });

  test("an Allow signed before an older router muted and unmuted the thread is stale, since that moved the mute epoch and no grant, while a Stop with an older mute epoch still stops at the current one", async () => {
    const { store, database, writer } = await openAt();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 0, ${start + 5}, ${start})`;
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toEqual({ outcome: "stale", allowed: false, epoch: 0, muteEpoch: start + 5, channel });
    expect(await database`SELECT * FROM channel_post_grants`).toEqual([]);
    expect(await store.toggleChannelPosts(place, 0, start + 5, true)).toEqual({ outcome: "allowed", allowed: true, epoch: start, muteEpoch: start + 5, channel });
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: true, epoch: start + 5 });
    expect(await store.toggleChannelPosts(place, start, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1, muteEpoch: start + 5, channel });
    expect(await database`SELECT allowed, mute_epoch FROM channel_post_grants`).toEqual([{ allowed: 0, mute_epoch: start + 5 }]);
  });

  test("a button signs its mute epoch with its grant epoch, so a changed mute epoch fails its signature, and its value stays within Slack's 2,000 characters", () => {
    const key = channelPostsKeyOf(muteKeyOf("k".repeat(32)));
    const button: ChannelPostsButton = { place: { ...place, user: "U".repeat(64), channel: `C${"0".repeat(30)}` }, epoch: 999_999_999_999_999, muteEpoch: 999_999_999_999_999, allow: true, issuedAt: 999_999_999_999 };
    const value = signChannelPosts(key, button);
    expect(value.length).toBeLessThan(channelPostsValueLimit);
    expect(readChannelPosts(key, team, value)).toEqual(button);
    const small = signChannelPosts(key, { place, epoch: 5, muteEpoch: 6, allow: false, issuedAt: issued });
    expect(readChannelPosts(key, team, small)).toEqual({ place, epoch: 5, muteEpoch: 6, allow: false, issuedAt: issued });
    expect(readChannelPosts(key, team, small.replace(":5:6:0:", ":5:7:0:"))).toBeUndefined();
    expect(readChannelPosts(key, team, small.replace(":5:6:0:", ":5:0:"))).toBeUndefined();
  });

  test("an ephemeral's Allow button carries the thread's mute epoch, and a click of one from before an unmute is stale while the new one allows", async () => {
    const { one, hub, postsKey, database } = await setup();
    const id = await marked(one, hub);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${root}, 0, ${start + 5}, ${start})`;
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true })).toEqual({ ok: true });
    const fresh = channelPostsElement(postsKey, { place, epoch: 0, muteEpoch: start + 5, allow: true, issuedAt: issued });
    expect(blocksOf(argsOf(one, "chat.postEphemeral"))[1]).toEqual({ type: "actions", elements: [fresh] });
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, postsButton(postsKey))))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.stale);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(channelPostsClick(person.user, fresh.value)))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.allowed);
    expect(blocksOf(argsOf(one, "chat.postEphemeral"))[1]).toEqual({ type: "actions", elements: [channelPostsElement(postsKey, { place, epoch: start, muteEpoch: start + 5, allow: false, issuedAt: issued })] });
  });

  test("an Allow whose commit sees a channel ID change confirms on the ID it committed at and signs the next button with that ID and its mute epoch", async () => {
    let time = start;
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(databaseFile(), { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      return { ok: true, body: {} };
    };
    const renaming: Store = {
      ...store,
      toggleChannelPosts: async (...args: Parameters<Store["toggleChannelPosts"]>) => {
        await store.moveMutedChannel(team, channel, "C0000000002", 100);
        return store.toggleChannelPosts(...args);
      },
    };
    const muteKey = muteKeyOf("k".repeat(32));
    const postsKey = channelPostsKeyOf(muteKey);
    const posts = createChannelPosts({ team, muteKey, store: renaming, slack, counts, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await posts.click(channelPostsClick(person.user, postsButton(postsKey)))).status).toBe(200);
    expect(await eventually(async () => calls.length > 0)).toBe(true);
    const [told] = calls;
    expect([told?.method, told?.args.channel, told?.args.thread_ts, told?.args.text]).toEqual(["chat.postEphemeral", "C0000000002", root, channelPostsText.allowed]);
    expect((told?.args.blocks as Record<string, unknown>[])[1]).toEqual({ type: "actions", elements: [channelPostsElement(postsKey, { place: { ...place, channel: "C0000000002" }, epoch: start, muteEpoch: 0, allow: false, issuedAt: issuedAtOf(time) })] });
  });

  test("a status write or edit refused by the mention cap leaves the status's Mute record, edits and expiry as they were", async () => {
    const { one, hub, database } = await setup({}, { threadMute: false });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    const before = await database`SELECT edits, updated_at, expires_at FROM mark_status`;
    const muting = await connectPairedHub(one, { ...person, writes: true, threadMute: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    await muting.hub.nextOf("event");
    const second = await marked(one, muting.hub, onMessage(person, root));
    const pings = (from: number) => Array.from({ length: 5 }, (_, at) => `<@U00000001${String(from + at).padStart(2, "0")}>`).join(" ");
    answerPost(one, replyTs(2));
    expect(await write(muting.hub, second, { action: "post", text: pings(10) })).toEqual({ ok: true, ts: replyTs(2) });
    answerPost(one, replyTs(3));
    expect(await write(muting.hub, second, { action: "post", text: pings(20) })).toEqual({ ok: true, ts: replyTs(3) });
    one.clock.advance(5_000);
    const tooMany = { ok: false, code: "rate_limited", message: "the router allows at most 10 people mentioned per Slack mark" } as const;
    expect(await write(muting.hub, second, status(`${pings(30)} second`))).toEqual(tooMany);
    expect(await write(muting.hub, second, { action: "edit", ts: statusTs, text: `${pings(30)} second` })).toEqual(tooMany);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await database`SELECT has_mute FROM bot_posts WHERE message_ts = ${statusTs}`).toEqual([{ has_mute: 0 }]);
    expect(await database`SELECT edits, updated_at, expires_at FROM mark_status`).toEqual(before);
  });

  test("a status posted without Mute and edited with it keeps Mute on an edit by ts from a hub without threadMute", async () => {
    const { one, hub, key, database } = await setup({}, { threadMute: false });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.postMessage"))).toHaveLength(2);
    expect(await database`SELECT has_mute FROM bot_posts`).toEqual([{ has_mute: 0 }]);
    const muting = await connectPairedHub(one, { ...person, writes: true, threadMute: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    await muting.hub.nextOf("event");
    const second = await marked(one, muting.hub, onMessage(person, root));
    one.clock.advance(5_000);
    expect(await write(muting.hub, second, status("second"))).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(await database`SELECT has_mute FROM bot_posts`).toEqual([{ has_mute: 1 }]);
    const plain = await connectPairedHub(one, { ...person, writes: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    await plain.hub.nextOf("event");
    await plain.hub.nextOf("event");
    const third = await marked(one, plain.hub, onMessage(person, root));
    one.clock.advance(5_000);
    expect(await write(plain.hub, third, { action: "edit", ts: statusTs, text: "third" })).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(2), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
  });

  test("a status posted with Mute keeps it on an edit by its statusKey from a hub without threadMute", async () => {
    const { one, hub, key, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    const plain = await connectPairedHub(one, { ...person, writes: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    await plain.hub.nextOf("event");
    const later = await marked(one, plain.hub, onMessage(person, root));
    one.clock.advance(5_000);
    expect(await write(plain.hub, later, status("second"))).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
  });
});

describe("writes whose store or Slack answer waits past the write's budget", () => {
  type Held = { arrived: Promise<void>; arrive: () => void; release: () => void; released: Promise<void> };
  const holdOf = (): Held => {
    let arrive = () => undefined as void;
    let release = () => undefined as void;
    const arrived = new Promise<void>((wake) => (arrive = wake));
    const released = new Promise<void>((wake) => (release = wake));
    return { arrived, arrive, release, released };
  };

  const harness = async () => {
    const url = databaseFile();
    let time = start;
    const timers: { ms: number; run: () => void }[] = [];
    const after: After = (ms, run) => {
      const timer = { ms, run };
      timers.push(timer);
      return () => {
        const at = timers.indexOf(timer);
        if (at !== -1) timers.splice(at, 1);
      };
    };
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const holds = new Map<string, Held>();
    const gated = <T>(name: string, run: () => Promise<T>) => {
      const held = holds.get(name);
      if (!held) return run();
      holds.delete(name);
      held.arrive();
      return held.released.then(run);
    };
    const wrapped: Store = {
      ...store,
      claimStatusEdit: (...args: Parameters<Store["claimStatusEdit"]>) => gated("claimStatusEdit", () => store.claimStatusEdit(...args)),
      botPostOf: (...args: Parameters<Store["botPostOf"]>) => gated("botPostOf", () => store.botPostOf(...args)),
      recordBotPost: (...args: Parameters<Store["recordBotPost"]>) => gated("recordBotPost", () => store.recordBotPost(...args)),
    };
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const answers: SlackAnswer[] = [];
    const slack: SlackCall = (method, args) => {
      calls.push({ method, args });
      return gated(method, async () => answers.shift() ?? { ok: true, body: { ok: true, ts: statusTs } });
    };
    const socket = { send: () => undefined, close: () => undefined };
    const writes = createWrites({ store: wrapped, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => time, after, allowVisibleReplies: true, linkHosts: defaultLinkHosts, statusLimits, muteKey: muteKeyOf("k".repeat(32)) });
    const writer = { ...person, generation: 1 };
    const id = "Ev0000000001";
    expect(await store.claim(person, 1, id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    const send = (action: Record<string, unknown>) =>
      new Promise<Written>((answered) => writes.write(socket, writer, { type: "write", requestId: "r", id, write: action as never }, answered, { threadMute: true, replyEdit: true, broadcast: true }));
    const hold = (name: string) => {
      const held = holdOf();
      holds.set(name, held);
      return held;
    };
    const runOutOfTime = () => {
      for (const timer of timers.filter((one) => one.ms === writeBudgetMs)) timer.run();
    };
    return { store, database, calls, answers, send, hold, runOutOfTime, advance: (ms: number) => (time += ms) };
  };
  const pings = (from: number) => Array.from({ length: 5 }, (_, at) => `<@U00000001${String(from + at).padStart(2, "0")}>`).join(" ");
  const tooMany = { ok: false, code: "rate_limited", message: "the router allows at most 10 people mentioned per Slack mark" } as const;

  test("a status edit whose mentions posts filled while it waited for its claim is refused and gives back its edit, update time and expiry", async () => {
    const { send, hold, advance, database, calls, answers } = await harness();
    expect(await send(status("first"))).toEqual({ ok: true, ts: statusTs });
    advance(5_000);
    const before = await database`SELECT edits, updated_at, expires_at FROM mark_status`;
    const claim = hold("claimStatusEdit");
    const editing = send(status(`${pings(20)} second`));
    await claim.arrived;
    answers.push({ ok: true, body: { ok: true, ts: replyTs(2) } }, { ok: true, body: { ok: true, ts: replyTs(3) } });
    expect(await send({ action: "post", text: pings(30) })).toEqual({ ok: true, ts: replyTs(2) });
    expect(await send({ action: "post", text: pings(35) })).toEqual({ ok: true, ts: replyTs(3) });
    claim.release();
    expect(await editing).toEqual(tooMany);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
    expect(await database`SELECT edits, updated_at, expires_at FROM mark_status`).toEqual(before);
  });

  test("an edit claim that commits after its write ran out of time gives back its edit, update time and expiry, so the status's edits never run ahead of its Mute button", async () => {
    const { send, hold, runOutOfTime, advance, database, calls } = await harness();
    expect(await send(status("first"))).toEqual({ ok: true, ts: statusTs });
    advance(5_000);
    const before = await database`SELECT edits, updated_at, expires_at FROM mark_status`;
    const claim = hold("claimStatusEdit");
    const answer = send(status("second"));
    await claim.arrived;
    runOutOfTime();
    expect(await answer).toEqual({ ok: false, code: "unavailable" });
    claim.release();
    expect(await eventually(async () => Number((await database`SELECT edits FROM mark_status`)[0]?.edits) === 0)).toBe(true);
    expect(await eventually(async () => (await database`SELECT edits FROM mark_status`)[0]?.edits !== 0)).toBe(false);
    expect(await database`SELECT edits, updated_at, expires_at FROM mark_status`).toEqual(before);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
    advance(5_000);
    expect(await send(status("third"))).toEqual({ ok: true, ts: statusTs });
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 1 }]);
  });

  test("a broadcast post that runs out of time while Slack holds it is unknown, and one Slack confirmed whose row is still being stored is ok with its ts", async () => {
    const { store, send, hold, runOutOfTime, answers, database } = await harness();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    const posting = hold("chat.postMessage");
    const unknown = send({ action: "post", text: "to everyone", broadcast: true });
    await posting.arrived;
    runOutOfTime();
    expect(await unknown).toEqual(unknownDelivery);
    posting.release();
    expect(await eventually(async () => (await database`SELECT message_ts FROM bot_posts`).length === 1)).toBe(true);
    answers.push({ ok: true, body: { ok: true, ts: replyTs(2) } });
    const recording = hold("recordBotPost");
    const confirmed = send({ action: "post", text: "to everyone again", broadcast: true });
    await recording.arrived;
    runOutOfTime();
    expect(await confirmed).toEqual({ ok: true, ts: replyTs(2) });
    recording.release();
  });

  test("a Stop or a mute that lands while an edit looks its reply up keeps the edit out of Slack", async () => {
    const { store, send, hold, calls, answers } = await harness();
    expect(await store.toggleChannelPosts(place, 0, 0, true)).toMatchObject({ outcome: "allowed" });
    answers.push({ ok: true, body: { ok: true, ts: replyTs(1) } });
    expect(await send({ action: "post", text: "to everyone", broadcast: true })).toEqual({ ok: true, ts: replyTs(1) });
    const stopped = hold("botPostOf");
    const editing = send({ action: "edit", ts: replyTs(1), text: "edited" });
    await stopped.arrived;
    expect(await store.toggleChannelPosts(place, start, 0, false)).toMatchObject({ outcome: "stopped" });
    stopped.release();
    expect(await editing).toEqual(broadcastEditDenied);
    answers.push({ ok: true, body: { ok: true, ts: replyTs(2) } });
    expect(await send({ action: "post", text: "in the thread" })).toEqual({ ok: true, ts: replyTs(2) });
    const muted = hold("botPostOf");
    const editingMuted = send({ action: "edit", ts: replyTs(2), text: "edited" });
    await muted.arrived;
    expect(await store.muteThread(place, 0)).toBe("muted");
    muted.release();
    expect(await editingMuted).toEqual(mutedByOwner);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
  });

  test("an edit by ts of a status whose 32 days pass while its claim waits is refused and gives the claim back", async () => {
    const { send, hold, advance, database, calls } = await harness();
    expect(await send(status("first"))).toEqual({ ok: true, ts: statusTs });
    await database`UPDATE bot_posts SET created_at = ${start + 5_000 - statusLifetimeMs + 1_000}`;
    advance(5_000);
    const claim = hold("claimStatusEdit");
    const editing = send({ action: "edit", ts: statusTs, text: "late" });
    await claim.arrived;
    advance(1_000);
    claim.release();
    expect(await editing).toEqual(notHedgePost);
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 0 }]);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
  });
});

describe("channel posts and edits after the round 3 review", () => {
  test("a channel ID change stops an expired higher-epoch Allow even when the other ID holds a fresh Stop, and keeps a fresh Allow's own timestamp", async () => {
    const url = databaseFile();
    let time = start;
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    const expired = time - statusLifetimeMs;
    const tenDaysAgo = time - 10 * 24 * 60 * 60 * 1000;
    const fresh = time - 1_000;
    const rows = [
      ["G0000000001", "1700000000.000201", 1, 20, expired],
      [channel, "1700000000.000201", 0, 10, fresh],
      [channel, "1700000000.000202", 1, 20, expired],
      ["G0000000001", "1700000000.000202", 0, 10, fresh],
      ["G0000000001", "1700000000.000203", 1, 20, tenDaysAgo],
      [channel, "1700000000.000203", 0, 10, fresh],
      [channel, "1700000000.000204", 1, 20, tenDaysAgo],
      ["G0000000001", "1700000000.000204", 0, 10, fresh],
    ] as const;
    for (const [where, rootTs, allowed, epoch, updatedAt] of rows) {
      await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${team}, ${person.user}, ${where}, ${rootTs}, ${allowed}, ${epoch}, 0, ${updatedAt})`;
    }
    time += 1_000;
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await database`SELECT channel, thread_ts, allowed, epoch, updated_at FROM channel_post_grants ORDER BY thread_ts`).toEqual([
      { channel, thread_ts: "1700000000.000201", allowed: 0, epoch: time, updated_at: time },
      { channel, thread_ts: "1700000000.000202", allowed: 0, epoch: time, updated_at: time },
      { channel, thread_ts: "1700000000.000203", allowed: 1, epoch: 20, updated_at: tenDaysAgo },
      { channel, thread_ts: "1700000000.000204", allowed: 1, epoch: 20, updated_at: tenDaysAgo },
    ]);
  });

  test("a live status whose bot_posts row is absent keeps its Mute button on a statusKey edit from a hub without threadMute", async () => {
    const { one, hub, key, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true, ts: statusTs });
    await database`DELETE FROM bot_posts`;
    const plain = await connectPairedHub(one, { ...person, writes: true, replyEdit: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    await plain.hub.nextOf("event");
    const later = await marked(one, plain.hub, onMessage(person, root));
    one.clock.advance(5_000);
    expect(await write(plain.hub, later, status("second"))).toEqual({ ok: true, ts: statusTs });
    expect(blocksOf(argsOf(one, "chat.update"))[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(await database`SELECT * FROM bot_posts`).toEqual([]);
  });

  test("a failure to record Mute on a status posted without it releases the claimed edit and skips Slack", async () => {
    const url = databaseFile();
    let time = start;
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const failing: Store = { ...store, markBotPostHasMute: async () => Promise.reject(new Error("db down")) };
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      return { ok: true, body: { ok: true, ts: statusTs } };
    };
    const socket = { send: () => undefined, close: () => undefined };
    const writes = createWrites({ store: failing, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, linkHosts: defaultLinkHosts, statusLimits, muteKey: muteKeyOf("k".repeat(32)) });
    const writer = { ...person, generation: 1 };
    const id = "Ev0000000001";
    expect(await store.claim(person, 1, id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    const send = (action: Record<string, unknown>, threadMute: boolean) =>
      new Promise<Written>((answered) => writes.write(socket, writer, { type: "write", requestId: "r", id, write: action as never }, answered, { threadMute, replyEdit: true, broadcast: true }));
    expect(await send(status("first"), false)).toEqual({ ok: true, ts: statusTs });
    time += 5_000;
    expect(await send(status("second"), true)).toEqual({ ok: false, code: "unavailable" });
    expect(await database`SELECT edits FROM mark_status`).toEqual([{ edits: 0 }]);
    expect(await database`SELECT has_mute FROM bot_posts`).toEqual([{ has_mute: 0 }]);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
  });

  test("Send reply to channel clears a migrated cooldown after a definite Slack failure and marks a late lookup's row under the new channel ID", async () => {
    const url = databaseFile();
    const time = start;
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const oldChannel = "G0000000001";
    await store.recordBotPost({ team, channel: oldChannel, messageTs: replyTs(1), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    await store.recordBotPost({ team, channel: oldChannel, messageTs: replyTs(2), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    let releaseUpdate = () => undefined as void;
    let updateArrived = () => undefined as void;
    const updating = new Promise<void>((wake) => (updateArrived = wake));
    const updateGate = new Promise<void>((wake) => (releaseUpdate = wake));
    const answers: SlackAnswer[] = [{ ok: false, error: "channel_not_found" }, { ok: true, body: { ok: true } }, { ok: true, body: { ok: true } }];
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const updatesOf = () => calls.filter((call) => call.method === "chat.update");
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      if (method === "chat.update" && updatesOf().length === 1) {
        updateArrived();
        await updateGate;
      }
      return method === "chat.update" ? (answers.shift() ?? { ok: true, body: { ok: true } }) : { ok: true, body: { ok: true } };
    };
    let releaseLookup: (() => void) | undefined;
    let lookupArrived = () => undefined as void;
    const looking = new Promise<void>((wake) => (lookupArrived = wake));
    const wrapped: Store = {
      ...store,
      botPostOf: async (askedTeam, askedChannel, messageTs) => {
        const found = await store.botPostOf(askedTeam, askedChannel, messageTs);
        if (messageTs === replyTs(2) && releaseLookup === undefined) {
          lookupArrived();
          await new Promise<void>((wake) => (releaseLookup = wake));
        }
        return found;
      },
    };
    const posts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: wrapped, slack, counts, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    const first = broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "t1", channel: { id: oldChannel, name: "old" } });
    expect((await posts.shortcut(first)).status).toBe(200);
    await updating;
    await store.moveMutedChannel(team, oldChannel, channel, 100);
    posts.moved(team, oldChannel, channel);
    releaseUpdate();
    expect(await eventually(async () => calls.some((call) => call.method === "chat.postEphemeral"))).toBe(true);
    const retry = broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "t2", channel: { id: channel, name: "renamed" } });
    expect((await posts.shortcut(retry)).status).toBe(200);
    expect(await eventually(async () => updatesOf().length === 2)).toBe(true);
    expect(updatesOf()[1]?.args).toEqual({ channel, ts: replyTs(1), reply_broadcast: true });
    const thirdChannel = "C0000000002";
    const secondOld = broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "t3", channel: { id: channel, name: "renamed" } });
    expect((await posts.shortcut(secondOld)).status).toBe(200);
    await looking;
    await store.moveMutedChannel(team, channel, thirdChannel, 200);
    posts.moved(team, channel, thirdChannel);
    releaseLookup?.();
    expect(await eventually(async () => updatesOf().length === 3)).toBe(true);
    expect(updatesOf()[2]?.args.channel).toBe(thirdChannel);
    expect(await eventually(async () => (await store.botPostOf(team, oldChannel, replyTs(2)))?.broadcast === true)).toBe(true);
    expect(await store.botPostOf(team, thirdChannel, replyTs(1))).toMatchObject({ channel: thirdChannel, broadcast: true });
    const secondDup = broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "t4", channel: { id: thirdChannel, name: "newest" } });
    expect((await posts.shortcut(secondDup)).status).toBe(200);
    expect(await eventually(async () => updatesOf().length > 3)).toBe(false);
  });

  test("while the broadcast mark fails, a failed shortcut merged after a channel move keeps an earlier succeeded slot, and expired destination slots do not erase moved ones", async () => {
    const url = databaseFile();
    let time = start;
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    const oldChannel = "G0000000001";
    const firstOld = "G0000000002";
    const secondOld = "G0000000003";
    await store.recordBotPost({ team, channel: oldChannel, messageTs: replyTs(1), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    await store.recordBotPost({ team, channel: firstOld, messageTs: replyTs(2), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    await store.recordBotPost({ team, channel: secondOld, messageTs: replyTs(2), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    const unmarked: Store = { ...store, markReplyBroadcast: async () => "marked", clearReplyBroadcast: async () => undefined };
    let releaseFail = () => undefined as void;
    let failArrived = () => undefined as void;
    const failing = new Promise<void>((wake) => (failArrived = wake));
    const failGate = new Promise<void>((wake) => (releaseFail = wake));
    const updateCalls: Record<string, unknown>[] = [];
    const answers: SlackAnswer[] = [{ ok: true, body: { ok: true } }, { ok: false, error: "channel_not_found" }, { ok: true, body: { ok: true } }, { ok: true, body: { ok: true } }];
    const slack: SlackCall = async (method, args) => {
      if (method !== "chat.update") return { ok: true, body: { ok: true } };
      updateCalls.push(args);
      if (updateCalls.length === 2) {
        failArrived();
        await failGate;
      }
      return answers.shift() ?? { ok: true, body: { ok: true } };
    };
    const posts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: unmarked, slack, counts, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "c1", channel: { id: oldChannel, name: "old" } }))).status).toBe(200);
    expect(await eventually(async () => updateCalls.length === 1)).toBe(true);
    await store.moveMutedChannel(team, oldChannel, channel, 100);
    time += 1_000;
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "c2", channel: { id: channel, name: "new" } }))).status).toBe(200);
    await failing;
    posts.moved(team, oldChannel, channel);
    releaseFail();
    expect(await eventually(async () => updateCalls.length === 2)).toBe(true);
    await new Promise((wake) => setImmediate(wake));
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "c3", channel: { id: channel, name: "new" } }))).status).toBe(200);
    expect(await eventually(async () => updateCalls.length > 2)).toBe(false);
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "e1", channel: { id: firstOld, name: "first" } }))).status).toBe(200);
    expect(await eventually(async () => updateCalls.length === 3)).toBe(true);
    time += 50_000;
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "e2", channel: { id: secondOld, name: "second" } }))).status).toBe(200);
    expect(await eventually(async () => updateCalls.length === 4)).toBe(true);
    time += 1_000;
    posts.moved(team, firstOld, channel);
    time += 10_000;
    await store.moveMutedChannel(team, secondOld, channel, 200);
    posts.moved(team, secondOld, channel);
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "e3", channel: { id: channel, name: "new" } }))).status).toBe(200);
    expect(await eventually(async () => updateCalls.length > 4)).toBe(false);
  });

  test("a rate limit on chat.postEphemeral does not hold back chat.update broadcasts", async () => {
    const url = databaseFile();
    const time = start;
    const counts = createCounts(() => time, () => undefined);
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    await store.recordBotPost({ team, channel, messageTs: replyTs(1), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    const calls: string[] = [];
    const slack: SlackCall = async (method) => {
      calls.push(method);
      if (method === "chat.postEphemeral") return { ok: false, error: "ratelimited", retryAfter: "60" };
      return { ok: true, body: { ok: true } };
    };
    const muteKey = muteKeyOf("k".repeat(32));
    const posts = createChannelPosts({ team, muteKey, store, slack, counts, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await posts.click(channelPostsClick(person.user, postsButton(channelPostsKeyOf(muteKey))))).status).toBe(200);
    expect(await eventually(async () => calls.includes("chat.postEphemeral"))).toBe(true);
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "r1" }))).status).toBe(200);
    expect(await eventually(async () => calls.includes("chat.update"))).toBe(true);
  });

  test("Send reply to channel waits behind a write in the thread's queue, clears a late broadcast fence when its time runs out before Slack is called, and keeps the row fenced when Slack times out", async () => {
    const url = databaseFile();
    const time = start;
    const lines: string[] = [];
    const counts = createCounts(() => time, (line) => lines.push(line));
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    for (const n of [1, 2]) await store.recordBotPost({ team, channel, messageTs: replyTs(n), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    const budgets: (() => void)[] = [];
    const after: After = (ms, run) => {
      if (ms === writeBudgetMs) budgets.push(run);
      return () => undefined;
    };
    let releaseMark = () => undefined as void;
    let markArrived = () => undefined as void;
    const marking = new Promise<void>((wake) => (markArrived = wake));
    const markGate = new Promise<void>((wake) => (releaseMark = wake));
    let markCount = 0;
    const held: Store = {
      ...store,
      markReplyBroadcast: async (...args) => {
        markCount += 1;
        if (markCount === 1) {
          markArrived();
          await markGate;
        }
        return store.markReplyBroadcast(...args);
      },
    };
    let releaseUpdate = () => undefined as void;
    let updateArrived = () => undefined as void;
    const updating = new Promise<void>((wake) => (updateArrived = wake));
    const updateGate = new Promise<void>((wake) => (releaseUpdate = wake));
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      if (method === "chat.update" && args.ts === replyTs(2)) {
        updateArrived();
        await updateGate;
      }
      return { ok: true, body: { ok: true } };
    };
    const writes = createWrites({ store, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, linkHosts: defaultLinkHosts, statusLimits, muteKey: muteKeyOf("k".repeat(32)) });
    let releaseEdit = () => undefined as void;
    const editing = writes.queueStatus(place, new AbortController().signal, () => new Promise<void>((wake) => (releaseEdit = wake)));
    const posts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: held, slack, counts, now: () => time, monotonic: () => time, after, allowVisibleReplies: true, queueStatus: writes.queueStatus });
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "q1" }))).status).toBe(200);
    expect(await eventually(async () => markCount > 0)).toBe(false);
    releaseEdit();
    await editing;
    await marking;
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
    budgets.shift()?.();
    expect(await eventually(async () => calls.some((call) => call.method === "chat.postEphemeral" && call.args.text === channelPostsText.failed))).toBe(true);
    releaseMark();
    await new Promise((wake) => setImmediate(wake));
    expect(await eventually(async () => (await store.botPostOf(team, channel, replyTs(1)))?.broadcast === false)).toBe(true);
    expect(calls.filter((call) => call.method === "chat.update")).toEqual([]);
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "q2" }))).status).toBe(200);
    await updating;
    expect((await store.botPostOf(team, channel, replyTs(2)))?.broadcast).toBe(true);
    budgets.pop()?.();
    expect(await eventually(async () => calls.some((call) => call.method === "chat.postEphemeral" && call.args.text === channelPostsText.unconfirmed))).toBe(true);
    releaseUpdate();
    counts.writeAllHours();
    const written = lines.map((line) => JSON.parse(line) as { writes: Record<string, number> }).reduce<Record<string, number>>((all, hour) => ({ ...all, ...hour.writes }), {});
    expect(written).toMatchObject({ "broadcastReply failed": 1, "broadcastReply unknown": 1 });
    expect((await store.botPostOf(team, channel, replyTs(2)))?.broadcast).toBe(true);
  });

  test("a queued shortcut rechecks the chat.update rate limit hold, picks up a channel move, skips Slack when the pre-send fence rejects, and reports already or missing from the fence", async () => {
    const url = databaseFile();
    const time = start;
    const lines: string[] = [];
    const counts = createCounts(() => time, (line) => lines.push(line));
    const store = await openStore(url, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    await store.resume(person, 1);
    await store.chooseVisibleReplies(person, true, 1);
    for (const n of [1, 2, 3]) await store.recordBotPost({ team, channel, messageTs: replyTs(n), user: person.user, rootTs: root, kind: "post", statusKey: null, broadcast: false, hasMute: false });
    let releaseFirst = () => undefined as void;
    let firstArrived = () => undefined as void;
    const first = new Promise<void>((wake) => (firstArrived = wake));
    const firstGate = new Promise<void>((wake) => (releaseFirst = wake));
    const updatesSeen: Record<string, unknown>[] = [];
    const notes: unknown[] = [];
    const slack: SlackCall = async (method, args) => {
      if (method === "chat.postEphemeral") {
        notes.push(args.text);
        return { ok: true, body: { ok: true } };
      }
      updatesSeen.push(args);
      if (args.ts === replyTs(1)) {
        firstArrived();
        await firstGate;
        return { ok: false, error: "ratelimited", retryAfter: "60" };
      }
      return { ok: true, body: { ok: true } };
    };
    const writes = createWrites({ store, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, linkHosts: defaultLinkHosts, statusLimits, muteKey: muteKeyOf("k".repeat(32)) });
    const posts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store, slack, counts, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, queueStatus: writes.queueStatus });
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(1) }, { trigger_id: "rl1" }))).status).toBe(200);
    await first;
    expect((await posts.shortcut(broadcastShortcut(person.user, { ts: replyTs(2) }, { trigger_id: "rl2" }))).status).toBe(200);
    await new Promise((wake) => setImmediate(wake));
    releaseFirst();
    expect(await eventually(async () => notes.length === 2)).toBe(true);
    expect(updatesSeen).toEqual([{ channel, ts: replyTs(1), reply_broadcast: true }]);
    expect((await store.botPostOf(team, channel, replyTs(1)))?.broadcast).toBe(false);
    expect((await store.botPostOf(team, channel, replyTs(2)))?.broadcast).toBe(false);
    const brokenPosts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: { ...store, markReplyBroadcast: () => Promise.reject(new Error("down")) }, slack, counts, now: () => time, monotonic: () => time + 120_000, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await brokenPosts.shortcut(broadcastShortcut(person.user, { ts: replyTs(3) }, { trigger_id: "b1" }))).status).toBe(200);
    expect(await eventually(async () => notes.length === 3)).toBe(true);
    expect(updatesSeen.length).toBe(1);
    const racedPosts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: { ...store, markReplyBroadcast: async () => "already" }, slack, counts, now: () => time, monotonic: () => time + 120_000, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await racedPosts.shortcut(broadcastShortcut(person.user, { ts: replyTs(3) }, { trigger_id: "b2" }))).status).toBe(200);
    expect(await eventually(async () => notes.includes(channelPostsText.alreadyBroadcast))).toBe(true);
    const missingPosts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store: { ...store, markReplyBroadcast: async () => "missing" }, slack, counts, now: () => time, monotonic: () => time + 120_000, after: () => () => undefined, allowVisibleReplies: true, queueStatus: unqueued });
    expect((await missingPosts.shortcut(broadcastShortcut(person.user, { ts: replyTs(3) }, { trigger_id: "b3" }))).status).toBe(200);
    expect(await eventually(async () => notes.includes(channelPostsText.gone))).toBe(true);
    expect(updatesSeen.length).toBe(1);
    const movedPosts = createChannelPosts({ team, muteKey: muteKeyOf("k".repeat(32)), store, slack, counts, now: () => time, monotonic: () => time + 120_000, after: () => () => undefined, allowVisibleReplies: true, queueStatus: writes.queueStatus });
    let releaseHold = () => undefined as void;
    const hold = writes.queueStatus(place, new AbortController().signal, () => new Promise<void>((wake) => (releaseHold = wake)));
    expect((await movedPosts.shortcut(broadcastShortcut(person.user, { ts: replyTs(3) }, { trigger_id: "m1" }))).status).toBe(200);
    await new Promise((wake) => setImmediate(wake));
    await store.moveMutedChannel(team, channel, "C0000000099", 500);
    movedPosts.moved(team, channel, "C0000000099");
    releaseHold();
    await hold;
    expect(await eventually(async () => updatesSeen.length === 2)).toBe(true);
    expect(updatesSeen[1]).toEqual({ channel: "C0000000099", ts: replyTs(3), reply_broadcast: true });
    counts.writeAllHours();
    const written = lines.map((line) => JSON.parse(line) as { writes: Record<string, number> }).reduce<Record<string, number>>((all, hour) => ({ ...all, ...hour.writes }), {});
    expect(written).toMatchObject({ "broadcastReply failed": 2, "broadcastReply limited": 1, "broadcastReply already": 1, "broadcastReply gone": 1, "broadcastReply ok": 1 });
  });
});

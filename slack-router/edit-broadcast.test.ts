import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { channelPostsElement, channelPostsKeyOf, readChannelPosts, signChannelPosts, type ChannelPostsButton } from "./channel-posts-button.ts";
import { channelPostsText, replyOf } from "./channel-posts.ts";
import { createCounts } from "./counts.ts";
import { channelIdChanged, messageShortcut, muteClick, reactionAdded } from "./fake-slack.ts";
import { issuedAtOf, muteKeyOf, signMute } from "./mute-button.ts";
import { openStore, statusLifetimeMs, type BotPost, type Store, type ThreadPlace } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import { parseHubFrame } from "./wire.ts";
import { channelPostsDenied, messageGone, mutedByOwner, notHedgePost, unknownDelivery } from "./writes.ts";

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
const limitMessage = (message: string) => ({ ok: false as const, code: "rate_limited" as const, message });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}, { replyEdit = true, broadcast = true, consent = true } = {}) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub, first } = await connectPairedHub(one, { ...person, writes: true, threadMute: true, replyEdit, broadcast });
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
const postsButton = (key: Buffer, button: Partial<ChannelPostsButton> = {}) => signChannelPosts(key, { place, epoch: 0, allow: true, issuedAt: issued, ...button });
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
    expect(columns).toEqual(["team", "channel", "message_ts", "user_id", "root_ts", "kind", "status_key", "created_at"]);
    const rows = await database`SELECT * FROM bot_posts ORDER BY message_ts`;
    expect(rows).toEqual([
      { team, channel, message_ts: statusTs, user_id: person.user, root_ts: root, kind: "status", status_key: statusKey(), created_at: start },
      { team, channel, message_ts: replyTs(1), user_id: person.user, root_ts: root, kind: "post", status_key: null, created_at: start },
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
    expect(blocksOf(args)[2]).toEqual({ type: "actions", elements: [muteBlockOf(key, 0, 1, place, issued + 5)] });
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
    expect(blocksOf(argsOf(one, "chat.update"))[2]).toEqual({ type: "actions", elements: [muteBlockOf(key, 0, 1, place, issued + 5)] });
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
    const allow = channelPostsElement(postsKey, { place, epoch: 0, allow: true, issuedAt: issued });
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
    const stop = channelPostsElement(postsKey, { place, epoch: start, allow: false, issuedAt: issued });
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
    const muteRow = { type: "actions", block_id: "x1", elements: [{ type: "button", action_id: "hedge_mute_thread", value: "v" }] };
    const message = { ts: replyTs(1), text: posted.text, blocks: [...blocksOf(posted).map((block, index) => ({ ...block, block_id: `b${index}` })), muteRow] };
    return { ...ready, id, posted, message };
  };
  const posts = (one: TestRouter) => one.slackApi.callsOf("chat.postMessage").length;

  test("by the owner posts a copy of the reply to the channel with its text and footer, drops its buttons, leaves the reply alone, and records the copy", async () => {
    const { one, posted, message, database } = await replied();
    answerPost(one, replyTs(2));
    expect(await held(one, "chat.postMessage", () => one.slack.interact(broadcastShortcut(person.user, message)))).toBe(200);
    const { blocks, text, ...args } = argsOf(one, "chat.postMessage");
    expect(args).toEqual({ channel, thread_ts: root, reply_broadcast: "true", ...quiet });
    expect([text, blocks]).toEqual([posted.text, posted.blocks]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await eventually(async () => (await database`SELECT * FROM bot_posts WHERE message_ts = ${replyTs(2)}`).length === 1)).toBe(true);
    expect(await database`SELECT user_id, root_ts, kind FROM bot_posts WHERE message_ts = ${replyTs(2)}`).toEqual([{ user_id: person.user, root_ts: root, kind: "post" }]);
  });

  test("by a teammate, on a message Hedge did not post, or on a reply past its 32 days tells only the clicker and posts nothing", async () => {
    const { one, message, database } = await replied();
    const before = posts(one);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(teammate.user, message, { trigger_id: "t1" })))).toBe(200);
    expect([argsOf(one, "chat.postEphemeral").user, argsOf(one, "chat.postEphemeral").text, argsOf(one, "chat.postEphemeral").thread_ts]).toEqual([teammate.user, channelPostsText.notOwnReply, root]);
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ...message, ts: replyTs(9) }, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    await database`UPDATE bot_posts SET created_at = ${start - statusLifetimeMs}`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t3" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notOwnReply);
    expect(posts(one)).toBe(before);
  });

  test("needs the owner's visible replies and the workspace switch, and a reply in a shape Hedge does not post", async () => {
    const { one, message, database } = await replied();
    const before = posts(one);
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.optedOut);
    await database`UPDATE user_settings SET visible_replies = 1`;
    const image = { type: "image", image_url: "https://example.invalid/a.png", alt_text: "a" };
    expect(await held(one, "chat.postEphemeral", () => one.slack.interact(broadcastShortcut(person.user, { ...message, ts: replyTs(1), blocks: [...message.blocks, image] }, { trigger_id: "t2", message_ts: replyTs(1) })))).toBe(200);
    expect(argsOf(one, "chat.postEphemeral").text).toBe(channelPostsText.notReply);
    expect(posts(one)).toBe(before);
    const off = await setup({ allowVisibleReplies: false });
    expect(await held(off.one, "chat.postEphemeral", () => off.one.slack.interact(broadcastShortcut(person.user, message)))).toBe(200);
    expect(argsOf(off.one, "chat.postEphemeral").text).toBe(channelPostsText.notAllowed);
  });

  test("a click Slack sends again, or a second click on the same reply within a minute, posts once", async () => {
    const { one, message } = await replied();
    const before = posts(one);
    answerPost(one, replyTs(2));
    expect(await held(one, "chat.postMessage", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" })))).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1" }))).status).toBe(200);
    expect((await one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" }))).status).toBe(200);
    expect(posts(one)).toBe(before + 1);
    expect(logged(one)).toMatchObject({ "broadcastReply duplicate": 2 });
  });

  test("past 20 clicks a minute a person's clicks reach neither the database nor Slack", async () => {
    const { one, message } = await replied();
    const calls = one.slackApi.botCalls.length;
    for (let n = 0; n < 21; n += 1) expect((await one.slack.interact(broadcastShortcut(teammate.user, { ...message, ts: replyTs(100 + n) }, { trigger_id: `t${n}` }))).status).toBe(200);
    await eventually(async () => one.slackApi.botCalls.length >= calls + 10);
    expect(logged(one)).toMatchObject({ "broadcastReply limited": 1 });
  });

  test("after a channel ID change posts to the new ID, from either ID", async () => {
    const { one, message } = await replied({}, "G0000000001");
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", channel, "1700000000.000700"))).status).toBe(200);
    answerPost(one, replyTs(2));
    expect(await held(one, "chat.postMessage", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t1", channel: { id: "G0000000001", name: "old" } })))).toBe(200);
    expect(argsOf(one, "chat.postMessage").channel).toBe(channel);
    one.clock.advance(60_000);
    answerPost(one, replyTs(3));
    expect(await held(one, "chat.postMessage", () => one.slack.interact(broadcastShortcut(person.user, message, { trigger_id: "t2" })))).toBe(200);
    expect(argsOf(one, "chat.postMessage").channel).toBe(channel);
  });

  test("the copy keeps only one section and one footer, each within its bound, and refuses any other shape", () => {
    const section = { type: "section", text: { type: "mrkdwn", text: "the answer" } };
    const context = { type: "context", elements: [{ type: "mrkdwn", text: "footer" }] };
    const actions = { type: "actions", elements: [] };
    expect(replyOf([section, context, actions])).toEqual({ text: "the answer\nfooter", blocks: [{ type: "section", expand: true, text: { type: "mrkdwn", text: "the answer", verbatim: true } }, { type: "context", elements: [{ type: "mrkdwn", text: "footer", verbatim: true }] }] });
    for (const blocks of [undefined, [], [section], [context], [section, section, context], [section, context, context], [section, { ...context, elements: [] }], [{ ...section, text: { type: "plain_text", text: "x" } }, context], [{ ...section, text: { type: "mrkdwn", text: "x".repeat(3_001) } }, context], [section, context, { type: "image" }]]) expect(replyOf(blocks)).toBeUndefined();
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
  const post = (overrides: Partial<BotPost> = {}): BotPost => ({ team, channel, messageTs: replyTs(1), user: person.user, rootTs: root, kind: "post", statusKey: null, ...overrides });

  test("a recorded post reads back by its channel or an old ID of it, goes at 32 days, and is deleted on request", async () => {
    const { store, advance } = await open();
    await store.recordBotPost(post({ channel: "G0000000001" }));
    expect(await store.botPostOf(team, "G0000000001", replyTs(1))).toEqual(post({ channel: "G0000000001" }));
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await store.botPostOf(team, "G0000000001", replyTs(1))).toEqual(post());
    expect(await store.botPostOf(team, channel, replyTs(1))).toEqual(post());
    expect(await store.botPostOf("T0000000002", channel, replyTs(1))).toBeUndefined();
    await store.recordBotPost(post({ messageTs: replyTs(2) }));
    await store.deleteBotPost(team, "G0000000001", replyTs(2));
    expect(await store.botPostOf(team, channel, replyTs(2))).toBeUndefined();
    advance(statusLifetimeMs);
    expect(await store.botPostOf(team, channel, replyTs(1))).toBeUndefined();
    await store.recordBotPost(post({ messageTs: replyTs(3) }));
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toEqual(post({ messageTs: replyTs(3) }));
    advance(statusLifetimeMs - 1);
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toEqual(post({ messageTs: replyTs(3) }));
    advance(1);
    await store.sweep();
    expect(await store.botPostOf(team, channel, replyTs(3))).toBeUndefined();
  });

  test("a toggle needs a pairing, allows only at the current epoch with visible replies on and no mute, stops at any epoch, and moves the epoch to at least its own time", async () => {
    const { store, advance, at } = await open();
    expect(await store.toggleChannelPosts(place, 0, true)).toEqual({ outcome: "unpaired", allowed: false, epoch: 0 });
    await paired(store);
    expect(await store.toggleChannelPosts(place, 5, true)).toEqual({ outcome: "stale", allowed: false, epoch: 0 });
    expect(await store.toggleChannelPosts(place, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: 0 });
    expect(await store.toggleChannelPosts(place, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: start });
    expect(await store.toggleChannelPosts(place, start, true)).toEqual({ outcome: "already", allowed: true, epoch: start });
    expect(await store.toggleChannelPosts(place, 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 1 });
    await store.chooseVisibleReplies(person, false, 2);
    expect(await store.toggleChannelPosts(place, start + 1, true)).toEqual({ outcome: "optedOut", allowed: false, epoch: start + 1 });
    await store.chooseVisibleReplies(person, true, 3);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.toggleChannelPosts(place, start + 1, true)).toEqual({ outcome: "muted", allowed: false, epoch: start + 1 });
    advance(5_000);
    expect(await store.toggleChannelPosts({ ...place, rootTs: "1700000000.000900" }, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: at() });
  });

  test("a mute stops channel posts in the same transaction and moves their epoch, so the Allow button from before the mute is stale", async () => {
    const { store, advance } = await open();
    await paired(store);
    expect(await store.toggleChannelPosts(place, 0, true)).toMatchObject({ outcome: "allowed" });
    advance(1_000);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.toggleChannelPosts(place, 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1_000 });
    const writer = { ...person, generation: 1, id: "Ev0000000001" };
    expect(await store.claim(person, 1, writer.id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    expect(await store.unmuteThread(writer, place, statusKey(9))).toBe("unmuted");
    expect(await store.toggleChannelPosts(place, start, true)).toMatchObject({ outcome: "stale" });
    expect(await store.writeMark(person, 1, writer.id, root)).toMatchObject({ broadcastAllowed: false, broadcastEpoch: start + 1_000 });
  });

  test("after the sweep deleted a toggle 32 days old, the next toggle's epoch is past every epoch a 31 day old button carries", async () => {
    const { store, advance, at } = await open();
    await paired(store);
    expect(await store.toggleChannelPosts(place, 0, true)).toMatchObject({ epoch: start });
    advance(statusLifetimeMs);
    await store.sweep();
    expect(await store.toggleChannelPosts(place, start, false)).toEqual({ outcome: "already", allowed: false, epoch: 0 });
    expect(await store.toggleChannelPosts(place, 0, true)).toEqual({ outcome: "allowed", allowed: true, epoch: at() });
    expect(at()).toBeGreaterThan(start);
  });

  test("a channel ID change moves the grants, the newer epoch's choice wins, and the move stops them where the thread is muted", async () => {
    const { store, advance } = await open();
    await paired(store);
    const at = (where: string, rootTs: string): ThreadPlace => ({ ...place, channel: where, rootTs });
    const [newerOld, newerNew, muted] = ["1700000000.000101", "1700000000.000102", "1700000000.000103"];
    expect(await store.toggleChannelPosts(at(channel, newerOld), 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, newerOld), 0, false)).toMatchObject({ outcome: "stopped" });
    expect(await store.toggleChannelPosts(at("G0000000001", newerNew), 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, muted), 0, true)).toMatchObject({ outcome: "allowed" });
    advance(1_000);
    expect(await store.toggleChannelPosts(at("G0000000001", newerOld), 0, true)).toMatchObject({ outcome: "allowed", epoch: start + 1_000 });
    expect(await store.toggleChannelPosts(at(channel, newerNew), 0, true)).toMatchObject({ outcome: "allowed" });
    expect(await store.toggleChannelPosts(at(channel, newerNew), start + 1_000, false)).toMatchObject({ outcome: "stopped", epoch: start + 1_001 });
    expect(await store.muteThread(at("G0000000001", muted), 0)).toBe("muted");
    advance(1_000);
    expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
    expect(await store.toggleChannelPosts(at("G0000000001", newerOld), 0, false)).toEqual({ outcome: "stopped", allowed: false, epoch: start + 2_000 });
    expect(await store.toggleChannelPosts(at(channel, newerNew), 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 1_001 });
    expect(await store.toggleChannelPosts(at(channel, muted), 0, false)).toEqual({ outcome: "already", allowed: false, epoch: start + 2_000 });
  });

  if (urlOf() !== ":memory:") {
    test("a channel ID change keeps the grant on an epoch tie only when both IDs allowed it", async () => {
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
      ] as const;
      for (const [where, rootTs, allowed] of rows) await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, updated_at) VALUES (${team}, ${person.user}, ${where}, ${rootTs}, ${allowed}, 7, 7)`;
      time += 1_000;
      expect(await store.moveMutedChannel(team, "G0000000001", channel, 100)).toMatchObject({ to: channel });
      expect(await database`SELECT channel, thread_ts, allowed, epoch FROM channel_post_grants ORDER BY thread_ts`).toEqual([
        { channel, thread_ts: "1700000000.000101", allowed: 0, epoch: 7 },
        { channel, thread_ts: "1700000000.000102", allowed: 1, epoch: 7 },
        { channel, thread_ts: "1700000000.000103", allowed: 0, epoch: 7 },
      ]);
    });
  }
});

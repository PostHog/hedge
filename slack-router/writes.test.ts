import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { appMention, homeClick, reactionAdded } from "./fake-slack.ts";
import { markSweepIntervalMs } from "./router.ts";
import { connectPairedHub, startTestRouter, TestHub, testBotToken, type TestRouter } from "./test-hub.ts";

const removeOnly = { type: "overflow", action_id: "hedge_message_menu", options: [{ text: { type: "plain_text", text: "Remove message" }, value: "remove" as const }] };

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-writes-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
});

const person = { team: "T0000000001", user: "U0000000001" };
const other = { team: "T0000000001", user: "U0000000002" };

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub } = await connectPairedHub(one, { ...person, writes: true });
  return { one, hub, database, databaseUrl };
}

async function restarted(one: TestRouter, databaseUrl: string) {
  one.stop();
  const again = await startTestRouter({ databaseUrl, start: one.clock.now() });
  started.push(again);
  const { hub } = await connectPairedHub(again, { ...person, writes: true });
  return { one: again, hub };
}

const allowPosts = (database: SQL) => database`UPDATE user_settings SET visible_replies = 1`;
const quiet = { unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };
const actions = [{ action: "react", emoji: "eyes" }, { action: "unreact", emoji: "eyes" }, { action: "ephemeral", parts: [{ text: "hi" }] }, { action: "post", text: "hi" }];
const threadLink = { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Checkout | breaks" };
const badPostLinks = [
  null,
  "https://app.t3.codes/threads/env-1/thread-1",
  { url: threadLink.url },
  { ...threadLink, extra: true },
  { ...threadLink, url: "http://app.t3.codes/threads/env-1/thread-1" },
  { ...threadLink, url: `https://${["name", "word"].join(":")}@app.t3.codes/threads/env-1/thread-1` },
  { ...threadLink, url: "https://evil.example/threads/env-1/thread-1" },
  { ...threadLink, url: `https://app.t3.codes/${"x".repeat(2_000)}` },
  { ...threadLink, label: "" },
  { ...threadLink, label: "\x07\n" },
  { ...threadLink, label: "x".repeat(201) },
];
const slackWrites = (one: TestRouter) => one.slackApi.botCalls.filter((call) => call.method !== "auth.test");

async function marked(one: TestRouter, hub: TestHub, event: { event_id: string } = reactionAdded(person.team, person.user)) {
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

let requests = 0;
function send(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  return requestId;
}
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = send(hub, id, action);
  const written = await hub.nextOf("written");
  expect(written.requestId).toBe(requestId);
  const { type: _type, requestId: _requestId, ...answer } = written;
  return answer;
}

const threadMention = (thread: string) =>
  reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: "<@U0000000BOT> here", ts: "1700000000.000400", thread_ts: thread, channel: "C0000000001", event_ts: "1700000000.000400" } });

describe("writes reach Slack only through a hub's own fresh mark", () => {
  test("ready tells every hub that the router takes writes, and a hub that did not offer writes is closed when it sends one", async () => {
    const { one } = await setup();
    const legacy = await connectPairedHub(one, { ...other });
    expect(legacy.first).toEqual({ type: "ready", claims: true, writes: true });
    const id = await marked(one, legacy.hub, reactionAdded(other.team, other.user));
    send(legacy.hub, id, { action: "react", emoji: "eyes" });
    expect((await legacy.hub.closed).code).toBe(1008);
    expect(one.slackApi.callsOf("reactions.add")).toEqual([]);
  });

  test("a reaction goes on the marked message with the bot token, and one already there or already gone counts as done", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("reactions.add")).toEqual([{ method: "reactions.add", args: { channel: "C0000000001", timestamp: "1700000000.000100", name: "eyes" }, authorization: `Bearer ${testBotToken}` }]);
    one.slackApi.answerBot("reactions.add", { ok: false, error: "already_reacted" });
    expect(await write(hub, id, { action: "react", emoji: "brain" })).toEqual({ ok: true });
    one.slackApi.answerBot("reactions.remove", { ok: false, error: "no_reaction" });
    expect(await write(hub, id, { action: "unreact", emoji: "hourglass_flowing_sand" })).toEqual({ ok: true });
  });

  test("a hub cannot write with an id it never claimed, another person's mark, or a mark past its 25 hours, and Slack hears nothing", async () => {
    const { one, hub } = await setup();
    const theirs = await connectPairedHub(one, { ...other, writes: true });
    const theirMark = await marked(one, theirs.hub, reactionAdded(other.team, other.user));
    const unclaimed = reactionAdded(person.team, person.user);
    await one.slack.send(unclaimed);
    await hub.nextOf("event");
    for (const action of actions) {
      expect(await write(hub, theirMark, action)).toEqual({ ok: false, code: "denied" });
      expect(await write(hub, unclaimed.event_id, action)).toEqual({ ok: false, code: "denied" });
    }
    const mine = await marked(one, hub);
    one.clock.advance(25 * 60 * 60_000);
    expect(await write(hub, mine, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(one)).toEqual([]);
  });

  test("a newer pairing of the same person gets the older pairing's unacked event again, but cannot write with its mark", async () => {
    const { one, hub } = await setup({ allowVisibleReplies: true });
    const id = await marked(one, hub);
    const newer = await connectPairedHub(one, { ...person, generation: 2, writes: true });
    expect(await newer.hub.nextOf("event")).toMatchObject({ id });
    newer.hub.claim(id);
    expect(await newer.hub.nextOf("claimed")).toMatchObject({ granted: false });
    for (const action of actions) expect(await write(newer.hub, id, action)).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(one)).toEqual([]);
  });

  test("a mark that passes its 25 hours while its write waits on Slack sends nothing more", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.clock.advance(25 * 60 * 60_000 - 5_000);
    const lookup = one.slackApi.holdBot("reactions.get");
    send(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] });
    await lookup.callArrived;
    one.clock.advance(6_000);
    lookup.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "denied" });
    expect(slackWrites(one).map((call) => call.method)).toEqual(["reactions.get"]);
  });

  test("a hub whose generation the database revoked cannot write with its own mark", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    await database`UPDATE user_settings SET min_generation = 5`;
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.callsOf("reactions.add")).toEqual([]);
  });

  test("a mark that another workspace's person of the same user id holds is denied, even at the writer's own generation", async () => {
    const { one, hub, database } = await setup();
    const own = await marked(one, hub);
    const [row] = await database`SELECT generation FROM marks WHERE id = ${own}`;
    const theirs = "Ev0000000THEIRS";
    await database`INSERT INTO user_settings (team, user_id, visible_replies, updated_at) VALUES ('T0000000002', ${person.user}, 1, 0)`;
    await database`INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at) VALUES (${theirs}, 'T0000000002', ${person.user}, 'C0000000009', '1700000000.000900', '', ${row.generation}, 0, ${one.clock.now() + 60_000})`;
    for (const action of actions) expect(await write(hub, theirs, action)).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(one)).toEqual([]);
  });

  test("a reply whose not_in_channel answer arrives after the mark's 25 hours sends no direct message", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.clock.advance(25 * 60 * 60_000 - 5_000);
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    const reply = one.slackApi.holdBot("chat.postEphemeral");
    send(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] });
    await reply.callArrived;
    one.clock.advance(6_000);
    reply.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "denied" });
    expect(slackWrites(one).map((call) => call.method)).toEqual(["chat.postEphemeral"]);
  });

  test("a write frame cannot choose the channel, message or person: a post or ephemeral naming any of them is invalid, and the mark and the hub's credential choose them", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const extra of [{ channel: "C0000000666" }, { ts: "1.2" }, { user: other.user }, { thread_ts: "1.1" }, { reply_broadcast: true }]) {
      expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], ...extra })).toEqual({ ok: false, code: "invalid" });
      expect(await write(hub, id, { action: "post", text: "hi", ...extra })).toEqual({ ok: false, code: "invalid" });
    }
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args).toMatchObject({ channel: "C0000000001", user: person.user });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args.thread_ts).toBeUndefined();
  });

  test("a request id or event id out of shape closes the socket, and an action out of shape is answered invalid without a Slack call", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const action of [{ action: "react", emoji: "thumbsup" }, { action: "ephemeral", parts: [] }, { action: "ephemeral", parts: [{ text: "a", url: "https://github.com" }] }, { action: "post", text: " \n " }, { action: "post", text: "x".repeat(3_001) }, { action: "post", text: "&".repeat(601) }, ...badPostLinks.map((link) => ({ action: "post", text: "hi", link })), { action: "shout" }]) expect(await write(hub, id, action)).toEqual({ ok: false, code: "invalid" });
    hub.send({ type: "write", requestId: "bad id", id, action: "react", emoji: "eyes" });
    expect((await hub.closed).code).toBe(1008);
    expect(slackWrites(one)).toEqual([]);
  });
});

describe("ephemeral replies", () => {
  test("a top-level mention gets its reply in the channel without a thread, escaped, with Slack's own parsing off and only its checked link", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "<!channel> & <@U0000000002> @here https://evil.example " }, { url: "https://github.com/o/r/pull/1/a?b=1&c=2", label: "the PR | <now>\n" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args).toEqual({ channel: "C0000000001", user: person.user, text: "&lt;!channel&gt; &amp; &lt;@U0000000002&gt; @here https://evil.example <https://github.com/o/r/pull/1/a?b=1&amp;c=2|the PR ¦ &lt;now&gt;>", ...quiet });
    expect(one.slackApi.callsOf("reactions.get")).toEqual([]);
  });

  test("a reaction's thread is looked up once with the bot, kept across a restart, and the reply goes into that thread", async () => {
    const { one, hub, databaseUrl } = await setup();
    one.slackApi.threadReply("1700000000.000100", "1700000000.000050");
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "two" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("reactions.get").map((call) => call.args)).toEqual([{ channel: "C0000000001", timestamp: "1700000000.000100" }]);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.thread_ts)).toEqual(["1700000000.000050", "1700000000.000050"]);
    const again = await restarted(one, databaseUrl);
    expect(await write(again.hub, id, { action: "ephemeral", parts: [{ text: "three" }] })).toEqual({ ok: true });
    expect(slackWrites(again.one).map((call) => [call.method, call.args.thread_ts])).toEqual([["chat.postEphemeral", "1700000000.000050"]]);
  });

  test("writes on one mark that arrive together share one thread lookup", async () => {
    const { one, hub } = await setup();
    one.slackApi.threadReply("1700000000.000100", "1700000000.000050");
    const id = await marked(one, hub);
    const lookup = one.slackApi.holdBot("reactions.get");
    send(hub, id, { action: "ephemeral", parts: [{ text: "one" }] });
    send(hub, id, { action: "ephemeral", parts: [{ text: "two" }] });
    await lookup.callArrived;
    lookup.release();
    expect([await hub.nextOf("written"), await hub.nextOf("written")].map((written) => written.ok)).toEqual([true, true]);
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.thread_ts)).toEqual(["1700000000.000050", "1700000000.000050"]);
  });

  test("a reaction on a top-level message is kept as top level, so its replies have no thread and need no second lookup", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "two" }] })).toEqual({ ok: true });
    expect(slackWrites(one).map((call) => [call.method, "thread_ts" in call.args])).toEqual([["reactions.get", false], ["chat.postEphemeral", false], ["chat.postEphemeral", false]]);
  });

  test("a reaction on the parent of a thread gets its replies at channel level, with one lookup", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.get", { ok: true, type: "message", channel: "C0000000001", message: { type: "message", ts: "1700000000.000100", thread_ts: "1700000000.000100", reply_count: 2 } });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "two" }] })).toEqual({ ok: true });
    expect(slackWrites(one).map((call) => [call.method, call.args.thread_ts ?? "none"])).toEqual([["reactions.get", "none"], ["chat.postEphemeral", "none"], ["chat.postEphemeral", "none"]]);
  });

  test("a thread lookup that Slack answers without the marked message is unavailable, and the next write asks again", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.get", { ok: true, type: "message", channel: "C0000000001" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: false, code: "unavailable" });
    one.slackApi.answerBot("reactions.get", { ok: true, type: "message", channel: "C0000000001", message: { type: "message", ts: "1700000000.000100", thread_ts: 5 } });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "two" }] })).toEqual({ ok: false, code: "unavailable" });
    for (const answer of [
      { channel: "C0000000001", message: { type: "message", ts: "1700000000.000999", thread_ts: "1700000000.000050" } },
      { channel: "C0000000009", message: { type: "message", ts: "1700000000.000100", thread_ts: "1700000000.000050" } },
      { channel: "C0000000001", message: { type: "message", ts: "1700000000.000100", thread_ts: "" } },
      { channel: "C0000000001", message: { type: "message", ts: "1700000000.000100", thread_ts: "1700000000.000200" } },
    ]) {
      one.slackApi.answerBot("reactions.get", { ok: true, type: "message", ...answer });
      expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "three" }] })).toEqual({ ok: false, code: "unavailable" });
    }
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "four" }] })).toEqual({ ok: true });
    expect(slackWrites(one).map((call) => call.method)).toEqual([...Array.from({ length: 7 }, () => "reactions.get"), "chat.postEphemeral"]);
  });

  test("links go only to allowed https hosts without credentials, keep their canonical form, and the parts stay within 50, 2,000 characters and 3,900 UTF-8 bytes", async () => {
    const { one, hub } = await setup({ linkHosts: ["hedge.example"] });
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (const url of ["http://github.com/o/r/pull/1/a", "https://evil.example/a", "https://user:pass@github.com/o/r/pull/1/a", "https://github.com.evil.example/", "javascript:alert(1)", "https://github.com/o/r/pull/1/a|<https://evil.example|x>"]) expect(await write(hub, id, { action: "ephemeral", parts: [{ url, label: "a" }] })).toEqual({ ok: false, code: "invalid" });
    for (const label of ["", "\n\u0000", "x".repeat(201)]) expect(await write(hub, id, { action: "ephemeral", parts: [{ url: "https://github.com/o/r/pull/1/a", label }] })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: Array.from({ length: 51 }, () => ({ text: "a" })) })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "&".repeat(401) }] })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "&".repeat(400) }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "界".repeat(1_301) }] })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "界".repeat(1_300) }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ url: "https://hedge.example/x", label: "ok" }, { url: "https://GitHub.com/o/r/pull/1/a b", label: "x".repeat(200) }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.text)).toEqual(["&amp;".repeat(400), "界".repeat(1_300), `<https://hedge.example/x|ok><https://github.com/o/r/pull/1/a%20b|${"x".repeat(200)}>`]);
  });

  test("a channel the bot is not in gets the reply as a direct message with an invite hint, and a direct message channel gets it without one", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    const direct = await marked(one, hub, reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "D0000000001", ts: "1700000000.000500" }, event_ts: "1700000000.000600" } }));
    one.slackApi.answerBot("reactions.get", { ok: false, error: "channel_not_found" });
    expect(await write(hub, direct, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => call.args)).toEqual([
      { channel: person.user, text: "hi\n_Invite Hedge to that channel for in-channel feedback._", ...quiet },
      { channel: person.user, text: "hi", ...quiet },
    ]);
  });

  test("a person no longer in the channel ends the mark at once: no direct message, later writes on it are denied, and its id cannot be claimed again, also after the next mark sweep", async () => {
    const { one, hub } = await setup({ allowVisibleReplies: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    one.clock.advance(markSweepIntervalMs - 60_000);
    const event = appMention(person.team, person.user);
    const id = await marked(one, hub, event);
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable" });
    for (const action of actions) expect(await write(hub, id, action)).toEqual({ ok: false, code: "denied" });
    one.clock.advance(60_000);
    hub.claim(id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: false });
    const newer = await connectPairedHub(one, { ...person, generation: 2, writes: true });
    expect(await newer.hub.nextOf("event")).toMatchObject({ id });
    newer.hub.claim(id);
    expect(await newer.hub.nextOf("claimed")).toMatchObject({ granted: false });
    for (const action of actions) expect(await write(newer.hub, id, action)).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(one).map((call) => call.method).filter((method) => method !== "views.publish")).toEqual(["chat.postEphemeral"]);
  });

  test("a mark ended because the person left the channel stays ended after a restart whose clock stands an hour earlier", async () => {
    const { one, hub, databaseUrl } = await setup({ allowVisibleReplies: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable" });
    one.stop();
    const again = await startTestRouter({ databaseUrl, start: one.clock.now() - 60 * 60_000, allowVisibleReplies: true });
    started.push(again);
    const { hub: back } = await connectPairedHub(again, { ...person, writes: true });
    for (const action of actions) expect(await write(back, id, action)).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(again)).toEqual([]);
  });

  test("a person no longer in the channel ends the mark even when the database can neither store that nor read the mark, so no later write on it reaches Slack", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const id = await marked(one, hub, appMention(person.team, person.user));
    await database`CREATE TRIGGER marks_frozen BEFORE UPDATE ON marks BEGIN SELECT RAISE(ABORT, 'frozen'); END`;
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable" });
    for (const action of actions) expect(await write(hub, id, action)).toEqual({ ok: false, code: "denied" });
    await database`ALTER TABLE marks RENAME TO marks_gone`;
    for (const action of actions) expect(await write(hub, id, action)).toEqual({ ok: false, code: "denied" });
    expect(slackWrites(one).map((call) => call.method).filter((method) => method !== "views.publish")).toEqual(["chat.postEphemeral"]);
  });

  test("an ephemeral reply that Slack refuses for another reason is reported, and no direct message goes out", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "channel_is_archived" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable" });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "ratelimited" }, 429, { "retry-after": "3" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 3 seconds before retrying" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });

  test("a reaction in a channel the bot cannot read goes straight to a direct message, and the next write asks Slack again", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.get", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect(slackWrites(one).map((call) => call.method)).toEqual(["reactions.get", "chat.postMessage", "reactions.get", "chat.postEphemeral"]);
  });

  test("a direct message that Slack does not answer cleanly, or answers with an error after which it may have sent it, is reported as unknown", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (const [status, body] of [[502, {}], [200, { ok: false, error: "internal_error" }], [200, { ok: false, error: "fatal_error" }], [200, {}], [200, { ok: "true", channel: "D0000000001" }]] as const) {
      one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
      one.slackApi.answerBot("chat.postMessage", body, status);
      expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" });
    }
  });
});

describe("visible thread replies", () => {

  test("a post needs both the workspace switch and the person's own opt-in, and without them Slack is not even asked for the thread", async () => {
    const off = await setup();
    await allowPosts(off.database);
    expect(await write(off.hub, await marked(off.one, off.hub), { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    const on = await setup({ allowVisibleReplies: true });
    expect(await write(on.hub, await marked(on.one, on.hub), { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    expect([off, on].flatMap(({ one }) => one.slackApi.botCalls.filter((call) => call.method !== "auth.test"))).toEqual([]);
  });

  test("a post goes into the marked message's thread, escaped, without broadcast, unfurls or Slack's own parsing, and names its owner in the text and the blocks", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    expect(await write(hub, id, { action: "post", text: "done <!here> & @here #general shipped" })).toEqual({ ok: true });
    const { blocks, ...args } = one.slackApi.callsOf("chat.postMessage")[0]?.args ?? {};
    expect(args).toEqual({ channel: "C0000000001", thread_ts: "1700000000.000300", reply_broadcast: "false", ...quiet, text: `done &lt;!here&gt; &amp; @here #general shipped\nSent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge>` });
    expect(JSON.parse(blocks ?? "[]")).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: "done &lt;!here&gt; &amp; @here #general shipped", verbatim: true }, accessory: removeOnly },
      { type: "context", elements: [{ type: "mrkdwn", text: `Sent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge>`, verbatim: true }] },
    ]);
  });

  test("a post mentions the people it names by their Slack member ID, at most 5 of them, and keeps every other Slack syntax as plain text", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    const escapedOnes = "<@U0123456789|fake> <!channel> <!here> <!everyone> <!subteam^S0123456789> <!date^1700000000^{date}|today> <#C0123456789> <https://evil.example|link> <mailto:someone> <@u0123456789> <@U12> <@U0123456789ABCDEFG> &lt;@U0123456789&gt;";
    const many = ["U0000000011", "U0000000012", "W0000000013", "U0000000014", "U0000000015", "U0000000016"].map((user) => `<@${user}>`).join(" ");
    expect(await write(hub, id, { action: "post", text: `<@U0123456789> and <@W0123456789> ${escapedOnes}` })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: `${many} <@U0000000011>` })).toEqual({ ok: true });
    const sections = one.slackApi.callsOf("chat.postMessage").map((call) => JSON.parse(call.args.blocks ?? "[]")[0].text.text);
    expect(sections).toEqual([
      "<@U0123456789> and <@W0123456789> &lt;@U0123456789|fake&gt; &lt;!channel&gt; &lt;!here&gt; &lt;!everyone&gt; &lt;!subteam^S0123456789&gt; &lt;!date^1700000000^{date}|today&gt; &lt;#C0123456789&gt; &lt;https://evil.example|link&gt; &lt;mailto:someone&gt; &lt;@u0123456789&gt; &lt;@U12&gt; &lt;@U0123456789ABCDEFG&gt; &amp;lt;@U0123456789&amp;gt;",
      "<@U0000000011> <@U0000000012> <@W0000000013> <@U0000000014> <@U0000000015> &lt;@U0000000016&gt; <@U0000000011>",
    ]);
  });

  test("a post renders its Markdown as Slack mrkdwn, links only to the router's allowed hosts, and keeps the footer's Hedge link escaped", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true, linkHosts: ["hedge.example"] });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    const text = "## Shipped\n- **[#42](https://github.com/org/repo/pull/42)** fixes ~~it~~\n- [docs](https://hedge.example/a?b=1&c=2) and [spoof](https://evil.example/a) and `<@U0123456789>`";
    expect(await write(hub, id, { action: "post", text })).toEqual({ ok: true });
    const section = "*Shipped*\n• *<https://github.com/org/repo/pull/42|#42>* fixes ~it~\n• <https://hedge.example/a?b=1&amp;c=2|docs> and [spoof](https://evil.example/a) and `&lt;@U0123456789&gt;`";
    const footer = `Sent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge>`;
    const [post] = one.slackApi.callsOf("chat.postMessage");
    expect(post?.args.text).toBe(`${section}\n${footer}`);
    expect(JSON.parse(post?.args.blocks ?? "[]")).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: section, verbatim: true }, accessory: removeOnly },
      { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ]);
    expect(footer).not.toContain("Grow your own");
  });

  test("a post with a link to its T3 thread names it after the owner, in the text and the context block, and a link the router does not allow is invalid", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    expect(await write(hub, id, { action: "post", text: "done", link: threadLink })).toEqual({ ok: true });
    for (const link of badPostLinks) expect(await write(hub, id, { action: "post", text: "done", link })).toEqual({ ok: false, code: "invalid" });
    const footer = `Sent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge> · <https://app.t3.codes/threads/env-1/thread-1|Checkout ¦ breaks>`;
    const [post, ...more] = one.slackApi.callsOf("chat.postMessage");
    expect(more).toEqual([]);
    expect(post?.args).toMatchObject({ ...quiet, text: `done\n${footer}` });
    expect(JSON.parse(post?.args.blocks ?? "[]")[1]).toEqual({ type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] });
  });

  test("a post into a thread reply goes to its parent thread", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, threadMention("1700000000.000010"));
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage")[0]?.args.thread_ts).toBe("1700000000.000010");
  });

  test("an opt-out while the thread is looked up stops the post before Slack gets it", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub);
    const lookup = one.slackApi.holdBot("reactions.get");
    send(hub, id, { action: "post", text: "hi" });
    await lookup.callArrived;
    await database`UPDATE user_settings SET visible_replies = 0`;
    lookup.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "denied" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });

  test("a post in a channel the bot cannot read is not_in_channel, and no direct message goes out", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.get", { ok: false, error: "channel_not_found" });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "not_in_channel" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });

  test("a post that Slack leaves unanswered past the 12 seconds, or answers with a 5xx, is reported as unknown and not retried", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    const held = one.slackApi.holdBot("chat.postMessage");
    send(hub, id, { action: "post", text: "hi" });
    await held.callArrived;
    one.clock.advance(12_000);
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "unavailable", unknown: true });
    held.release();
    one.slackApi.answerBot("chat.postMessage", { ok: false }, 503);
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: false, code: "unavailable", unknown: true });
    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "internal_error" });
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: false, code: "unavailable", unknown: true });
    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "msg_too_long" });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "unavailable" });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(4);
  });

  test("a post that Slack answers with a 200 whose body has no true or false ok is reported as unknown", async () => {
    const { one, hub } = await setup({ allowVisibleReplies: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (const body of [{}, { error: "internal_error" }, { ok: 1, ts: "1700000001.000200" }]) {
      one.slackApi.answerBot("chat.postMessage", body);
      expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: false, code: "unavailable", unknown: true });
    }
  });
});

describe("limits and Slack's answers", () => {
  test("Slack's rate limit is rate_limited with its wait, a refusal is not_in_channel, and any other error is unavailable", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.add", { ok: false, error: "ratelimited" }, 429, { "retry-after": "7" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 7 seconds before retrying" });
    one.clock.advance(7_000);
    one.slackApi.answerBot("reactions.add", { ok: false, error: "ratelimited" }, 429);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait before retrying" });
    one.slackApi.answerBot("reactions.add", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "not_in_channel" });
    one.slackApi.answerBot("reactions.add", { ok: false, error: "invalid_auth" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "unavailable" });
  });

  test("a write inside the wait Slack announced gets Slack's 429 again with the wait that is left, and goes through once the wait has passed", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.add", { ok: false, error: "ratelimited" }, 429, { "retry-after": "7" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 7 seconds before retrying" });
    one.clock.advance(2_500);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 5 seconds before retrying" });
    one.clock.advance(4_500);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(one.slackApi.statusesOf("reactions.add")).toEqual([429, 429, 200]);
  });

  test("a mark takes 10 feedback writes and a person 20 writes a minute, counting refused ones, then rate_limited until the minute passes", async () => {
    const { one, hub } = await setup();
    const first = await marked(one, hub);
    for (let index = 0; index < 10; index += 1) expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
    const second = await marked(one, hub);
    for (let index = 0; index < 9; index += 1) expect(await write(hub, second, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, second, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 20 writes per minute per person" });
    one.clock.advance(60_000);
    expect(await write(hub, second, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("an invalid write counts toward the person's 20 writes a minute, so the router stops reading what it would refuse", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    const answers: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const answer = await write(hub, id, { action: "post", text: " " });
      answers.push(answer.ok ? "ok" : answer.code);
    }
    expect(answers).toEqual([...Array.from({ length: 20 }, () => "invalid"), "rate_limited"]);
    one.clock.advance(60_000);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("a hub whose writes the router refuses 40 times in a minute is closed, and a hub under that keeps its socket", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (let index = 0; index < 39; index += 1) expect((await write(hub, id, { action: "post", text: " " })).ok).toBe(false);
    one.clock.time -= 3_600_000;
    one.clock.advance(60_000);
    for (let index = 0; index < 39; index += 1) expect((await write(hub, id, { action: "post", text: " " })).ok).toBe(false);
    expect((await write(hub, id, { action: "post", text: " " })).ok).toBe(false);
    expect(await hub.closed).toEqual({ code: 1008, reason: "too many refused writes" });
  });

  test("refusals from Slack's waits and the router's shared status limit do not count toward the 40, and the person's status share does", async () => {
    const perPerson = { ok: false, code: "rate_limited", message: "the router allows at most 20 writes per minute per person" } as const;
    const status = { action: "status", statusKey: "0".repeat(32), text: "working" };
    const closesAtForty = async (hub: Awaited<ReturnType<typeof setup>>["hub"], id: string) => {
      for (let index = 0; index < 39; index += 1) expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual(perPerson);
      expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual(perPerson);
      expect(await hub.closed).toEqual({ code: 1008, reason: "too many refused writes" });
    };

    const held = await setup({ allowVisibleReplies: true });
    await allowPosts(held.database);
    const heldId = await marked(held.one, held.hub);
    expect((await write(held.hub, heldId, status)).ok).toBe(true);
    held.one.clock.advance(5_000);
    held.one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "20" });
    expect(await write(held.hub, heldId, status)).toMatchObject({ ok: false, code: "rate_limited" });
    for (let index = 0; index < 9; index += 1) expect(await write(held.hub, heldId, status)).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited status edits; wait before retrying" });
    for (let index = 0; index < 9; index += 1) {
      held.one.slackApi.answerBot("reactions.add", { ok: false, error: "ratelimited" }, 429, { "retry-after": "7" });
      expect(await write(held.hub, heldId, { action: "react", emoji: "eyes" })).toMatchObject({ ok: false, code: "rate_limited" });
    }
    await closesAtForty(held.hub, heldId);

    const shared = await setup({ allowVisibleReplies: true, statusLimits: { updatesPerMinute: 0 } });
    await allowPosts(shared.database);
    const sharedId = await marked(shared.one, shared.hub);
    expect((await write(shared.hub, sharedId, status)).ok).toBe(true);
    for (let index = 0; index < 19; index += 1) expect(await write(shared.hub, sharedId, status)).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 0 status edits per minute" });
    await closesAtForty(shared.hub, sharedId);

    const own = await setup({ allowVisibleReplies: true, statusLimits: { updatesPerPersonPerMinute: 0.5 } });
    await allowPosts(own.database);
    const ownId = await marked(own.one, own.hub);
    expect((await write(own.hub, ownId, status)).ok).toBe(true);
    own.one.clock.advance(5_000);
    expect((await write(own.hub, ownId, status)).ok).toBe(true);
    for (let index = 0; index < 18; index += 1) expect(await write(own.hub, ownId, status)).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 0.5 status edits per minute per person" });
    for (let index = 0; index < 21; index += 1) expect(await write(own.hub, ownId, status)).toEqual(perPerson);
    expect(await write(own.hub, ownId, status)).toEqual(perPerson);
    expect(await own.hub.closed).toEqual({ code: 1008, reason: "too many refused writes" });
  });

  test("a post or status text over 12,000 characters is invalid before the router renders it", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub);
    const fence = (length: number) => "`".repeat(length);
    expect(await write(hub, id, { action: "post", text: fence(12_001) })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "status", statusKey: "0".repeat(32), text: fence(12_001) })).toEqual({ ok: false, code: "invalid" });
    expect(slackWrites(one).filter((call) => call.method !== "reactions.get")).toEqual([]);
    expect((await write(hub, id, { action: "post", text: fence(12_000) })).ok).toBe(true);
  });

  test("a mark's quota starts when the mark is claimed, so writes refused before the claim neither use it nor end it early", async () => {
    const { one, hub } = await setup();
    const event = reactionAdded(person.team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    expect(await write(hub, event.event_id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "denied" });
    one.clock.advance(30 * 60_000);
    hub.claim(event.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    for (let index = 0; index < 10; index += 1) expect(await write(hub, event.event_id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    one.clock.advance(24 * 60 * 60_000 + 45 * 60_000);
    expect(await write(hub, event.event_id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
  });

  test("a wall clock that jumps two days ahead across a minute sweep and is then set back keeps the mark's used quota", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (let index = 0; index < 10; index += 1) expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    const before = one.clock.time;
    one.clock.time = before + 2 * 24 * 60 * 60_000;
    one.clock.advance(60_000);
    one.clock.time = before + 60_000;
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
  });

  test("a wall clock set back two hours keeps the mark's used quota past a mark lifetime by the monotonic clock while the mark is still live", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (let index = 0; index < 10; index += 1) expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    one.clock.time -= 2 * 60 * 60_000;
    one.clock.advance(25 * 60 * 60_000 + 30 * 60_000);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
  });

  test("a mark takes 50 posts, written 20 a minute, and the 51st names the router's limit", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (let index = 0; index < 50; index += 1) {
      if (index > 0 && index % 20 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    }
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
  });

  test("a hub runs 5 writes at once; the sixth is rate_limited while they wait on Slack", async () => {
    const { one, hub } = await setup();
    const ids = [];
    for (let index = 0; index < 6; index += 1) ids.push(await marked(one, hub));
    const held = one.slackApi.holdBot("reactions.add");
    const waiting = ids.slice(0, 5).map((id) => send(hub, id, { action: "react", emoji: "eyes" }));
    await held.arrived(5);
    const sixth = send(hub, ids[5] ?? "", { action: "react", emoji: "eyes" });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: sixth, ok: false, code: "rate_limited", message: "the router allows at most 5 writes at once per hub" });
    held.release();
    const answers = [];
    for (let index = 0; index < 5; index += 1) answers.push(await hub.nextOf("written"));
    expect(answers.filter((answer) => answer.ok).map((answer) => answer.requestId).toSorted()).toEqual(waiting.toSorted());
    expect(await write(hub, ids[5] ?? "", { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("a per-mark refusal after 39 counted refusals leaves the hub open, and the next counted refusal closes it", async () => {
    const { one, hub } = await setup();
    const first = await marked(one, hub);
    const second = await marked(one, hub);
    const held = one.slackApi.holdBot("reactions.add");
    for (let index = 0; index < 5; index += 1) send(hub, second, { action: "react", emoji: "eyes" });
    await held.arrived(5);
    for (let index = 0; index < 39; index += 1) expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 5 writes at once per hub" });
    held.release();
    for (let index = 0; index < 5; index += 1) expect(await hub.nextOf("written")).toMatchObject({ ok: true });
    for (let index = 0; index < 10; index += 1) expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
    expect(await write(hub, first, { action: "post", text: " " })).toEqual({ ok: false, code: "invalid" });
    expect(await hub.closed).toEqual({ code: 1008, reason: "too many refused writes" });
  });

  test("a hub refused 40 times at its 5 writes at once is closed", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    const held = one.slackApi.holdBot("reactions.add");
    for (let index = 0; index < 5; index += 1) send(hub, id, { action: "react", emoji: "eyes" });
    await held.arrived(5);
    for (let index = 0; index < 40; index += 1) expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 5 writes at once per hub" });
    expect(await hub.closed).toEqual({ code: 1008, reason: "too many refused writes" });
    held.release();
  });

  test("the router runs 20 writes at once across all hubs; the next hub's write is rate_limited until one ends", async () => {
    const people = [1, 3, 4, 5, 6].map((index) => ({ team: person.team, user: `U000000000${index}` }));
    const { one, hub } = await setup();
    const hubs = [hub];
    for (const someone of people.slice(1)) hubs.push((await connectPairedHub(one, { ...someone, writes: true })).hub);
    const ids = [];
    for (const [index, someone] of people.entries()) ids.push(await marked(one, hubs[index] as TestHub, reactionAdded(someone.team, someone.user)));
    const held = one.slackApi.holdBot("reactions.add");
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < 5; count += 1) send(hubs[index] as TestHub, ids[index] ?? "", { action: "react", emoji: "eyes" });
    await held.arrived(20);
    const last = hubs[4] as TestHub;
    for (let index = 0; index < 40; index += 1) expect(await write(last, ids[4] ?? "", { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router is at its 20 in-flight writes limit" });
    held.release();
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < 5; count += 1) expect(await (hubs[index] as TestHub).nextOf("written")).toMatchObject({ ok: true });
    expect(await write(last, ids[4] ?? "", { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("the hour's counts name each write's action and outcome and a direct message, and no text, person or id", async () => {
    const lines: string[] = [];
    const { one, hub } = await setup({ log: (line) => void lines.push(line) });
    const id = await marked(one, hub, appMention(person.team, person.user));
    await write(hub, id, { action: "react", emoji: "eyes" });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    await write(hub, id, { action: "ephemeral", parts: [{ text: "a private thought" }] });
    await write(hub, id, { action: "post", text: "hi" });
    one.stop();
    const counts = JSON.parse(lines.at(-1) ?? "{}");
    expect([counts.writes, counts.dmFallback]).toEqual([{ "react ok": 1, "ephemeral ok": 1, "post denied": 1 }, 1]);
    expect(lines.join("\n")).not.toMatch(/private thought|U0000000001|C0000000001|Ev\d/);
  });
});

describe("the bot token at start", () => {
  test("a bot token of another workspace stops the router from starting", async () => {
    await expect(startTestRouter({ botTeam: "T0000000002" })).rejects.toThrow("SLACK_BOT_TOKEN belongs to another Slack workspace than HEDGE_ROUTER_ALLOWED_TEAM");
  });
});

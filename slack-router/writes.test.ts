import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { appMention, reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, startTestRouter, TestHub, testBotToken, type TestRouter } from "./test-hub.ts";
import { inviteHint, writeLimits } from "./writes.ts";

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
  return { one, hub, database };
}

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
    expect(await write(hub, id, { action: "react", emoji: "white_check_mark" })).toEqual({ ok: true });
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
    for (const action of [{ action: "react", emoji: "eyes" }, { action: "unreact", emoji: "eyes" }, { action: "ephemeral", parts: [{ text: "hi" }] }, { action: "post", text: "hi" }]) {
      expect(await write(hub, theirMark, action)).toEqual({ ok: false, code: "denied" });
      expect(await write(hub, unclaimed.event_id, action)).toEqual({ ok: false, code: "denied" });
    }
    const mine = await marked(one, hub);
    one.clock.advance(25 * 60 * 60_000);
    expect(await write(hub, mine, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.botCalls.filter((call) => call.method !== "auth.test")).toEqual([]);
  });

  test("a hub whose generation the database revoked cannot write with its own mark", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    await database`UPDATE user_settings SET min_generation = 5`;
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.callsOf("reactions.add")).toEqual([]);
  });

  test("a write frame cannot choose the channel, message or person: the mark and the hub's credential do", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], channel: "C0000000666", ts: "1.2", user: other.user, thread_ts: "1.1" })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args).toMatchObject({ channel: "C0000000001", user: person.user });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args.thread_ts).toBeUndefined();
  });

  test("a request id or event id out of shape closes the socket, and an action out of shape is answered invalid without a Slack call", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const action of [{ action: "react", emoji: "thumbsup" }, { action: "ephemeral", parts: [] }, { action: "ephemeral", parts: [{ text: "a", url: "https://github.com" }] }, { action: "post", text: "  " }, { action: "post", text: "x".repeat(3_001) }, { action: "shout" }]) expect(await write(hub, id, action)).toEqual({ ok: false, code: "invalid" });
    hub.send({ type: "write", requestId: "bad id", id, action: "react", emoji: "eyes" });
    expect((await hub.closed).code).toBe(1008);
    expect(one.slackApi.botCalls.filter((call) => call.method !== "auth.test")).toEqual([]);
  });
});

describe("ephemeral replies", () => {
  test("a top-level mention gets its reply in the channel without a thread, escaped and without unfurls or mentions", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "<!channel> & <@U0000000002>" }, { url: "https://github.com/a?b=1&c=2", label: "the PR | <now>\n" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args).toEqual({ channel: "C0000000001", user: person.user, text: "&lt;!channel&gt; &amp; &lt;@U0000000002&gt;<https://github.com/a?b=1&amp;c=2|the PR ¦ &lt;now&gt;>", unfurl_links: "false", unfurl_media: "false", link_names: "false" });
    expect(one.slackApi.callsOf("reactions.get")).toEqual([]);
  });

  test("a reaction's thread is looked up once with the bot, stored, and the reply goes into that thread", async () => {
    const { one, hub, database } = await setup();
    one.slackApi.threadReply("1700000000.000100", "1700000000.000050");
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "two" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("reactions.get").map((call) => call.args)).toEqual([{ channel: "C0000000001", timestamp: "1700000000.000100" }]);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.thread_ts)).toEqual(["1700000000.000050", "1700000000.000050"]);
    expect(await database`SELECT thread_ts FROM marks`).toEqual([{ thread_ts: "1700000000.000050" }]);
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

  test("a reaction on a top-level message is stored as top level, so its reply has no thread", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "one" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args.thread_ts).toBeUndefined();
    expect(await database`SELECT thread_ts FROM marks`).toEqual([{ thread_ts: "" }]);
  });

  test("links go only to allowed https hosts without credentials, and the parts stay within 50 and 2,000 characters", async () => {
    const { one, hub } = await setup({ linkHosts: ["hedge.example"] });
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (const url of ["http://github.com/a", "https://evil.example/a", "https://user:pass@github.com/a", "https://github.com.evil.example/", "javascript:alert(1)"]) expect(await write(hub, id, { action: "ephemeral", parts: [{ url, label: "a" }] })).toEqual({ ok: false, code: "invalid" });
    for (const label of ["", "\n", "x".repeat(201)]) expect(await write(hub, id, { action: "ephemeral", parts: [{ url: "https://github.com/a", label }] })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: Array.from({ length: 51 }, () => ({ text: "a" })) })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "&".repeat(401) }] })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ url: "https://hedge.example/x", label: "ok" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.text)).toEqual(["<https://hedge.example/x|ok>"]);
  });

  test("a channel the bot is not in gets the reply as a direct message with an invite hint, and a direct message channel without one", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    await database`UPDATE marks SET channel = 'D0000000001'`;
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "channel_not_found" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => [call.args.channel, call.args.text, call.args.unfurl_links])).toEqual([
      [person.user, `hi${inviteHint}`, "false"],
      [person.user, "hi", "false"],
    ]);
  });

  test("an ephemeral reply that Slack refuses for another reason is reported, and no direct message goes out", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable" });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "ratelimited" }, 429, { "retry-after": "3" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "rate_limited", message: "Slack asked to wait 3 seconds" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });

  test("a reaction in a channel the bot cannot read goes straight to a direct message, and its thread stays unknown", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.get", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    expect([one.slackApi.callsOf("chat.postEphemeral").length, one.slackApi.callsOf("chat.postMessage").length]).toEqual([0, 1]);
    expect(await database`SELECT thread_ts FROM marks`).toEqual([{ thread_ts: null }]);
  });

  test("a direct message that Slack does not answer cleanly is reported as unknown", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, appMention(person.team, person.user));
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    one.slackApi.answerBot("chat.postMessage", {}, 502);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" });
  });
});

describe("visible thread replies", () => {
  const allowPosts = (database: SQL) => database`UPDATE user_settings SET visible_replies = 1`;

  test("a post needs both the workspace switch and the person's own opt-in, and without them Slack is not even asked for the thread", async () => {
    const off = await setup();
    await allowPosts(off.database);
    expect(await write(off.hub, await marked(off.one, off.hub), { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    const on = await setup({ allowVisibleReplies: true });
    expect(await write(on.hub, await marked(on.one, on.hub), { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    expect([off, on].flatMap(({ one }) => one.slackApi.botCalls.filter((call) => call.method !== "auth.test"))).toEqual([]);
  });

  test("a post goes into the marked message's thread, escaped, without broadcast, unfurls or mentions, and names its owner", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await allowPosts(database);
    const id = await marked(one, hub, appMention(person.team, person.user));
    expect(await write(hub, id, { action: "post", text: "done <!here> & shipped" })).toEqual({ ok: true });
    const [call] = one.slackApi.callsOf("chat.postMessage");
    expect(call?.args).toMatchObject({ channel: "C0000000001", thread_ts: "1700000000.000300", reply_broadcast: "false", unfurl_links: "false", unfurl_media: "false", link_names: "false", text: "done &lt;!here&gt; &amp; shipped\n— via Hedge" });
    expect(JSON.parse(call?.args.blocks ?? "[]")).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "done &lt;!here&gt; &amp; shipped" } },
      { type: "context", elements: [{ type: "mrkdwn", text: `Sent via Hedge for <@${person.user}>` }] },
    ]);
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
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(2);
  });
});

describe("limits and Slack's answers", () => {
  test("Slack's rate limit is rate_limited with its wait, a refusal is not_in_channel, and any other error is unavailable", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("reactions.add", { ok: false, error: "ratelimited" }, 429, { "retry-after": "7" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "Slack asked to wait 7 seconds" });
    one.slackApi.answerBot("reactions.add", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "not_in_channel" });
    one.slackApi.answerBot("reactions.add", { ok: false, error: "invalid_auth" });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "unavailable" });
  });

  test("a mark takes 10 feedback writes and a person 20 writes a minute, then rate_limited until the minute passes", async () => {
    const { one, hub } = await setup();
    const first = await marked(one, hub);
    for (let index = 0; index < writeLimits.feedbackPerMark; index += 1) expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, first, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited" });
    const second = await marked(one, hub);
    for (let index = 0; index < 10; index += 1) expect(await write(hub, second, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    const third = await marked(one, hub);
    expect(await write(hub, third, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited" });
    one.clock.advance(60_000);
    expect(await write(hub, third, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("a mark takes 5 posts", async () => {
    const { one, hub, database } = await setup({ allowVisibleReplies: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await marked(one, hub, appMention(person.team, person.user));
    for (let index = 0; index < writeLimits.postsPerMark; index += 1) expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited" });
  });

  test("a hub runs 5 writes at once; the sixth is rate_limited while they wait on Slack", async () => {
    const { one, hub } = await setup();
    const ids = [];
    for (let index = 0; index < 6; index += 1) ids.push(await marked(one, hub));
    const held = one.slackApi.holdBot("reactions.add");
    const waiting = ids.slice(0, 5).map((id) => send(hub, id, { action: "react", emoji: "eyes" }));
    await held.callArrived;
    const sixth = send(hub, ids[5] ?? "", { action: "react", emoji: "eyes" });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: sixth, ok: false, code: "rate_limited" });
    held.release();
    const answers = [];
    for (let index = 0; index < 5; index += 1) answers.push(await hub.nextOf("written"));
    expect(answers.filter((answer) => answer.ok).map((answer) => answer.requestId).toSorted()).toEqual(waiting.toSorted());
    expect(await write(hub, ids[5] ?? "", { action: "react", emoji: "eyes" })).toEqual({ ok: true });
  });

  test("the router runs 20 writes at once across all hubs; the next hub's write is rate_limited until one ends", async () => {
    const people = [1, 3, 4, 5, 6].map((index) => ({ team: person.team, user: `U000000000${index}` }));
    const { one, hub } = await setup({ users: people.map((someone) => someone.user) });
    const hubs = [hub];
    for (const someone of people.slice(1)) hubs.push((await connectPairedHub(one, { ...someone, writes: true })).hub);
    const ids = [];
    for (const [index, someone] of people.entries()) ids.push(await marked(one, hubs[index] as TestHub, reactionAdded(someone.team, someone.user)));
    const held = one.slackApi.holdBot("reactions.add");
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < writeLimits.perSocket; count += 1) send(hubs[index] as TestHub, ids[index] ?? "", { action: "react", emoji: "eyes" });
    await held.callArrived;
    const last = hubs[4] as TestHub;
    expect(await write(last, ids[4] ?? "", { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited" });
    held.release();
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < writeLimits.perSocket; count += 1) expect(await (hubs[index] as TestHub).nextOf("written")).toMatchObject({ ok: true });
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
  test("a bot token of another workspace, or one Slack does not confirm, stops the router from starting", async () => {
    expect(startTestRouter({ botTeam: "T0000000002" })).rejects.toThrow("SLACK_BOT_TOKEN belongs to another Slack workspace than HEDGE_ROUTER_ALLOWED_TEAM");
  });
});

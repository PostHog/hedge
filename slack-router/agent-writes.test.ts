import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { homeClick, reactionAdded } from "./fake-slack.ts";
import { openStore, statusLifetimeMs, type StatusPlace, type Store } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import { agentReactions, botReactions } from "./wire.ts";
import type { SlackCall } from "./slack-api.ts";
import { muteKeyOf } from "./mute-button.ts";
import { createWrites, statusDeleted, statusLimits, statusUnknown, writeLimits } from "./writes.ts";
import type { Written } from "./wire.ts";

const removeOnly = { type: "overflow", action_id: "hedge_message_menu", options: [{ text: { type: "plain_text", text: "Remove message" }, value: "remove" as const }] };

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-agent-writes-"));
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

const person = { team: "T0000000001", user: "U0000000001" };
const other = { team: "T0000000001", user: "U0000000002" };
const hour = 60 * 60_000;
const day = 24 * hour;
const databaseFile = () => `sqlite://${join(folder, `${(databases += 1)}.db`)}`;

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}, consent = true) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub } = await connectPairedHub(one, { ...person, writes: true });
  if (consent) await database`UPDATE user_settings SET visible_replies = 1`;
  return { one, hub, database };
}

const onMessage = (ts: string, channel = "C0000000001") => reactionAdded(person.team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel, ts }, event_ts: "1700000000.000200" } });
const replyIn = (thread: string, ts = "1700000000.000400") => reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: "<@U0000000BOT> here", ts, thread_ts: thread, channel: "C0000000001", event_ts: ts } });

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

const statusKey = (n = 1) => n.toString(16).padStart(32, "0");
const status = (text: string, n = 1) => ({ action: "status", statusKey: statusKey(n), text });
const slackWrites = (one: TestRouter) => one.slackApi.botCalls.filter((call) => call.method !== "auth.test" && call.method !== "reactions.get");
const rows = async (database: SQL): Promise<Record<string, unknown>[]> => [...(await database`SELECT channel, root_ts, status_key, status_ts, state, edits FROM mark_status ORDER BY status_key, root_ts`)];
const quiet = { unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };

describe("a hub learns the new write actions on ready, and the permissions frame keeps its one key", () => {
  test("a hub that offers writes hears agentReactions and status on ready, a hub that does not hears neither, and permissions name only visibleReplies", async () => {
    const { one, hub } = await setup({}, false);
    const again = await connectPairedHub(one, { ...other, writes: true });
    expect(again.first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
    expect(again.permissions).toEqual({ visibleReplies: false });
    const legacy = await connectPairedHub(one, { team: other.team, user: other.user, generation: 2 });
    expect(legacy.first).toEqual({ type: "ready", claims: true, writes: true });
    expect((await one.slack.interact(homeClick(person.team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    const permissions = await hub.nextOf("permissions");
    expect(Object.keys(permissions.permissions)).toEqual(["visibleReplies"]);
    expect(permissions).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
  });
});

describe("agent reactions", () => {
  test("each of the 10 curated emoji goes on the marked message, none of them is a lifecycle reaction, and one already there counts as done", async () => {
    const { one, hub } = await setup();
    expect(agentReactions.filter((emoji) => (botReactions as readonly string[]).includes(emoji))).toEqual([]);
    const id = await marked(one, hub);
    for (const emoji of agentReactions.slice(0, 9)) expect(await write(hub, id, { action: "agent-react", emoji })).toEqual({ ok: true });
    one.slackApi.answerBot("reactions.add", { ok: false, error: "already_reacted" });
    expect(await write(hub, id, { action: "agent-react", emoji: agentReactions[9] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("reactions.add").map((call) => call.args)).toEqual(agentReactions.map((name) => ({ channel: "C0000000001", timestamp: "1700000000.000100", name })));
  });

  test("a lifecycle reaction, any other emoji, and an agent unreact are invalid and reach no Slack call", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    const writeInItsOwnMinute = (action: Record<string, unknown>) => {
      one.clock.advance(60_000);
      return write(hub, id, action);
    };
    for (const emoji of [...botReactions, "white_check_mark", "+1", "custom-party", "skin-tone-2", "WAVE", "wave::skin-tone-2", "", 7]) expect(await writeInItsOwnMinute({ action: "agent-react", emoji })).toEqual({ ok: false, code: "invalid" });
    for (const emoji of agentReactions) {
      expect(await writeInItsOwnMinute({ action: "agent-unreact", emoji })).toEqual({ ok: false, code: "invalid" });
      expect(await writeInItsOwnMinute({ action: "react", emoji })).toEqual({ ok: false, code: "invalid" });
      expect(await writeInItsOwnMinute({ action: "unreact", emoji })).toEqual({ ok: false, code: "invalid" });
    }
    expect(slackWrites(one)).toEqual([]);
  });

  test("an agent reaction needs the workspace switch and the person's own opt-in, read again on each write", async () => {
    const off = await setup({ allowVisibleReplies: false });
    expect(await write(off.hub, await marked(off.one, off.hub), { action: "agent-react", emoji: "wave" })).toEqual({ ok: false, code: "denied" });
    const { one, hub, database } = await setup({}, false);
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "agent-react", emoji: "wave" })).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    expect(await write(hub, id, { action: "agent-react", emoji: "wave" })).toEqual({ ok: true });
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "denied" });
    expect([...slackWrites(off.one), ...slackWrites(one)].map((call) => call.args.name)).toEqual(["wave"]);
  });

  test("a mark takes 10 agent reactions apart from its 10 lifecycle reactions, and both count toward the person's 20 writes a minute", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (let index = 0; index < 10; index += 1) expect(await write(hub, id, { action: "agent-react", emoji: "wave" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "agent-react", emoji: "wave" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 agent reactions per Slack mark" });
    for (let index = 0; index < 9; index += 1) expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    const second = await marked(one, hub);
    expect(await write(hub, second, { action: "agent-react", emoji: "wave" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 20 writes per minute per person" });
    one.clock.advance(60_000);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
    expect(await write(hub, second, { action: "agent-react", emoji: "wave" })).toEqual({ ok: true });
  });

  test("agent reactions share the router's 20 writes at once across all hubs", async () => {
    const people = [1, 3, 4, 5, 6].map((index) => ({ team: person.team, user: `U000000000${index}` }));
    const { one, hub, database } = await setup();
    const hubs = [hub];
    for (const someone of people.slice(1)) hubs.push((await connectPairedHub(one, { ...someone, writes: true })).hub);
    await database`UPDATE user_settings SET visible_replies = 1`;
    const ids = [];
    for (const [index, someone] of people.entries()) ids.push(await marked(one, hubs[index] as TestHub, reactionAdded(someone.team, someone.user)));
    const held = one.slackApi.holdBot("reactions.add");
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < 5; count += 1) send(hubs[index] as TestHub, ids[index] ?? "", { action: "agent-react", emoji: "rocket" });
    await held.arrived(20);
    const last = hubs[4] as TestHub;
    expect(await write(last, ids[4] ?? "", { action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "rate_limited", message: "the router is at its 20 in-flight writes limit" });
    held.release();
    for (const index of [0, 1, 2, 3]) for (let count = 0; count < 5; count += 1) expect(await (hubs[index] as TestHub).nextOf("written")).toMatchObject({ ok: true });
    expect(await write(last, ids[4] ?? "", { action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
  });
});

describe("a sticky status", () => {
  test("a status key must be 16 to 64 lowercase hex characters, and its text and link follow the rules of a post", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const key of ["a".repeat(15), "a".repeat(65), "A".repeat(32), "g".repeat(32), `${"a".repeat(31)} `, "", 32, undefined]) expect(await write(hub, id, { action: "status", statusKey: key, text: "hi" })).toEqual({ ok: false, code: "invalid" });
    for (const bad of [{ text: "" }, { text: " " }, { text: "x".repeat(3_001) }, { text: 3 }, { text: "hi", link: { url: "https://evil.example/x", label: "x" } }, { text: "hi", link: { url: "https://app.t3.codes/x", label: "" } }]) expect(await write(hub, id, { action: "status", statusKey: statusKey(), ...bad })).toEqual({ ok: false, code: "invalid" });
    expect(slackWrites(one)).toEqual([]);
    expect(await write(hub, id, { action: "status", statusKey: "a".repeat(16), text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "status", statusKey: "0".repeat(64), text: "hi" })).toEqual({ ok: true });
  });

  test("a status needs the workspace switch and the person's opt-in, and without them Slack is not even asked for the thread", async () => {
    const off = await setup({ allowVisibleReplies: false });
    expect(await write(off.hub, await marked(off.one, off.hub), status("hi"))).toEqual({ ok: false, code: "denied" });
    const on = await setup({}, false);
    expect(await write(on.hub, await marked(on.one, on.hub), status("hi"))).toEqual({ ok: false, code: "denied" });
    expect([off, on].flatMap(({ one }) => one.slackApi.botCalls.filter((call) => call.method !== "auth.test"))).toEqual([]);
    expect(await rows(on.database)).toEqual([]);
  });

  test("an opt-out while the thread is looked up stops the first status post before Slack gets it", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    const lookup = one.slackApi.holdBot("reactions.get");
    send(hub, id, status("hi"));
    await lookup.callArrived;
    await database`UPDATE user_settings SET visible_replies = 0`;
    lookup.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "denied" });
    expect(slackWrites(one)).toEqual([]);
    expect(await rows(database)).toEqual([]);
  });

  test("the first status reserves its row before Slack gets it, goes into the thread quietly, and shows when it was written", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    const held = one.slackApi.holdBot("chat.postMessage");
    send(hub, id, { ...status("working & <!here>"), link: { url: "https://app.t3.codes/threads/env-1/thread-1?a=1&b=2", label: "T3 | thread" } });
    await held.callArrived;
    expect(await rows(database)).toEqual([{ channel: "C0000000001", root_ts: "1700000000.000100", status_key: statusKey(), status_ts: null, state: "posting", edits: 0 }]);
    held.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: true });
    const footer = `Sent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge> · <https://app.t3.codes/threads/env-1/thread-1?a=1&amp;b=2|T3 ¦ thread> · as of <!date^${Math.floor(one.clock.now() / 1000)}^{time}|2026-12-05T10:00:00.000Z>`;
    const { blocks, ...args } = one.slackApi.callsOf("chat.postMessage")[0]?.args ?? {};
    expect(args).toEqual({ channel: "C0000000001", thread_ts: "1700000000.000100", reply_broadcast: "false", ...quiet, text: `working &amp; &lt;!here&gt;\n${footer}` });
    expect(JSON.parse(blocks ?? "[]")).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: "working &amp; &lt;!here&gt;", verbatim: true }, accessory: removeOnly },
      { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ]);
    expect(await rows(database)).toEqual([{ channel: "C0000000001", root_ts: "1700000000.000100", status_key: statusKey(), status_ts: "1700000001.000200", state: "live", edits: 0 }]);
  });

  test("a later status edits the same message with chat.update and only its own arguments, after a 5 second cooldown", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    expect(await write(hub, id, status("too soon"))).toEqual({ ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true });
    const updates = one.slackApi.callsOf("chat.update");
    expect(updates).toHaveLength(1);
    const { blocks, text, ...args } = updates[0]?.args ?? {};
    expect(args).toEqual({ channel: "C0000000001", ts: "1700000001.000200", link_names: "false", parse: "none" });
    expect(text).toBe(`second\nSent from <@${person.user}>'s <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge> · as of <!date^${Math.floor(one.clock.now() / 1000)}^{time}|2026-12-05T10:00:05.000Z>`);
    expect(JSON.parse(blocks ?? "[]")[0].text.text).toBe("second");
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    expect(await rows(database)).toMatchObject([{ state: "live", edits: 1 }]);
  });

  test("a status takes the default 120 edits, the 120th still edits and the 121st is refused with the cap in its message", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("start"))).toEqual({ ok: true });
    for (let edit = 1; edit <= statusLimits.editsPerStatus; edit += 1) {
      one.clock.advance(statusLimits.editCooldownMs);
      expect(await write(hub, id, status(`edit ${edit}`))).toEqual({ ok: true });
    }
    one.clock.advance(statusLimits.editCooldownMs);
    expect(await write(hub, id, status("one more"))).toEqual({ ok: false, code: "rate_limited", message: "the status took its 120 edits" });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(120);
    expect(await rows(database)).toMatchObject([{ state: "live", edits: 120 }]);
  });

  test("a status takes its edit cap, here set to 30, shared by every mark of the same person in the same Slack thread", async () => {
    const { one, hub, database } = await setup({ statusLimits: { editsPerStatus: 30 } });
    const first = await marked(one, hub, onMessage("1700000000.000100"));
    const second = await marked(one, hub, replyIn("1700000000.000100"));
    expect(await write(hub, first, status("start"))).toEqual({ ok: true });
    for (let index = 0; index < 30; index += 1) {
      one.clock.advance(5_000);
      expect(await write(hub, index % 2 ? first : second, status(`edit ${index}`))).toEqual({ ok: true });
    }
    one.clock.advance(5_000);
    expect(await write(hub, second, status("one more"))).toEqual({ ok: false, code: "rate_limited", message: "the status took its 30 edits" });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    expect(new Set(one.slackApi.callsOf("chat.update").map((call) => call.args.ts))).toEqual(new Set(["1700000001.000200"]));
    expect(await rows(database)).toMatchObject([{ state: "live", edits: 30 }]);
  });

  test("a mark in another Slack thread or channel gets its own status for the same key, and a new key in the same thread gets its own message", async () => {
    const { one, hub, database } = await setup();
    const first = await marked(one, hub, onMessage("1700000000.000100"));
    const elsewhere = await marked(one, hub, onMessage("1700000000.000500"));
    const otherChannel = await marked(one, hub, onMessage("1700000000.000100", "C0000000002"));
    expect(await write(hub, first, status("one"))).toEqual({ ok: true });
    expect(await write(hub, elsewhere, status("two"))).toEqual({ ok: true });
    expect(await write(hub, otherChannel, status("three"))).toEqual({ ok: true });
    expect(await write(hub, first, status("four", 2))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => [call.args.channel, call.args.thread_ts])).toEqual([
      ["C0000000001", "1700000000.000100"],
      ["C0000000001", "1700000000.000500"],
      ["C0000000002", "1700000000.000100"],
      ["C0000000001", "1700000000.000100"],
    ]);
    expect((await rows(database)).map((row) => [row.channel, row.root_ts, row.status_key])).toEqual([
      ["C0000000001", "1700000000.000100", statusKey(1)],
      ["C0000000002", "1700000000.000100", statusKey(1)],
      ["C0000000001", "1700000000.000500", statusKey(1)],
      ["C0000000001", "1700000000.000100", statusKey(2)],
    ]);
  });

  test("two writes of one status at once run in order, so the second edits instead of posting again", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    const held = one.slackApi.holdBot("chat.postMessage");
    const firstRequest = send(hub, id, status("first"));
    await held.callArrived;
    const secondRequest = send(hub, id, status("second"));
    held.release();
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: firstRequest, ok: true });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId: secondRequest, ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
  });

  test("a first status counts toward the mark's 50 posts", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    for (let n = 1; n <= 49; n += 1) {
      if (n % 19 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, status("hi", n))).toEqual({ ok: true });
    }
    one.clock.advance(60_000);
    expect(await write(hub, id, status("hi", 50))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: true });
  });

  test("a first post that Slack may have shown is kept as ambiguous, and the router never posts or edits that status again", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    for (const [n, answer] of [[1, { ok: false, error: "internal_error" }], [2, { ok: true, ts: "not a ts" }], [3, { ok: true }]] as const) {
      one.slackApi.answerBot("chat.postMessage", answer);
      expect(await write(hub, id, status("hi", n))).toEqual(statusUnknown);
    }
    one.slackApi.answerBot("chat.postMessage", { ok: false }, 503);
    expect(await write(hub, id, status("hi", 4))).toEqual(statusUnknown);
    one.clock.advance(60_000);
    for (const n of [1, 2, 3, 4]) expect(await write(hub, id, status("again", n))).toEqual(statusUnknown);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(4);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect((await rows(database)).map((row) => row.state)).toEqual(["ambiguous", "ambiguous", "ambiguous", "ambiguous"]);
  });

  test("a first post that Slack refused clears its reservation, so the next write posts it", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "msg_too_long" });
    expect(await write(hub, id, status("hi"))).toEqual({ ok: false, code: "unavailable" });
    expect(await rows(database)).toEqual([]);
    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, status("hi"))).toEqual({ ok: false, code: "not_in_channel" });
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    expect(await rows(database)).toMatchObject([{ state: "live", status_ts: "1700000001.000200" }]);
  });

  test("a status someone deleted in Slack is kept as deleted for 32 days, also past the mark sweep, and is never posted again", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub, onMessage("1700000000.000100"));
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    expect(await write(hub, id, status("edit"))).toEqual(statusDeleted);
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit"))).toEqual(statusDeleted);
    one.clock.advance(26 * hour);
    const later = await marked(one, hub, onMessage("1700000000.000100"));
    expect(await write(hub, later, status("back"))).toEqual(statusDeleted);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect(await rows(database)).toMatchObject([{ state: "deleted" }]);
  });

  test("the router keeps to 30 status edits a minute across all statuses, and waits out Slack's Retry-After, without using up any status's edits", async () => {
    const { one, hub, database } = await setup({ statusLimits: { updatesPerMinute: 2 } });
    const id = await marked(one, hub);
    for (const n of [1, 2, 3]) expect(await write(hub, id, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 2))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 3))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 2 status edits per minute" });
    expect((await rows(database)).map((row) => row.edits)).toEqual([1, 1, 0]);
    one.clock.advance(60_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "20" });
    expect(await write(hub, id, status("edit", 3))).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 20 seconds before retrying" });
    one.clock.advance(19_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited status edits; wait before retrying" });
    expect((await rows(database)).map((row) => row.edits)).toEqual([1, 1, 1]);
    one.clock.advance(1_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(4);
  });

  test("one person takes at most their share of the router's status edits a minute, so another person's edit still goes through", async () => {
    const { one, hub, database } = await setup({ statusLimits: { updatesPerMinute: 4, updatesPerPersonPerMinute: 2 } });
    const { hub: otherHub } = await connectPairedHub(one, { ...other, writes: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await marked(one, hub);
    const otherId = await marked(one, otherHub, reactionAdded(other.team, other.user));
    for (const n of [1, 2, 3]) expect(await write(hub, id, status("start", n))).toEqual({ ok: true });
    expect(await write(otherHub, otherId, status("start"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 2))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 3))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 2 status edits per minute per person" });
    expect(await write(otherHub, otherId, status("edit"))).toEqual({ ok: true });
    one.clock.advance(60_000);
    expect(await write(hub, id, status("edit", 3))).toEqual({ ok: true });
  });

  test("with the default limits, one person's 13th status edit in a minute is refused, while another person's edit goes through", async () => {
    const { one, hub, database } = await setup();
    const { hub: otherHub } = await connectPairedHub(one, { ...other, writes: true });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await marked(one, hub);
    const otherId = await marked(one, otherHub, reactionAdded(other.team, other.user));
    const keys = Array.from({ length: 13 }, (_, at) => at + 1);
    for (const n of keys) expect(await write(hub, id, status("start", n))).toEqual({ ok: true });
    expect(await write(otherHub, otherId, status("start"))).toEqual({ ok: true });
    one.clock.advance(60_000);
    for (const n of keys.slice(0, 12)) expect(await write(hub, id, status("edit", n))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 13))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 12 status edits per minute per person" });
    expect(await write(otherHub, otherId, status("edit"))).toEqual({ ok: true });
  });

  test("a Slack Retry-After past two minutes holds status edits for two minutes, not for Slack's whole wait, and tells the hub two minutes", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("start"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "ratelimited" }, 429, { "retry-after": "86400" });
    expect(await write(hub, id, status("edit"))).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 120 seconds before retrying" });
    one.clock.advance(119_000);
    expect(await write(hub, id, status("edit"))).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited status edits; wait before retrying" });
    const asked = one.slackApi.callsOf("chat.update").length;
    one.clock.advance(1_000);
    expect(await write(hub, id, status("edit"))).toEqual({ ok: false, code: "rate_limited", message: "Slack rate-limited this write; wait 120 seconds before retrying" });
    expect(one.slackApi.callsOf("chat.update").length).toBe(asked + 1);
  });

  test("the router's minute budget refuses the edit past it, and an edit the database refuses gives its slot back", async () => {
    const { one, hub } = await setup({ statusLimits: { updatesPerMinute: 2 } });
    const id = await marked(one, hub);
    for (const n of [1, 2, 3]) expect(await write(hub, id, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: true });
    expect(await write(hub, id, status("too soon", 1))).toEqual({ ok: false, code: "rate_limited", message: "wait 5 seconds between status edits" });
    expect(await write(hub, id, status("edit", 2))).toEqual({ ok: true });
    expect(await write(hub, id, status("edit", 3))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 2 status edits per minute" });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
  });

  test("a status write whose 12 seconds run out once Slack has the post or the edit is reported as unknown, and the post is never sent again", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    const post = one.slackApi.holdBot("chat.postMessage");
    send(hub, id, status("first"));
    await post.callArrived;
    one.clock.advance(12_000);
    expect(await hub.nextOf("written")).toMatchObject(statusUnknown);
    post.release();
    expect(await write(hub, id, status("again"))).toEqual(statusUnknown);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    expect(await rows(database)).toMatchObject([{ state: "ambiguous" }]);
    expect(await write(hub, id, status("second", 2))).toEqual({ ok: true });
    one.clock.advance(5_000);
    const update = one.slackApi.holdBot("chat.update");
    send(hub, id, status("edit", 2));
    await update.callArrived;
    one.clock.advance(12_000);
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "unavailable", unknown: true });
    update.release();
  });

  test("status text with a control character other than a tab or a line break is invalid", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const text of ["a\u0000b", "a\u0007b", "a\u000bb", "a\u000cb", "a\u001bb", "a\u007fb", "a\u0085b", "a\u009fb"]) expect(await write(hub, id, status(text))).toEqual({ ok: false, code: "invalid" });
    expect(slackWrites(one)).toEqual([]);
    expect(await write(hub, id, status("a\tb\r\nc"))).toEqual({ ok: true });
  });

  test("a deleted status whose tombstone the database cannot store is unavailable and counts the failure", async () => {
    const lines: string[] = [];
    const { one, hub, database } = await setup({ log: (line) => void lines.push(line) });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    const update = one.slackApi.holdBot("chat.update");
    send(hub, id, status("edit"));
    await update.callArrived;
    await database.unsafe("CREATE TRIGGER refuse_status_update BEFORE UPDATE ON mark_status BEGIN SELECT RAISE(ABORT, 'refused'); END");
    update.release();
    expect(await hub.nextOf("written")).toMatchObject({ ok: false, code: "unavailable" });
    expect(await rows(database)).toMatchObject([{ state: "live" }]);
    one.stop();
    expect(JSON.parse(lines.at(-1) ?? "{}").storeFailed).toBe(1);
  });

  test("a first status whose reservation the database refuses uses none of the mark's 50 posts", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    await database.unsafe("CREATE TRIGGER refuse_status_insert BEFORE INSERT ON mark_status BEGIN SELECT RAISE(ABORT, 'refused'); END");
    for (let n = 1; n <= 6; n += 1) expect(await write(hub, id, status("hi", n))).toEqual({ ok: false, code: "unavailable" });
    await database.unsafe("DROP TRIGGER refuse_status_insert");
    one.clock.advance(60_000);
    for (let n = 1; n <= 50; n += 1) {
      if (n % 20 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, status("hi", n))).toEqual({ ok: true });
    }
    expect(await write(hub, id, status("hi", 51))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(50);
  });

  test("an edit whose claim the database fails gives its slot in the router's minute budget back", async () => {
    const { one, hub, database } = await setup({ statusLimits: { updatesPerMinute: 1 } });
    const id = await marked(one, hub);
    for (const n of [1, 2]) expect(await write(hub, id, status("start", n))).toEqual({ ok: true });
    one.clock.advance(5_000);
    await database.unsafe("CREATE TRIGGER refuse_status_update BEFORE UPDATE ON mark_status BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(await write(hub, id, status("edit", 1))).toEqual({ ok: false, code: "unavailable" });
    await database.unsafe("DROP TRIGGER refuse_status_update");
    expect(await write(hub, id, status("edit", 2))).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
  });

  test("the default limits are 50 posts, 120 reply edits, 10 feedback writes, 10 agent reactions and 10 people mentioned a mark, and 120 edits, a 5 second cooldown, and 30 edits a minute for the router, 12 of them for one person, per status", () => {
    expect(statusLimits).toEqual({ editsPerStatus: 120, editCooldownMs: 5_000, updatesPerMinute: 30, updatesPerPersonPerMinute: 12 });
    expect(writeLimits).toEqual({ perSocket: 5, app: 20, perPersonPerMinute: 20, feedbackPerMark: 10, postsPerMark: 50, editsPerMark: 120, agentReactionsPerMark: 10, mentionsPerMark: 10 });
  });

  test("an opt-out after the status is posted stops its next edit before Slack gets it", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    await database`UPDATE user_settings SET visible_replies = 0`;
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit"))).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });
});

describe("the status table on its own", () => {
  const place: StatusPlace = { ...person, channel: "C0000000001", rootTs: "1700000000.000100", statusKey: statusKey() };
  const open = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const after = () => () => undefined;
    const store = await openStore(databaseFile(), { now: () => time, after, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    return { store, advance: (ms: number) => (time += ms) };
  };

  test("a reservation is taken once, and an edit claim needs a live row under its edit cap and past its cooldown", async () => {
    const { store, advance } = await open();
    expect(await store.reserveStatus(place, "token")).toBe(true);
    expect(await store.reserveStatus(place, "token")).toBe(false);
    expect(await store.claimStatusEdit(place, 2, 5_000)).toBeUndefined();
    await store.postedStatus(place, "token", "1700000001.000200");
    expect(await store.claimStatusEdit(place, 2, 5_000)).toBeUndefined();
    advance(5_000);
    expect((await store.claimStatusEdit(place, 2, 5_000))?.statusTs).toBe("1700000001.000200");
    expect(await store.claimStatusEdit(place, 2, 5_000)).toBeUndefined();
    advance(5_000);
    expect((await store.claimStatusEdit(place, 2, 5_000))?.statusTs).toBe("1700000001.000200");
    advance(5_000);
    expect(await store.claimStatusEdit(place, 2, 5_000)).toBeUndefined();
    expect(await store.statusOf(place)).toMatchObject({ state: "live", edits: 2 });
    expect(await store.statusOf({ ...place, rootTs: "1700000000.000500" })).toBeUndefined();
  });

  test("a posting, ambiguous or deleted row outlives the mark sweep and goes at its 32 days", async () => {
    const { store, advance } = await open();
    const ambiguous = { ...place, statusKey: statusKey(2) };
    const deleted = { ...place, statusKey: statusKey(3) };
    for (const one of [place, ambiguous, deleted]) await store.reserveStatus(one, "token");
    await store.doubtStatus(ambiguous, "token");
    await store.postedStatus(deleted, "token", "1700000001.000200");
    advance(hour);
    await store.deletedStatus(deleted);
    advance(26 * hour);
    await store.sweep();
    expect(await Promise.all([place, ambiguous, deleted].map(async (one) => (await store.statusOf(one))?.state))).toEqual(["posting", "ambiguous", "deleted"]);
    advance(statusLifetimeMs - 27 * hour);
    await store.sweep();
    expect(await Promise.all([place, ambiguous, deleted].map(async (one) => (await store.statusOf(one))?.state))).toEqual([undefined, undefined, "deleted"]);
    advance(hour);
    await store.sweep();
    expect(await store.statusOf(deleted)).toBeUndefined();
    expect(await store.reserveStatus(deleted, "token")).toBe(true);
  });
});

describe("the status write checks the route in the same turn that calls Slack", () => {
  const markId = "mark-1";
  const writer = { ...person, generation: 1 };
  const socket = { send: () => undefined, close: () => undefined };
  const direct = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const lines: string[] = [];
    const counts = createCounts(() => time, (line) => void lines.push(line));
    const databaseUrl = databaseFile();
    const store = await openStore(databaseUrl, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    const database = new SQL(databaseUrl);
    opened.push(database);
    await database`INSERT INTO user_settings (team, user_id, visible_replies, updated_at) VALUES (${person.team}, ${person.user}, 1, 0)`;
    await database`INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at) VALUES (${markId}, ${person.team}, ${person.user}, 'C0000000001', '1700000000.000100', '', 1, ${time}, ${time + day})`;
    const route: { fenced: boolean; fenceAfterCheck: boolean; unreserveFailures: number; onReserve?: "fence" | "fenceAfterCheck"; onClaim?: "fenceAfterCheck" } = { fenced: false, fenceAfterCheck: false, unreserveFailures: 0 };
    const calls: { method: string; fenced: boolean }[] = [];
    const slack: SlackCall = async (method) => {
      calls.push({ method, fenced: route.fenced });
      return { ok: true, body: { ts: "1700000000.000900" } };
    };
    const watched: Store = {
      ...store,
      reserveStatus: (place, token) =>
        store.reserveStatus(place, token).finally(() => {
          route.fenced ||= route.onReserve === "fence";
          route.fenceAfterCheck ||= route.onReserve === "fenceAfterCheck";
        }),
      claimStatusEdit: (place, edits, cooldownMs) => store.claimStatusEdit(place, edits, cooldownMs).finally(() => (route.fenceAfterCheck ||= route.onClaim === "fenceAfterCheck")),
      unreserveStatus: (place, token) => (route.unreserveFailures-- > 0 ? Promise.reject(new Error("refused")) : store.unreserveStatus(place, token)),
    };
    const routes = {
      isActive: () => true,
      isFenced: () => {
        if (route.fenceAfterCheck) queueMicrotask(() => (route.fenced = true));
        return route.fenced;
      },
    };
    const writes = createWrites({ store: watched, slack, counts, routes, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, linkHosts: [], statusLimits, muteKey: muteKeyOf("test-mute-key") });
    const run = (text: string) => new Promise<Written>((resolve) => writes.write(socket, writer, { type: "write", requestId: "request", id: markId, write: { action: "status", statusKey: statusKey(), text } }, resolve));
    const storeFailed = () => {
      counts.writeAllHours();
      return JSON.parse(lines.at(-1) ?? "{}").storeFailed;
    };
    return { run, route, calls, database, storeFailed, advance: (ms: number) => (time += ms) };
  };

  test("writes from a fenced hub are denied without using the person's 20 writes a minute", async () => {
    const { run, route, calls } = await direct();
    route.fenced = true;
    for (let index = 0; index < 25; index += 1) expect(await run("hi")).toEqual({ ok: false, code: "denied" });
    route.fenced = false;
    expect(await run("hi")).toEqual({ ok: true });
    expect(calls).toEqual([{ method: "chat.postMessage", fenced: false }]);
  });

  test("a first post goes to Slack only while the route was live in that same turn", async () => {
    const { run, route, calls } = await direct();
    route.onReserve = "fenceAfterCheck";
    expect(await run("hi")).toEqual({ ok: true });
    expect(calls).toEqual([{ method: "chat.postMessage", fenced: false }]);
  });

  test("an edit goes to Slack only while the route was live in that same turn", async () => {
    const { run, route, calls, advance } = await direct();
    expect(await run("hi")).toEqual({ ok: true });
    advance(5_000);
    route.onClaim = "fenceAfterCheck";
    expect(await run("edit")).toEqual({ ok: true });
    expect(calls).toEqual([
      { method: "chat.postMessage", fenced: false },
      { method: "chat.update", fenced: false },
    ]);
  });

  test("a refused first post whose reservation delete fails once deletes it on the retry and is denied", async () => {
    const { run, route, calls, database, storeFailed } = await direct();
    route.onReserve = "fence";
    route.unreserveFailures = 1;
    expect(await run("hi")).toEqual({ ok: false, code: "denied" });
    expect(calls).toEqual([]);
    expect(await rows(database)).toEqual([]);
    expect(storeFailed()).toBe(1);
  });

  test("a refused first post whose reservation delete fails twice is unavailable and leaves the row posting", async () => {
    const { run, route, calls, database, storeFailed } = await direct();
    route.onReserve = "fence";
    route.unreserveFailures = 2;
    expect(await run("hi")).toEqual({ ok: false, code: "unavailable" });
    expect(calls).toEqual([]);
    expect(await rows(database)).toMatchObject([{ state: "posting" }]);
    expect(storeFailed()).toBe(2);
  });
});

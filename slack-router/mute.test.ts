import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { homeClick, muteClick, reactionAdded } from "./fake-slack.ts";
import { clickDeadlineMs } from "./home.ts";
import { muteKeyOf, readMute, signMute } from "./mute-button.ts";
import { createMuteClicks, muteText, mutedMessageOf } from "./mute.ts";
import type { SlackCall } from "./slack-api.ts";
import { openStore, statusLifetimeMs, type Store, type ThreadPlace } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import type { Written } from "./wire.ts";
import { createWrites, mutedByOwner, statusLimits } from "./writes.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-mute-"));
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
const root = "1700000000.000100";
const place: ThreadPlace = { ...person, channel: "C0000000001", rootTs: root };
const statusTs = "1700000001.000200";
const day = 24 * 60 * 60_000;
const databaseFile = () => `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
const quiet = { unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };
const muteBlock = (value: string) => ({ type: "actions", block_id: "hedge_status_actions", elements: [{ type: "button", action_id: "hedge_mute_thread", value, text: { type: "plain_text", text: "Mute" } }] });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}, consent = true) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub } = await connectPairedHub(one, { ...person, writes: true });
  if (consent) await database`UPDATE user_settings SET visible_replies = 1`;
  return { one, hub, database, key: muteKeyOf(one.credentialKey) };
}

async function marked(one: TestRouter, hub: TestHub, event: { event_id: string } = reactionAdded(person.team, person.user)) {
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

const replyIn = (thread: string, ts = "1700000000.000400") => reactionAdded(person.team, person.user, { event: { type: "app_mention", user: person.user, text: "<@U0000000BOT> here", ts, thread_ts: thread, channel: "C0000000001", event_ts: ts } });

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: answered, ...written } = await hub.nextOf("written");
  expect(answered).toBe(requestId);
  return written;
}

const statusKey = (n = 1) => n.toString(16).padStart(32, "0");
const status = (text: string, n = 1) => ({ action: "status", statusKey: statusKey(n), text });
const posted = (one: TestRouter, index = -1) => {
  const args = one.slackApi.callsOf("chat.postMessage").at(index)?.args ?? {};
  return { ts: statusTs, text: args.text, blocks: JSON.parse(args.blocks ?? "[]") as Record<string, unknown>[] };
};
const logged = (one: TestRouter) => {
  one.stop();
  return one.logs.map((line) => JSON.parse(line) as { writes: Record<string, number> }).reduce<Record<string, number>>((all, hour) => {
    for (const [name, count] of Object.entries(hour.writes)) all[name] = (all[name] ?? 0) + count;
    return all;
  }, {});
};

async function clicked(one: TestRouter, method: string, click: () => Promise<Response>) {
  const held = one.slackApi.holdBot(method);
  const response = await click();
  await held.callArrived;
  held.release();
  return response.status;
}

describe("the signed Mute button value", () => {
  const key = muteKeyOf("a-credential-key-of-enough-length-for-tests");

  test("binds the workspace, the owner, the channel and the thread, stays short, and reads back only with the same key and workspace", () => {
    const value = signMute(key, place);
    expect(value.length).toBeLessThan(200);
    expect(value.startsWith(`${person.user}:C0000000001:${root}:`)).toBe(true);
    expect(readMute(key, team, value)).toEqual(place);
    expect(readMute(key, "T0000000009", value)).toBeUndefined();
    expect(readMute(muteKeyOf("another-credential-key-of-enough-length"), team, value)).toBeUndefined();
  });

  test("refuses a value whose owner, channel, thread or signature was changed, or that is out of shape", () => {
    const value = signMute(key, place);
    const mac = value.split(":").at(-1) ?? "";
    const flipped = `${mac.slice(0, 10)}${mac[10] === "A" ? "B" : "A"}${mac.slice(11)}`;
    for (const forged of [
      `${teammate.user}:C0000000001:${root}:${mac}`,
      `${person.user}:C0000000002:${root}:${mac}`,
      `${person.user}:C0000000001:1700000000.000500:${mac}`,
      `${person.user}:C0000000001:${root}:${flipped}`,
      `${person.user}:C0000000001:${root}:${mac.slice(1)}`,
      `${value}:extra`,
      `${person.user}:X0000000001:${root}:${mac}`,
      `${person.user}:C0000000001:1700000000.1:${mac}`,
      "",
      "x".repeat(2_001),
      7,
      undefined,
    ]) expect(readMute(key, team, forged)).toBeUndefined();
  });
});

describe.each([
  ["SQLite", databaseFile],
  ["memory", () => ":memory:"],
])("the muted_threads table on %s", (_name, urlOf) => {
  const open = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const store = await openStore(urlOf(), { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    return { store, advance: (ms: number) => (time += ms), micros: () => time * 1000 };
  };
  const paired = async (store: Store) => {
    await store.resume(person, 1);
    await store.resume(teammate, 1);
  };

  test("mutes only a paired person's thread, and a click whose action time is not newer changes nothing", async () => {
    const { store } = await open();
    expect(await store.muteThread(place, 100)).toBe("unpaired");
    expect(await store.isMuted(place)).toBe(false);
    await paired(store);
    expect(await store.muteThread(place, 100)).toBe("muted");
    expect(await store.isMuted(place)).toBe(true);
    expect(await store.muteThread(place, 100)).toBe("stale");
    expect(await store.muteThread(place, 50)).toBe("stale");
    expect(await store.isMuted(place)).toBe(true);
  });

  test("an unmute beats every stored click, and only a click newer than the unmute mutes again", async () => {
    const { store, micros, advance } = await open();
    await paired(store);
    const future = micros() + 60_000_000;
    expect(await store.muteThread(place, future)).toBe("muted");
    await store.unmuteThread(place, micros());
    expect(await store.isMuted(place)).toBe(false);
    expect(await store.muteThread(place, future)).toBe("stale");
    expect(await store.isMuted(place)).toBe(false);
    expect(await store.muteThread(place, future + 2)).toBe("muted");
    advance(1_000);
    await store.unmuteThread(place, micros());
    expect(await store.muteThread(place, micros() - 1)).toBe("stale");
    expect(await store.isMuted(place)).toBe(false);
  });

  test("an unmute of a thread that was never muted keeps an older click from muting it later", async () => {
    const { store, micros } = await open();
    await paired(store);
    const before = micros() - 1_000_000;
    await store.unmuteThread(place, micros());
    expect(await store.muteThread(place, before)).toBe("stale");
    expect(await store.isMuted(place)).toBe(false);
  });

  test("keeps each person, channel and thread apart", async () => {
    const { store } = await open();
    await paired(store);
    expect(await store.muteThread(place, 100)).toBe("muted");
    for (const other of [{ ...place, user: teammate.user }, { ...place, channel: "C0000000002" }, { ...place, rootTs: "1700000000.000500" }, { ...place, team: "T0000000009" }]) expect(await store.isMuted(other)).toBe(false);
  });

  test("the hourly sweep deletes a row 32 days after its last change, and keeps a younger one", async () => {
    const { store, advance } = await open();
    await paired(store);
    expect(await store.muteThread(place, 100)).toBe("muted");
    advance(day);
    expect(await store.muteThread({ ...place, rootTs: "1700000000.000500" }, 100)).toBe("muted");
    advance(statusLifetimeMs - day - 1);
    await store.sweep();
    expect(await store.isMuted(place)).toBe(true);
    advance(1);
    await store.sweep();
    expect(await store.isMuted(place)).toBe(false);
    expect(await store.isMuted({ ...place, rootTs: "1700000000.000500" })).toBe(true);
  });
});

describe("the Mute button on the router's messages", () => {
  test("every status post and edit carries the signed button below its footer", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true });
    const value = signMute(key, place);
    expect(posted(one).blocks.map((block) => block.type)).toEqual(["section", "context", "actions"]);
    expect(posted(one).blocks[2]).toEqual(muteBlock(value));
    expect(JSON.parse(one.slackApi.callsOf("chat.update")[0]?.args.blocks ?? "[]")[2]).toEqual(muteBlock(value));
  });

  test("a status in a thread signs the thread's parent, so every mark of the person in that thread shares one mute", async () => {
    const { one, hub, key } = await setup();
    one.slackApi.threadReply("1700000000.000400", root);
    const id = await marked(one, hub, replyIn(root));
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    expect(posted(one).blocks[2]).toEqual(muteBlock(signMute(key, place)));
  });

  test("an ephemeral reply carries the button only when the hub asks for it, keeps its text, and an ephemeral without it sends no blocks", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Working on it" }], muteButton: true })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Plain" }] })).toEqual({ ok: true });
    const [withButton, plain] = one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args);
    const { blocks, ...rest } = withButton ?? {};
    expect(rest).toEqual({ channel: "C0000000001", user: person.user, text: "Working on it", ...quiet });
    expect(JSON.parse(blocks ?? "[]")).toEqual([{ type: "section", text: { type: "mrkdwn", text: "Working on it", verbatim: true } }, muteBlock(signMute(key, place))]);
    expect(plain).toEqual({ channel: "C0000000001", user: person.user, text: "Plain", ...quiet });
  });

  test("a muteButton other than true is invalid", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const muteButton of [false, "true", 1, null]) expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton })).toEqual({ ok: false, code: "invalid" });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
  });

  test("the button is left out while the workspace forbids visible replies or the person opted out, since nothing visible could be muted", async () => {
    for (const [settings, consent] of [[{ allowVisibleReplies: false }, true], [{}, false]] as const) {
      const { one, hub } = await setup(settings, consent);
      const id = await marked(one, hub);
      expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true })).toEqual({ ok: true });
      expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args.blocks).toBeUndefined();
    }
  });

  test("the direct-message fallback keeps the invite hint in its text and section, and the button still names the marked thread", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true })).toEqual({ ok: true });
    const args = one.slackApi.callsOf("chat.postMessage")[0]?.args ?? {};
    const text = "hi\n_Invite Hedge to that channel for in-channel feedback._";
    expect([args.channel, args.text]).toEqual([person.user, text]);
    expect(JSON.parse(args.blocks ?? "[]")).toEqual([{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, muteBlock(signMute(key, place))]);
  });
});

describe("a click on Mute", () => {
  const muted = async () => {
    const ready = await setup();
    const id = await marked(ready.one, ready.hub);
    expect(await write(ready.hub, id, status("working"))).toEqual({ ok: true });
    return { ...ready, id, value: signMute(ready.key, place), message: posted(ready.one) };
  };

  test("by the owner on the status mutes the thread, takes the button off the status, and marks its footer as muted", async () => {
    const { one, hub, id, value, message, database } = await muted();
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    expect(await database`SELECT team, user_id, channel, thread_ts, muted FROM muted_threads`).toEqual([{ team, user_id: person.user, channel: "C0000000001", thread_ts: root, muted: 1 }]);
    const { blocks, text, ...args } = one.slackApi.callsOf("chat.update")[0]?.args ?? {};
    const footer = `${(message.blocks[1]?.elements as { text: string }[])[0]?.text} · Muted`;
    expect(args).toEqual({ channel: "C0000000001", ts: statusTs, link_names: "false", parse: "none" });
    expect(text).toBe(`working\n${footer}`);
    expect(JSON.parse(blocks ?? "[]")).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: "working", verbatim: true } },
      { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ]);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    one.clock.advance(5_000);
    expect(await write(hub, id, status("edit"))).toEqual(mutedByOwner);
    expect(await write(hub, id, status("new key", 2))).toEqual(mutedByOwner);
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual(mutedByOwner);
    expect(await database`SELECT status_key FROM mark_status`).toEqual([{ status_key: statusKey(1) }]);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "unreact", emoji: "eyes" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "still private" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect(one.slackApi.callsOf("reactions.add").map((call) => call.args.name)).toEqual(["eyes"]);
  });

  test("by the owner from an ephemeral reply mutes the thread and confirms it privately in the thread", async () => {
    const { one, hub, id, value } = await muted();
    const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root, ...quiet }]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("by the owner from the direct-message fallback mutes the marked thread and confirms in the direct message", async () => {
    const { one, hub, id, value } = await muted();
    const fromDirectMessage = { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000003.000100", channel_id: "D0000000001", is_ephemeral: false }, message: { type: "message", ts: "1700000003.000100", text: "hi", blocks: [] } };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", fromDirectMessage)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "D0000000001", user: person.user, text: muteText.muted, ...quiet }]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("on a message that is not the thread's live status edits nothing and confirms privately instead", async () => {
    const { one, value, message } = await muted();
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message: { ...message, ts: "1700000009.000100" } })))).toBe(200);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.text)).toEqual([muteText.muted]);
  });

  test("by a teammate changes nothing and tells only the teammate, in the thread, who can mute it", async () => {
    const { one, hub, id, value, message, database } = await muted();
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message })))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: teammate.user, text: muteText.notOwner, thread_ts: root, ...quiet }]);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
  });

  test("a click of one person shares no rate limit with another, and past 20 a minute a person's clicks reach neither the database nor Slack", async () => {
    const { one, value, message } = await muted();
    const held = one.slackApi.holdBot("chat.postEphemeral");
    for (let n = 0; n < 20; n += 1) expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    await held.arrived(20);
    expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    one.clock.advance(60_000);
    expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    await held.arrived(21);
    held.release();
    expect(logged(one)).toMatchObject({ "mute denied": 21, "mute limited": 1, "mute ok": 1 });
  });

  const button = (value: string, actionTs = "1700000002.000100") => ({ type: "button", action_id: "hedge_mute_thread", block_id: "hedge_status_actions", value, action_ts: actionTs });
  test.each([
    ["a Slack Connect member of another workspace", () => ({ user: { id: person.user, team_id: "T0000000009" } })],
    ["an enterprise install", () => ({ is_enterprise_install: true })],
    ["another workspace", () => ({ team: { id: "T0000000009", domain: "other" } })],
    ["a value in another channel than the message", () => ({ channel: { id: "C0000000002", name: "random" } })],
    ["a malformed channel", () => ({ channel: { id: "general" } })],
    ["a malformed action time", (value: string) => ({ actions: [button(value, "soon")] })],
    ["two actions", (value: string) => ({ actions: [button(value), button(value)] })],
  ])("from %s is refused with 400, stores nothing, and asks Slack nothing", async (_case, overridesOf) => {
    const { one, value, database } = await muted();
    const payload = muteClick(team, person.user, value, "1700000002.000100", overridesOf(value));
    expect((await one.slack.interact(payload)).status).toBe(400);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
  });

  test("with a forged or changed value, another button type, or no signature is refused", async () => {
    const { one, key, value, database } = await muted();
    const forged = signMute(muteKeyOf("another-credential-key-of-enough-length"), place);
    const otherOwner = `${teammate.user}${value.slice(person.user.length)}`;
    for (const bad of [forged, otherOwner, `${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`]) expect((await one.slack.interact(muteClick(team, person.user, bad, "1700000002.000100"))).status).toBe(400);
    expect((await one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { actions: [{ type: "static_select", action_id: "hedge_mute_thread", value, action_ts: "1700000002.000100" }] }))).status).toBe(400);
    expect((await one.slack.interactUnsigned(muteClick(team, person.user, signMute(key, place), "1700000002.000100"))).status).toBe(401);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
  });

  test("by a member of the workspace's Enterprise Grid org, named by the org's id, is taken", async () => {
    const { one, hub, id, value } = await muted();
    const enterprise = "E0000000001";
    const grid = { enterprise: { id: enterprise, name: "Grid" }, team: { id: team, domain: "test-team", enterprise_id: enterprise }, user: { id: person.user, team_id: enterprise }, container: { type: "message", is_ephemeral: true }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", grid)))).toBe(200);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("by an owner who is no longer paired stores nothing", async () => {
    const { one, value, database } = await muted();
    await database`UPDATE user_settings SET min_generation = 0`;
    expect((await one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message: undefined }))).status).toBe(200);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    expect(logged(one)).toMatchObject({ "mute denied": 1 });
  });

  test("leaves the App Home button working beside it", async () => {
    const { one } = await muted();
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000002.000100"))).status).toBe(200);
    expect((await one.slack.interact(homeClick(team, person.user, "maybe", "1700000002.000200"))).status).toBe(400);
  });
});

describe("the unmute write", () => {
  const mutedThread = async (settings: Parameters<typeof startTestRouter>[0] = {}) => {
    const ready = await setup(settings);
    const id = await marked(ready.one, ready.hub);
    await ready.database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, action_ts, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, ${1_700_000_002_000_100}, 0)`;
    return { ...ready, id };
  };

  test("turns the owner's thread back on, so visible writes go out again and the next status shows the button again", async () => {
    const { one, hub, id, key } = await mutedThread();
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await write(hub, id, { action: "unmute" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
    expect(await write(hub, id, status("back"))).toEqual({ ok: true });
    expect(posted(one).blocks[2]).toEqual(muteBlock(signMute(key, place)));
    expect(logged(one)).toMatchObject({ "unmute ok": 1, "post denied": 1, "post ok": 1 });
  });

  test("keeps a mute that a late click sent before the unmute from coming back, while a newer click mutes again", async () => {
    const { one, hub, id, key } = await mutedThread();
    expect(await write(hub, id, { action: "unmute" })).toEqual({ ok: true });
    const value = signMute(key, place);
    expect((await one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message: undefined, channel: undefined }))).status).toBe(200);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    const later = `${Math.floor(one.clock.now() / 1000) + 5}.000100`;
    expect((await one.slack.interact(muteClick(team, person.user, value, later, { message: undefined, channel: undefined }))).status).toBe(200);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(logged(one)).toMatchObject({ "mute unchanged": 1, "mute ok": 1 });
  });

  test("needs the workspace switch and the person's opt-in, and unmutes only the mark's own thread", async () => {
    const off = await mutedThread({ allowVisibleReplies: false });
    expect(await write(off.hub, off.id, { action: "unmute" })).toEqual({ ok: false, code: "denied" });
    const { one, hub, id, database } = await mutedThread();
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await write(hub, id, { action: "unmute" })).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const elsewhere = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "C0000000001", ts: "1700000000.000500" }, event_ts: "1700000000.000600" } }));
    expect(await write(hub, elsewhere, { action: "unmute" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await database`SELECT thread_ts, muted FROM muted_threads ORDER BY thread_ts`).toEqual([
      { thread_ts: root, muted: 1 },
      { thread_ts: "1700000000.000500", muted: 0 },
    ]);
  });

  test("is denied to a newer pairing's hub on a mark an older pairing claimed", async () => {
    const { one, id, database } = await mutedThread();
    const newer = await connectPairedHub(one, { ...person, generation: 2, writes: true });
    expect((await newer.hub.nextOf("event")).id).toBe(id);
    expect(await write(newer.hub, id, { action: "unmute" })).toEqual({ ok: false, code: "denied" });
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("counts toward the mark's 10 private feedback writes", async () => {
    const { hub, id } = await mutedThread();
    for (let n = 0; n < 10; n += 1) expect(await write(hub, id, { action: "unmute" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "unmute" })).toEqual({ ok: false, code: "rate_limited" });
  });
});

describe("the mute check fails closed", () => {
  const markId = "mark-1";
  const writer = { ...person, generation: 1 };
  const socket = { send: () => undefined, close: () => undefined };
  const direct = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const counts = createCounts(() => time, () => undefined);
    const databaseUrl = databaseFile();
    const store = await openStore(databaseUrl, { now: () => time, after: () => () => undefined, counts });
    closers.push(store.close);
    const database = new SQL(databaseUrl);
    opened.push(database);
    await database`INSERT INTO user_settings (team, user_id, visible_replies, min_generation, updated_at) VALUES (${person.team}, ${person.user}, 1, 1, 0)`;
    await database`INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at) VALUES (${markId}, ${person.team}, ${person.user}, 'C0000000001', ${root}, '', 1, ${time}, ${time + day})`;
    const failing = { muteCheck: false };
    const calls: string[] = [];
    const slack: SlackCall = async (method) => {
      calls.push(method);
      return { ok: true, body: { ts: statusTs } };
    };
    const watched: Store = { ...store, isMuted: (one) => (failing.muteCheck ? Promise.reject(new Error("refused")) : store.isMuted(one)) };
    const writes = createWrites({ store: watched, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => time, after: () => () => undefined, allowVisibleReplies: true, linkHosts: [], statusLimits, muteKey: muteKeyOf("test-mute-key") });
    const run = (write: Record<string, unknown>) => new Promise<Written>((resolve) => writes.write(socket, writer, { type: "write", requestId: "request", id: markId, write: write as never }, resolve));
    return { run, failing, calls, database, advance: (ms: number) => (time += ms) };
  };

  test("a first status whose mute check fails is unavailable, reaches no Slack call, and removes its reservation", async () => {
    const { run, failing, calls, database } = await direct();
    failing.muteCheck = true;
    expect(await run(status("hi"))).toEqual({ ok: false, code: "unavailable" });
    expect(calls).toEqual([]);
    expect(await database`SELECT * FROM mark_status`).toEqual([]);
  });

  test("an edit, a post and an agent reaction whose mute check fails are unavailable and reach no Slack call", async () => {
    const { run, failing, calls, advance } = await direct();
    expect(await run(status("hi"))).toEqual({ ok: true });
    failing.muteCheck = true;
    advance(5_000);
    expect(await run(status("edit"))).toEqual({ ok: false, code: "unavailable" });
    expect(await run({ action: "post", text: "hi" })).toEqual({ ok: false, code: "unavailable" });
    expect(await run({ action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "unavailable" });
    expect(calls).toEqual(["chat.postMessage"]);
    expect(await run({ action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await run({ action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
  });
});

describe("a click whose database answer is late", () => {
  test("answers 500 after 2.5 seconds, and once the mute commits confirms it to the owner", async () => {
    const timers: { ms: number; run: () => void }[] = [];
    const after = (ms: number, run: () => void) => {
      const timer = { ms, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
    };
    const lines: string[] = [];
    const counts = createCounts(() => 0, (line) => void lines.push(line));
    const store = await openStore(":memory:", { now: () => 0, after, counts });
    closers.push(store.close);
    let commit: (muting: "muted") => void = () => undefined;
    const held: Store = { ...store, muteThread: () => new Promise((resolve) => (commit = resolve)) };
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    let called: () => void = () => undefined;
    const ephemeralSent = new Promise<void>((resolve) => (called = resolve));
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      called();
      return { ok: true, body: {} };
    };
    const key = muteKeyOf("test-mute-key");
    const clicks = createMuteClicks({ team, key, store: held, slack, counts, monotonic: () => 0, after });
    const answer = clicks.click(muteClick(team, person.user, signMute(key, place), "1700000002.000100", { container: { type: "message", is_ephemeral: true }, message: undefined }));
    await Promise.resolve();
    const deadline = timers.find((timer) => timer.ms === clickDeadlineMs);
    expect(deadline).toBeDefined();
    deadline?.run();
    expect((await answer).status).toBe(500);
    expect(calls).toEqual([]);
    commit("muted");
    await ephemeralSent;
    expect(calls).toEqual([{ method: "chat.postEphemeral", args: { channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root, unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" } }]);
    counts.writeAllHours();
    expect(JSON.parse(lines.at(-1) ?? "{}").writes).toEqual({ "mute failed": 1 });
  });
});

describe("the muted status message", () => {
  test("keeps only the section text and the footer, each within its bound, and refuses any other shape", () => {
    const section = { type: "section", text: { type: "mrkdwn", text: "working" } };
    const context = { type: "context", elements: [{ type: "mrkdwn", text: "footer" }] };
    const actions = { type: "actions", elements: [] };
    expect(mutedMessageOf([section, context, actions])?.blocks).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: "working", verbatim: true } },
      { type: "context", elements: [{ type: "mrkdwn", text: "footer · Muted", verbatim: true }] },
    ]);
    expect(mutedMessageOf([section, { ...context, elements: [{ type: "mrkdwn", text: "footer · Muted" }] }])?.text).toBe("working\nfooter · Muted");
    for (const bad of [undefined, [], [section], [context], [{ ...section, text: { type: "plain_text", text: "x" } }, context], [{ ...section, text: { type: "mrkdwn", text: "x".repeat(3_001) } }, context], [section, { ...context, elements: [{ type: "mrkdwn", text: "x".repeat(2_001) }] }], [section, { ...context, elements: [{ type: "mrkdwn", text: "a" }, { type: "mrkdwn", text: "b" }] }]]) expect(mutedMessageOf(bad)).toBeUndefined();
  });
});

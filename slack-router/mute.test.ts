import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { createSlackEvents } from "./events.ts";
import { homeClick, muteClick, reactionAdded, slackSignature } from "./fake-slack.ts";
import { clickDeadlineMs } from "./home.ts";
import { muteActions, muteKeyOf, readMute, signMute, type MuteButton } from "./mute-button.ts";
import { createMuteClicks, muteClickLimits, muteText, mutedMessageOf } from "./mute.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { markLifetimeMs, openStore, statusLifetimeMs, type Store, type ThreadPlace } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import type { Written } from "./wire.ts";
import { createWrites, mutedAgain, mutedByOwner, statusLimits, type QueueStatus } from "./writes.ts";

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
const muteBlock = (value: string) => ({ type: "actions", elements: [{ type: "button", action_id: "hedge_mute_thread", value, text: { type: "plain_text", text: "Mute" } }] });
const hex = (n: number) => n.toString(16).padStart(32, "0");
const unmute = (n = 1) => ({ action: "unmute", unmuteKey: hex(n) });
const flush = async () => {
  for (let n = 0; n < 50; n += 1) await Promise.resolve();
};

const buttonOf = (key: Buffer, epoch = 0, revision?: number, at: ThreadPlace = place): string => signMute(key, { place: at, epoch, ...(revision === undefined ? {} : { revision }) });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}, { consent = true, threadMute = true } = {}) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub, first } = await connectPairedHub(one, { ...person, writes: true, threadMute });
  if (consent) await database`UPDATE user_settings SET visible_replies = 1`;
  return { one, hub, first, database, key: muteKeyOf(one.credentialKey) };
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
const status = (text: string, n = 1, link?: { url: string; label: string }) => ({ action: "status", statusKey: statusKey(n), text, ...(link ? { link } : {}) });
const posted = (one: TestRouter, index = -1) => {
  const args = one.slackApi.callsOf("chat.postMessage").at(index)?.args ?? {};
  return { ts: statusTs, thread_ts: root, text: args.text, blocks: JSON.parse(args.blocks ?? "[]") as Record<string, unknown>[] };
};
const edited = (one: TestRouter, index = -1) => {
  const args = one.slackApi.callsOf("chat.update").at(index)?.args ?? {};
  return { ts: statusTs, thread_ts: root, text: args.text, blocks: JSON.parse(args.blocks ?? "[]") as Record<string, unknown>[] };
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
  const button: MuteButton = { place, epoch: 3, revision: 7 };

  test("binds the workspace, owner, channel, thread, epoch and status revision, stays short, and reads back only with the same key and workspace", () => {
    const value = signMute(key, button);
    expect(value.length).toBeLessThan(200);
    expect(value.startsWith(`${person.user}:C0000000001:${root}:3:7:`)).toBe(true);
    expect(readMute(key, team, value)).toEqual(button);
    expect(readMute(key, "T0000000009", value)).toBeUndefined();
    expect(readMute(muteKeyOf("another-credential-key-of-enough-length"), team, value)).toBeUndefined();
    const ephemeral = signMute(key, { place, epoch: 0 });
    expect(ephemeral.startsWith(`${person.user}:C0000000001:${root}:0:-:`)).toBe(true);
    expect(readMute(key, team, ephemeral)).toEqual({ place, epoch: 0 });
  });

  test("refuses a value whose owner, channel, thread, epoch, revision or signature was changed, or that is out of shape", () => {
    const value = signMute(key, button);
    const mac = value.split(":").at(-1) ?? "";
    const flipped = `${mac.slice(0, 10)}${mac[10] === "A" ? "B" : "A"}${mac.slice(11)}`;
    for (const forged of [
      `${teammate.user}:C0000000001:${root}:3:7:${mac}`,
      `${person.user}:C0000000002:${root}:3:7:${mac}`,
      `${person.user}:C0000000001:1700000000.000500:3:7:${mac}`,
      `${person.user}:C0000000001:${root}:2:7:${mac}`,
      `${person.user}:C0000000001:${root}:4:7:${mac}`,
      `${person.user}:C0000000001:${root}:3:6:${mac}`,
      `${person.user}:C0000000001:${root}:3:-:${mac}`,
      `${person.user}:C0000000001:${root}:03:7:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:${flipped}`,
      `${person.user}:C0000000001:${root}:3:7:${mac.slice(1)}`,
      `${person.user}:C0000000001:${root}:${mac}`,
      `${value}:extra`,
      `${person.user}:X0000000001:${root}:3:7:${mac}`,
      `${person.user}:C0000000001:1700000000.1:3:7:${mac}`,
      `${person.user}:C0000000001:${root}:9999999999999999:7:${mac}`,
      "",
      "x".repeat(2_001),
      7,
      undefined,
    ]) expect(readMute(key, team, forged)).toBeUndefined();
  });

  test("holds an actions block with no fixed block_id, so Slack gives each message revision its own", () => {
    expect(muteActions(key, button)).toEqual(muteBlock(signMute(key, button)));
    expect(Object.keys(muteActions(key, button))).toEqual(["type", "elements"]);
  });
});

describe.each([
  ["SQLite", databaseFile],
  ["memory", () => ":memory:"],
])("the muted_threads table on %s", (_name, urlOf) => {
  const markId = "Ev0000000001";
  const open = async () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const store = await openStore(urlOf(), { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
    closers.push(store.close);
    return { store, advance: (ms: number) => (time += ms) };
  };
  const consented = async (store: Store, channel = "C0000000001", id = markId) => {
    await store.resume(person, 1);
    await store.resume(teammate, 1);
    await store.chooseVisibleReplies(person, true, 1);
    expect(await store.claim(person, 1, id, { channel, ts: root, threadTs: "" })).toBe("inserted");
    return { ...person, generation: 1, id };
  };

  test("mutes only a paired person's thread, and only with a button of the thread's current epoch", async () => {
    const { store } = await open();
    expect(await store.muteThread(place, 0)).toBe("unpaired");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 0 });
    await consented(store);
    expect(await store.muteThread(place, 1)).toBe("stale");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.muteThread(place, 0)).toBe("already");
    expect(await store.muteThread(place, 1)).toBe("stale");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 0 });
  });

  test("an unmute moves the thread to the next epoch, so a button from before it never mutes again and one from after it does", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 1 });
    expect(await store.muteThread(place, 0)).toBe("stale");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 1 });
    expect(await store.muteThread(place, 1)).toBe("muted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 1 });
  });

  test("an unmute sent again with its key changes nothing, so a retry never clears a newer mute, and another key unmutes", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 1 });
    expect(await store.muteThread(place, 1)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("remuted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 1 });
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 2 });
  });

  test("an unmute of a thread that was never muted keeps its epoch, so its first button still mutes", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 0 });
    expect(await store.muteThread(place, 0)).toBe("muted");
  });

  test("an unmute needs, in its own statement, a live mark of the writer's pairing in that channel and the person's opt-in", async () => {
    const { store, advance } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread({ ...writer, id: "Ev0000000009" }, place, hex(1))).toBe("refused");
    expect(await store.unmuteThread({ ...writer, generation: 2 }, place, hex(1))).toBe("refused");
    expect(await store.unmuteThread(writer, { ...place, channel: "C0000000002" }, hex(1))).toBe("refused");
    expect(await store.chooseVisibleReplies(person, false, 2)).toEqual({ visibleReplies: false, actionTs: 2 });
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("refused");
    expect(await store.chooseVisibleReplies(person, true, 3)).toEqual({ visibleReplies: true, actionTs: 3 });
    expect(await store.resume(person, 2)).toBeDefined();
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("refused");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 0 });
    const { store: other, advance: later } = await open();
    const fresh = await consented(other);
    expect(await other.muteThread(place, 0)).toBe("muted");
    later(markLifetimeMs);
    expect(await other.unmuteThread(fresh, place, hex(1))).toBe("refused");
    expect(await other.muteOf(place)).toEqual({ muted: true, epoch: 0 });
    advance(0);
  });

  test("keeps each person, channel and thread apart", async () => {
    const { store } = await open();
    await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    for (const other of [{ ...place, user: teammate.user }, { ...place, channel: "C0000000002" }, { ...place, rootTs: "1700000000.000500" }, { ...place, team: "T0000000009" }]) expect(await store.muteOf(other)).toEqual({ muted: false, epoch: 0 });
  });

  test("the write gate reads the mark, the opt-in and the thread's mute and epoch in one statement", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ visibleReplies: true, muted: false, epoch: 0 });
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ visibleReplies: true, muted: true, epoch: 0 });
    expect(await store.writeMark(person, 1, markId)).toMatchObject({ muted: false, epoch: 0 });
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ muted: false, epoch: 1 });
  });

  test("a muted thread takes no status reservation and no edit, and an edit leaves the count and its time as they were", async () => {
    const { store, advance } = await open();
    const writer = await consented(store);
    const statusPlace = { ...place, statusKey: statusKey() };
    expect(await store.reserveStatus(statusPlace, "token")).toBe(true);
    await store.postedStatus(statusPlace, "token", statusTs);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.reserveStatus({ ...statusPlace, statusKey: statusKey(2) }, "token")).toBe(false);
    expect(await store.statusOf({ ...statusPlace, statusKey: statusKey(2) })).toBeUndefined();
    const before = await store.statusOf(statusPlace);
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, { ...writer })).toBeUndefined();
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000)).toBeUndefined();
    expect(await store.statusOf(statusPlace)).toEqual(before);
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toEqual({ statusTs, edits: 1, epoch: 1 });
    advance(5_000);
    expect(await store.chooseVisibleReplies(person, false, 2)).toBeDefined();
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toBeUndefined();
    expect((await store.statusOf(statusPlace))?.edits).toBe(1);
  });

  test("the clicked status must still be live, at the button's revision, and muted at the button's epoch to lose its button", async () => {
    const { store, advance } = await open();
    const writer = await consented(store);
    const statusPlace = { ...place, statusKey: statusKey() };
    await store.reserveStatus(statusPlace, "token");
    await store.postedStatus(statusPlace, "token", statusTs);
    expect(await store.liveStatusKeyOf(place, statusTs)).toBe(statusKey());
    expect(await store.liveStatusKeyOf(place, "1700000009.000100")).toBeUndefined();
    expect(await store.hasLiveStatus(place)).toBe(true);
    expect(await store.hasLiveStatus({ ...place, rootTs: "1700000000.000500" })).toBe(false);
    expect(await store.strippable(place, statusTs, 0, 0)).toBe(false);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.strippable(place, statusTs, 0, 0)).toBe(true);
    expect(await store.strippable(place, statusTs, 1, 0)).toBe(false);
    expect(await store.strippable(place, statusTs, 0, 1)).toBe(false);
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toEqual({ statusTs, edits: 1, epoch: 1 });
    expect(await store.muteThread(place, 1)).toBe("muted");
    expect(await store.strippable(place, statusTs, 0, 1)).toBe(false);
    expect(await store.strippable(place, statusTs, 1, 1)).toBe(true);
  });

  test("a channel ID change moves the channel's mutes to the new ID, and where both IDs hold the thread it keeps a mute and the higher epoch", async () => {
    const { store, advance } = await open();
    const oldPlace = { ...place, channel: "G0000000001" };
    const other = { ...oldPlace, rootTs: "1700000000.000500" };
    const writer = await consented(store, "C0000000001");
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    expect(await store.muteThread(other, 0)).toBe("muted");
    expect(await store.muteThread({ ...oldPlace, team: "T0000000009" }, 0)).toBe("unpaired");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.muteThread(place, 1)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    advance(1_000);
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001")).toBe(2);
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 2 });
    expect(await store.muteOf(other)).toEqual({ muted: false, epoch: 0 });
    expect(await store.muteOf({ ...other, channel: "C0000000001" })).toEqual({ muted: true, epoch: 0 });
    expect(await store.muteOf(oldPlace)).toEqual({ muted: false, epoch: 0 });
    expect(await store.moveMutedChannel("T0000000009", "C0000000001", "C0000000002")).toBe(0);
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 2 });
  });

  test("the hourly sweep deletes a row 32 days after its last change, and keeps a younger one", async () => {
    const { store, advance } = await open();
    await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    advance(day);
    expect(await store.muteThread({ ...place, rootTs: "1700000000.000500" }, 0)).toBe("muted");
    advance(statusLifetimeMs - day - 1);
    await store.sweep();
    expect((await store.muteOf(place)).muted).toBe(true);
    advance(1);
    await store.sweep();
    expect((await store.muteOf(place)).muted).toBe(false);
    expect((await store.muteOf({ ...place, rootTs: "1700000000.000500" })).muted).toBe(true);
  });
});

describe("the hub's threadMute ability", () => {
  test("a hub that sent writes and threadMute hears threadMute on ready and gets the Mute button on each status", async () => {
    const { one, hub, first, key } = await setup();
    expect(first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, threadMute: true });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    expect(posted(one).blocks[2]).toEqual(muteBlock(buttonOf(key, 0, 0)));
  });

  test("a hub that did not send threadMute hears no threadMute, gets no Mute button, and may send neither muteButton nor unmute, while a mute still holds back its visible writes", async () => {
    const { one, hub, first, database } = await setup({}, { threadMute: false });
    expect(first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true });
    expect(posted(one).blocks.map((block) => block.type)).toEqual(["section", "context"]);
    expect(edited(one).blocks.map((block) => block.type)).toEqual(["section", "context"]);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, id, unmute())).toEqual({ ok: false, code: "invalid" });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, 0)`;
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("a hub that sent threadMute without writes hears neither", async () => {
    const { one } = await setup();
    expect((await connectPairedHub(one, { ...teammate, threadMute: true })).first).toEqual({ type: "ready", claims: true, writes: true });
  });
});

describe("the Mute button on the router's messages", () => {
  test("every status post and edit carries the signed button below its footer, with the thread's epoch and the status's revision", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("third"))).toEqual({ ok: true });
    expect(posted(one).blocks.map((block) => block.type)).toEqual(["section", "context", "actions"]);
    expect(posted(one).blocks[2]).toEqual(muteBlock(buttonOf(key, 0, 0)));
    expect(edited(one, 0).blocks[2]).toEqual(muteBlock(buttonOf(key, 0, 1)));
    expect(edited(one, 1).blocks[2]).toEqual(muteBlock(buttonOf(key, 0, 2)));
  });

  test("a status in a thread signs the thread's parent, so every mark of the person in that thread shares one mute", async () => {
    const { one, hub, key } = await setup();
    one.slackApi.threadReply("1700000000.000400", root);
    const id = await marked(one, hub, replyIn(root));
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    expect(posted(one).blocks[2]).toEqual(muteBlock(buttonOf(key, 0, 0)));
  });

  test("an ephemeral reply carries the button only when the hub asks for it, with no revision, keeps its text, and an ephemeral without it sends no blocks", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Working on it" }], muteButton: true })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Plain" }] })).toEqual({ ok: true });
    const [withButton, plain] = one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args);
    const { blocks, ...rest } = withButton ?? {};
    expect(rest).toEqual({ channel: "C0000000001", user: person.user, text: "Working on it", ...quiet });
    expect(JSON.parse(blocks ?? "[]")).toEqual([{ type: "section", text: { type: "mrkdwn", text: "Working on it", verbatim: true } }, muteBlock(buttonOf(key))]);
    expect(plain).toEqual({ channel: "C0000000001", user: person.user, text: "Plain", ...quiet });
  });

  test("an ephemeral on a thread already muted leaves the button out", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, 0)`;
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args.blocks).toBeUndefined();
  });

  test("a muteButton other than true is invalid", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub);
    for (const muteButton of [false, "true", 1, null]) expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton })).toEqual({ ok: false, code: "invalid" });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
  });

  test("the button is left out while the workspace forbids visible replies or the person opted out, since nothing visible could be muted", async () => {
    for (const [settings, consent] of [[{ allowVisibleReplies: false }, true], [{}, false]] as const) {
      const { one, hub } = await setup(settings, { consent });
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
    expect(JSON.parse(args.blocks ?? "[]")).toEqual([{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, muteBlock(buttonOf(key))]);
  });
});

describe("a click on Mute", () => {
  const muted = async (settings: Parameters<typeof startTestRouter>[0] = {}, link?: { url: string; label: string }) => {
    const ready = await setup(settings);
    const id = await marked(ready.one, ready.hub);
    expect(await write(ready.hub, id, status("working", 1, link))).toEqual({ ok: true });
    return { ...ready, id, value: buttonOf(ready.key, 0, 0), message: posted(ready.one) };
  };
  const strippedOf = (message: { text?: string; blocks: Record<string, unknown>[] }) => `${(message.blocks[1]?.elements as { text: string }[])[0]?.text} · Muted`;

  test("by the owner on the status mutes the thread, takes the button off the status, and marks its footer as muted", async () => {
    const { one, hub, id, value, message, database } = await muted();
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    expect(await database`SELECT team, user_id, channel, thread_ts, muted, epoch FROM muted_threads`).toEqual([{ team, user_id: person.user, channel: "C0000000001", thread_ts: root, muted: 1, epoch: 0 }]);
    const { blocks, text, ...args } = one.slackApi.callsOf("chat.update")[0]?.args ?? {};
    const footer = strippedOf(message);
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

  test("on a status whose footer holds a 2,000 character link still marks the footer as muted", async () => {
    const link = { url: `https://github.com/${"a".repeat(1_950)}`, label: "PR" };
    const { one, value, message } = await muted({}, link);
    const shown = (message.blocks[1]?.elements as { text: string }[])[0]?.text ?? "";
    expect(shown.length).toBeGreaterThan(2_000);
    expect(shown.length + " · Muted".length).toBeLessThanOrEqual(muteClickLimits.footer);
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    const blocks = JSON.parse(one.slackApi.callsOf("chat.update")[0]?.args.blocks ?? "[]") as Record<string, unknown>[];
    expect((blocks[1]?.elements as { text: string }[])[0]?.text).toBe(strippedOf(message));
  });

  test("on an older revision of the status edits nothing, since a newer edit already replaced it, and confirms privately instead", async () => {
    const { one, hub, id, key, value, message } = await muted();
    one.clock.advance(5_000);
    expect(await write(hub, id, status("newer"))).toEqual({ ok: true });
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root, ...quiet }]);
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, 1), "1700000002.000200", { message: edited(one) })))).toBe(200);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
  });

  test("by the owner from an ephemeral reply in a thread mutes the thread and confirms it privately in the thread", async () => {
    const { one, hub, id, key } = await muted();
    const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root, ...quiet }]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("by the owner from an ephemeral reply on a message with no thread yet confirms without a thread, so Slack shows it", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Working on it" }], muteButton: true })).toEqual({ ok: true });
    const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toEqual({ channel: "C0000000001", user: person.user, text: muteText.muted, ...quiet });
  });

  test("by the owner from the direct-message fallback mutes the marked thread and confirms in the direct message", async () => {
    const { one, hub, id, key } = await muted();
    const fromDirectMessage = { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000003.000100", channel_id: "D0000000001", is_ephemeral: false }, message: { type: "message", ts: "1700000003.000100", text: "hi", blocks: [] } };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromDirectMessage)))).toBe(200);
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

  test("by someone Slack does not show as a member of the workspace answers 200, changes nothing and tells nobody", async () => {
    const { one, value, message, database } = await muted();
    const enterprise = "E0000000001";
    for (const overrides of [
      { user: { id: teammate.user, username: "someone" } },
      { user: { id: teammate.user }, is_ext_shared_channel: true },
      { enterprise: { id: enterprise, name: "Grid" }, team: { id: team, domain: "test-team", enterprise_id: enterprise }, user: { id: teammate.user, team_id: enterprise } },
    ]) expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message, ...overrides }))).status).toBe(200);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message, user: { id: teammate.user }, is_ext_shared_channel: false })))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.user)).toEqual([teammate.user]);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    expect(logged(one)).toMatchObject({ "mute denied": 4 });
  });

  test("a click of one person shares no rate limit with another, and past 20 a minute a person's clicks reach neither the database nor Slack", async () => {
    const { one, value, message } = await muted();
    for (let n = 0; n < 20; n += 1) expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { message })))).toBe(200);
    one.clock.advance(60_000);
    expect((await one.slack.interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    expect(logged(one)).toMatchObject({ "mute denied": 21, "mute limited": 1, "mute ok": 1 });
  });

  const button = (value: string, actionTs = "1700000002.000100") => ({ type: "button", action_id: "hedge_mute_thread", block_id: "bM6pA", value, action_ts: actionTs });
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
    const forged = signMute(muteKeyOf("another-credential-key-of-enough-length"), { place, epoch: 0, revision: 0 });
    const otherOwner = `${teammate.user}${value.slice(person.user.length)}`;
    const laterEpoch = value.replace(`:${root}:0:0:`, `:${root}:1:0:`);
    for (const bad of [forged, otherOwner, laterEpoch, `${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`]) expect((await one.slack.interact(muteClick(team, person.user, bad, "1700000002.000100"))).status).toBe(400);
    expect((await one.slack.interact(muteClick(team, person.user, value, "1700000002.000100", { actions: [{ type: "static_select", action_id: "hedge_mute_thread", value, action_ts: "1700000002.000100" }] }))).status).toBe(400);
    expect((await one.slack.interactUnsigned(muteClick(team, person.user, buttonOf(key), "1700000002.000100"))).status).toBe(401);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
  });

  test("by a member of the workspace's Enterprise Grid org, named by the org's id, is taken", async () => {
    const { one, hub, id, key } = await muted();
    const enterprise = "E0000000001";
    const grid = { enterprise: { id: enterprise, name: "Grid" }, team: { id: team, domain: "test-team", enterprise_id: enterprise }, user: { id: person.user, team_id: enterprise }, container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", grid)))).toBe(200);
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

describe("visible writes on a muted thread", () => {
  test("use none of the mark's posts or agent reactions and none of the status's edits or their wait, so after an unmute the full allowance is left", async () => {
    const { one, hub, database, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    const [before] = await database`SELECT edits, updated_at FROM mark_status`;
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000100", { message: posted(one) })))).toBe(200);
    for (let n = 0; n < 6; n += 1) expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    for (let n = 0; n < 11; n += 1) expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual(mutedByOwner);
    one.clock.advance(60_000);
    for (let n = 0; n < 3; n += 1) expect(await write(hub, id, status("edit"))).toEqual(mutedByOwner);
    expect(await database`SELECT edits, updated_at FROM mark_status`).toEqual([before]);
    expect(await write(hub, id, unmute())).toEqual({ ok: true });
    expect(await write(hub, id, status("after"))).toEqual({ ok: true });
    expect((await database`SELECT edits FROM mark_status`)[0]).toEqual({ edits: 1 });
    expect(edited(one).blocks[2]).toEqual(muteBlock(buttonOf(key, 1, 1)));
    for (let n = 0; n < 4; n += 1) expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited" });
    one.clock.advance(60_000);
    for (let n = 0; n < 10; n += 1) expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "rate_limited" });
  });
});

describe("the unmute write", () => {
  const mutedThread = async (settings: Parameters<typeof startTestRouter>[0] = {}) => {
    const ready = await setup(settings);
    const id = await marked(ready.one, ready.hub);
    await ready.database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, ${ready.one.clock.now()})`;
    return { ...ready, id };
  };

  test("turns the owner's thread back on, so visible writes go out again and the next status shows a button of the next epoch", async () => {
    const { one, hub, id, key } = await mutedThread();
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await write(hub, id, unmute())).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
    expect(await write(hub, id, status("back"))).toEqual({ ok: true });
    expect(posted(one).blocks[2]).toEqual(muteBlock(buttonOf(key, 1, 0)));
    expect(logged(one)).toMatchObject({ "unmute ok": 1, "post denied": 1, "post ok": 1 });
  });

  test("needs an unmuteKey of 16 to 64 lowercase hex characters", async () => {
    const { hub, id, database } = await mutedThread();
    for (const unmuteKey of [undefined, "", "a".repeat(15), "a".repeat(65), "A".repeat(32), "g".repeat(32), 7]) expect(await write(hub, id, { action: "unmute", unmuteKey })).toEqual({ ok: false, code: "invalid" });
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("a click on a button from before the unmute leaves the thread on and tells the owner to use the latest status, whatever the router's clock says", async () => {
    const { one, hub, id, key } = await mutedThread();
    expect(await write(hub, id, unmute())).toEqual({ ok: true });
    const fromEphemeral = { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "4000000000.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.stale, thread_ts: root, ...quiet }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 1), "1000000000.000100", fromEphemeral)))).toBe(200);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(logged(one)).toMatchObject({ "mute unchanged": 1, "mute ok": 1 });
  });

  test("sent again with its key after the owner muted again keeps the newer mute, and a new key unmutes", async () => {
    const { one, hub, id, key, database } = await mutedThread();
    expect(await write(hub, id, unmute(1))).toEqual({ ok: true });
    const fromEphemeral = { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 1), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(await write(hub, id, unmute(1))).toEqual(mutedAgain);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 1, epoch: 1 }]);
    expect(await write(hub, id, unmute(2))).toEqual({ ok: true });
    expect(await write(hub, id, unmute(2))).toEqual({ ok: true });
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: 2 }]);
  });

  test("needs the workspace switch and the person's opt-in, and unmutes only the mark's own thread", async () => {
    const off = await mutedThread({ allowVisibleReplies: false });
    expect(await write(off.hub, off.id, unmute())).toEqual({ ok: false, code: "denied" });
    const { one, hub, id, database } = await mutedThread();
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await write(hub, id, unmute())).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    const elsewhere = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "C0000000001", ts: "1700000000.000500" }, event_ts: "1700000000.000600" } }));
    expect(await write(hub, elsewhere, unmute())).toEqual({ ok: true });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await database`SELECT thread_ts, muted FROM muted_threads ORDER BY thread_ts`).toEqual([
      { thread_ts: root, muted: 1 },
      { thread_ts: "1700000000.000500", muted: 0 },
    ]);
  });

  test("is denied to a newer pairing's hub on a mark an older pairing claimed", async () => {
    const { one, id, database } = await mutedThread();
    const newer = await connectPairedHub(one, { ...person, generation: 2, writes: true, threadMute: true });
    expect((await newer.hub.nextOf("event")).id).toBe(id);
    expect(await write(newer.hub, id, unmute())).toEqual({ ok: false, code: "denied" });
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("after the mark's 25 hours, a fresh mark of the owner in the same thread unmutes it", async () => {
    const { one, hub, id } = await mutedThread();
    one.clock.advance(markLifetimeMs);
    expect(await write(hub, id, unmute())).toEqual({ ok: false, code: "denied" });
    const fresh = await marked(one, hub, replyIn(root, "1700000000.000900"));
    expect(await write(hub, fresh, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await write(hub, fresh, unmute())).toEqual({ ok: true });
    expect(await write(hub, fresh, { action: "post", text: "hi" })).toEqual({ ok: true });
  });

  test("counts toward the mark's 10 private feedback writes", async () => {
    const { hub, id } = await mutedThread();
    for (let n = 0; n < 10; n += 1) expect(await write(hub, id, unmute(n + 1))).toEqual({ ok: true });
    expect(await write(hub, id, unmute(11))).toEqual({ ok: false, code: "rate_limited" });
  });
});

const markId = "mark-1";
const writer = { ...person, generation: 1 };
const socket = { send: () => undefined, close: () => undefined };

async function direct({ allowVisibleReplies = true, answers = [] as (SlackAnswer | Promise<SlackAnswer>)[] } = {}) {
  let time = Date.parse("2026-12-05T10:00:00Z");
  let mono = 0;
  const lines: string[] = [];
  const counts = createCounts(() => time, (line) => void lines.push(line));
  const databaseUrl = databaseFile();
  const store = await openStore(databaseUrl, { now: () => time, after: () => () => undefined, counts });
  closers.push(store.close);
  const database = new SQL(databaseUrl);
  opened.push(database);
  await database`INSERT INTO user_settings (team, user_id, visible_replies, min_generation, updated_at) VALUES (${person.team}, ${person.user}, 1, 1, 0)`;
  await database`INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at) VALUES (${markId}, ${person.team}, ${person.user}, 'C0000000001', ${root}, '', 1, ${time}, ${time + day})`;
  const hooks = { gateFails: false, afterFirstRead: undefined as undefined | (() => Promise<unknown>), beforeQueued: undefined as undefined | (() => Promise<unknown>), muteRead: () => undefined as unknown };
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const waiters: { count: number; wake: () => void }[] = [];
  const called = (count: number) => new Promise<void>((wake) => (calls.length >= count ? wake() : waiters.push({ count, wake })));
  const slack: SlackCall = async (method, args) => {
    calls.push({ method, args });
    for (const waiter of waiters.filter((one) => one.count <= calls.length)) waiter.wake();
    return (await answers.shift()) ?? { ok: true, body: { ts: statusTs } };
  };
  const watched: Store = {
    ...store,
    writeMark: async (who, generation, id, rootTs) => {
      if (rootTs && hooks.gateFails) throw new Error("refused");
      const mark = await store.writeMark(who, generation, id, rootTs);
      if (!rootTs && hooks.afterFirstRead) await hooks.afterFirstRead();
      return mark;
    },
    muteOf: async (at) => {
      const mute = await store.muteOf(at);
      hooks.muteRead();
      return mute;
    },
  };
  const key = muteKeyOf("test-mute-key");
  const writes = createWrites({ store: watched, slack, counts, routes: { isActive: () => true, isFenced: () => false }, now: () => time, monotonic: () => mono, after: () => () => undefined, allowVisibleReplies, linkHosts: [], statusLimits, muteKey: key });
  const queueStatus: QueueStatus = async (statusPlace, signal, work) => {
    if (hooks.beforeQueued) await hooks.beforeQueued();
    return writes.queueStatus(statusPlace, signal, work);
  };
  const clicks = createMuteClicks({ team, key, store: watched, slack, counts, monotonic: () => mono, after: () => () => undefined, allowVisibleReplies, queueStatus });
  const run = (action: Record<string, unknown>) => new Promise<Written>((resolve) => writes.write(socket, writer, { type: "write", requestId: "request", id: markId, write: action as never }, resolve, { threadMute: true }));
  const tally = () => {
    counts.writeAllHours();
    return JSON.parse(lines.at(-1) ?? "{}") as { writes: Record<string, number>; slackRateLimited: number };
  };
  return { run, clicks, hooks, calls, called, database, key, tally, advance: (ms: number) => (time += ms), advanceMonotonic: (ms: number) => (mono += ms) };
}

describe("the gate before a visible write", () => {
  test("reads the opt-in, the pairing, the mark and the mute in the statement just before Slack, so an opt-out after the first read stops a post, a status and an agent reaction", async () => {
    const { run, hooks, calls, database } = await direct();
    hooks.afterFirstRead = () => database`UPDATE user_settings SET visible_replies = 0`;
    expect(await run({ action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    expect(await run({ action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    expect(await run(status("hi"))).toEqual({ ok: false, code: "denied" });
    expect(calls).toEqual([]);
    expect(await database`SELECT * FROM mark_status`).toEqual([]);
  });

  test("lets an unmute through only while the opt-in and the pairing still hold when it writes", async () => {
    const { run, hooks, database } = await direct();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, 0)`;
    hooks.afterFirstRead = () => database`UPDATE user_settings SET visible_replies = 0`;
    expect(await run(unmute())).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    hooks.afterFirstRead = () => database`UPDATE user_settings SET min_generation = 2`;
    expect(await run(unmute())).toEqual({ ok: false, code: "denied" });
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 1, epoch: 0 }]);
  });

  test("fails closed: a first status, an edit, a post and an agent reaction whose gate read fails are unavailable, reach no Slack call, and use no allowance", async () => {
    const { run, hooks, calls, database, advance, advanceMonotonic } = await direct();
    hooks.gateFails = true;
    expect(await run(status("hi"))).toEqual({ ok: false, code: "unavailable" });
    expect(await database`SELECT * FROM mark_status`).toEqual([]);
    hooks.gateFails = false;
    expect(await run(status("hi"))).toEqual({ ok: true });
    hooks.gateFails = true;
    advance(5_000);
    expect(await run(status("edit"))).toEqual({ ok: false, code: "unavailable" });
    for (let n = 0; n < 6; n += 1) expect(await run({ action: "post", text: "hi" })).toEqual({ ok: false, code: "unavailable" });
    advanceMonotonic(60_000);
    for (let n = 0; n < 11; n += 1) expect(await run({ action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "unavailable" });
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage"]);
    expect(await run({ action: "react", emoji: "eyes" })).toEqual({ ok: true });
    expect(await run({ action: "ephemeral", parts: [{ text: "hi" }] })).toEqual({ ok: true });
    hooks.gateFails = false;
    expect((await database`SELECT edits FROM mark_status`)[0]).toEqual({ edits: 0 });
    advanceMonotonic(60_000);
    for (let n = 0; n < 4; n += 1) expect(await run({ action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await run({ action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited" });
    advanceMonotonic(60_000);
    for (let n = 0; n < 10; n += 1) expect(await run({ action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
  });
});

describe("the confirmation of a mute", () => {
  const statusAt = async (setup: Awaited<ReturnType<typeof direct>>) => {
    expect(await setup.run(status("working"))).toEqual({ ok: true });
    const args = setup.calls.at(-1)?.args ?? {};
    return { ts: statusTs, thread_ts: root, blocks: args.blocks };
  };

  test("edits no status while the workspace forbids visible replies, but stores the mute and confirms it privately", async () => {
    const setup = await direct({ allowVisibleReplies: false });
    const { clicks, calls, called, database, key } = setup;
    await database`INSERT INTO mark_status (team, user_id, channel, root_ts, status_key, status_ts, state, edits, updated_at, expires_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, ${statusKey()}, ${statusTs}, 'live', 0, 0, ${Number.MAX_SAFE_INTEGER})`;
    const message = { ts: statusTs, thread_ts: root, blocks: [{ type: "section", text: { type: "mrkdwn", text: "working" } }, { type: "context", elements: [{ type: "mrkdwn", text: "footer" }] }] };
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000100", { message }))).status).toBe(200);
    await called(1);
    expect(calls).toEqual([{ method: "chat.postEphemeral", args: { channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root, unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" } }]);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("runs in the status's queue and edits nothing when the thread was unmuted before its turn came", async () => {
    const setup = await direct();
    const { clicks, calls, database, key, hooks } = setup;
    const message = await statusAt(setup);
    let queued: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (queued = resolve));
    let resume: () => void = () => undefined;
    hooks.beforeQueued = () => {
      queued();
      return new Promise<void>((resolve) => (resume = resolve));
    };
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000100", { message }))).status).toBe(200);
    await reached;
    expect(await setup.run(unmute())).toEqual({ ok: true });
    const read = new Promise<void>((resolve) => (hooks.muteRead = resolve));
    resume();
    await read;
    await flush();
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage"]);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: 1 }]);
  });

  test("keeps at most 10 Slack calls of feedback in flight, skips feedback past that, and still stores each mute", async () => {
    const pending: ((answer: SlackAnswer) => void)[] = [];
    const answers = Array.from({ length: 10 }, () => new Promise<SlackAnswer>((resolve) => pending.push(resolve)));
    const { clicks, calls, key } = await direct({ answers });
    for (let n = 0; n < 12; n += 1) expect((await clicks.click(muteClick(team, teammate.user, buttonOf(key), "1700000002.000100"))).status).toBe(200);
    await flush();
    expect(calls).toHaveLength(10);
    pending[0]?.({ ok: true, body: {} });
    await flush();
    expect((await clicks.click(muteClick(team, teammate.user, buttonOf(key), "1700000002.000100"))).status).toBe(200);
    await flush();
    expect(calls).toHaveLength(11);
    for (const resolve of pending) resolve({ ok: true, body: {} });
  });

  test("waits out Slack's Retry-After, held between 1 and 120 seconds, before it sends feedback again", async () => {
    const { clicks, calls, key, advanceMonotonic, tally } = await direct({ answers: [{ ok: false, error: "ratelimited", retryAfter: "7" }, { ok: true, body: {} }, { ok: false, error: "ratelimited", retryAfter: "500" }] });
    const click = async () => {
      expect((await clicks.click(muteClick(team, teammate.user, buttonOf(key), "1700000002.000100"))).status).toBe(200);
      await flush();
      return calls.length;
    };
    expect(await click()).toBe(1);
    advanceMonotonic(6_999);
    expect(await click()).toBe(1);
    advanceMonotonic(1);
    expect(await click()).toBe(2);
    expect(await click()).toBe(3);
    advanceMonotonic(119_999);
    expect(await click()).toBe(3);
    advanceMonotonic(1);
    expect(await click()).toBe(4);
    expect(tally().slackRateLimited).toBe(2);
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
    const held: Store = { ...store, muteThread: () => new Promise((resolve) => (commit = resolve)), muteOf: async () => ({ muted: true, epoch: 0 }) };
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    let called: () => void = () => undefined;
    const ephemeralSent = new Promise<void>((resolve) => (called = resolve));
    const slack: SlackCall = async (method, args) => {
      calls.push({ method, args });
      called();
      return { ok: true, body: {} };
    };
    const key = muteKeyOf("test-mute-key");
    const clicks = createMuteClicks({ team, key, store: held, slack, counts, monotonic: () => 0, after, allowVisibleReplies: true, queueStatus: (_place, _signal, work) => work() });
    const answer = clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000100", { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined }));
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

describe("a channel ID change from Slack", () => {
  const signingSecret = "test-signing-secret";
  const received = (now: number) => {
    const moved: [string, string, string][] = [];
    const events = createSlackEvents({ signingSecret, team, now: () => now, monotonic: () => 0, counts: createCounts(() => 0, () => undefined), routes: { deliver: () => true }, home: { opened: () => undefined, mentioned: () => undefined }, channelMoved: (...args) => void moved.push(args) });
    let n = 0;
    const send = (event: Record<string, unknown>, envelope: Record<string, unknown> = {}) => {
      const body = JSON.stringify({ type: "event_callback", team_id: team, event_id: `Ev${(n += 1)}`, event, ...envelope });
      const timestamp = Math.floor(now / 1000);
      return events.fetch(new Request("http://router.test/slack/events", { method: "POST", headers: { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) }, body }));
    };
    return { moved, send };
  };

  test("moves the workspace's mutes from the old ID to the new one, and ignores a change of another workspace or of a malformed or unchanged ID", async () => {
    const { moved, send } = received(Date.parse("2026-12-05T10:00:00Z"));
    const changed = (from: unknown, to: unknown) => ({ type: "channel_id_changed", old_channel_id: from, new_channel_id: to, event_ts: "1700000000.000100" });
    expect((await send(changed("G0000000001", "C0000000001"))).status).toBe(200);
    for (const [event, envelope] of [
      [changed("G0000000002", "C0000000002"), { team_id: "T0000000009" }],
      [changed("D0000000001", "C0000000003"), {}],
      [changed("G0000000003", "general"), {}],
      [changed("C0000000004", "C0000000004"), {}],
      [changed(undefined, "C0000000005"), {}],
      [{ ...changed("G0000000006", "C0000000006"), team: "T0000000009" }, {}],
    ] as const) expect((await send(event, envelope)).status).toBe(200);
    expect(moved).toEqual([[team, "G0000000001", "C0000000001"]]);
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
    expect(mutedMessageOf([section, { ...context, elements: [{ type: "mrkdwn", text: "x".repeat(2_600) }] }])).toBeDefined();
    for (const bad of [undefined, [], [section], [context], [{ ...section, text: { type: "plain_text", text: "x" } }, context], [{ ...section, text: { type: "mrkdwn", text: "x".repeat(3_001) } }, context], [section, { ...context, elements: [{ type: "mrkdwn", text: "x".repeat(2_601) }] }], [section, { ...context, elements: [{ type: "mrkdwn", text: "a" }, { type: "mrkdwn", text: "b" }] }]]) expect(mutedMessageOf(bad)).toBeUndefined();
  });
});

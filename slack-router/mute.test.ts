import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { eventOrderOf } from "./events.ts";
import { channelIdChanged, homeClick, muteClick, reactionAdded } from "./fake-slack.ts";
import { clickDeadlineMs } from "./home.ts";
import { messageMenuAccessory, statusBlockId } from "./message-menu.ts";
import { issuedAtOf, muteActions, muteKeyOf, readMute, signMute, unmuteKeyOf, type MuteButton } from "./mute-button.ts";
import { createMuteClicks, muteButtonLifetimeMs, muteClickLimits, muteText, mutedMessageOf, unmuteText } from "./mute.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { markLifetimeMs, openStore, revokePerson, statusLifetimeMs, type Store, type ThreadPlace } from "./store.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import type { Written } from "./wire.ts";
import { createWrites, movedChannelsLimit, mutedAgain, mutedByOwner, statusLimits, unmuteUnknown, writeBudgetMs, type QueueStatus } from "./writes.ts";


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

const start = Date.parse("2026-12-05T10:00:00Z");
const issued = issuedAtOf(start);
const buttonOf = (key: Buffer, epoch = 0, revision?: number, at: ThreadPlace = place, issuedAt = issued): string => signMute(key, { place: at, epoch, ...(revision === undefined ? {} : { revision }), issuedAt });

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
  const button: MuteButton = { place, epoch: 3, revision: 7, issuedAt: issued };

  test("binds the workspace, owner, channel, thread, epoch and status revision, stays short, and reads back only with the same key and workspace", () => {
    const value = signMute(key, button);
    expect(value.length).toBeLessThan(200);
    expect(value.startsWith(`${person.user}:C0000000001:${root}:3:7:${issued}:`)).toBe(true);
    expect(readMute(key, team, value)).toEqual(button);
    expect(readMute(key, "T0000000009", value)).toBeUndefined();
    expect(readMute(muteKeyOf("another-credential-key-of-enough-length"), team, value)).toBeUndefined();
    const ephemeral = signMute(key, { place, epoch: 0, issuedAt: issued });
    expect(ephemeral.startsWith(`${person.user}:C0000000001:${root}:0:-:${issued}:`)).toBe(true);
    expect(readMute(key, team, ephemeral)).toEqual({ place, epoch: 0, issuedAt: issued });
  });

  test("refuses a value whose owner, channel, thread, epoch, revision, issue time or signature was changed, or that is out of shape", () => {
    const value = signMute(key, button);
    const mac = value.split(":").at(-1) ?? "";
    const flipped = `${mac.slice(0, 10)}${mac[10] === "A" ? "B" : "A"}${mac.slice(11)}`;
    for (const forged of [
      `${teammate.user}:C0000000001:${root}:3:7:${issued}:${mac}`,
      `${person.user}:C0000000002:${root}:3:7:${issued}:${mac}`,
      `${person.user}:C0000000001:1700000000.000500:3:7:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:2:7:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:4:7:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:3:6:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:3:-:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:03:7:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:${issued}:${flipped}`,
      `${person.user}:C0000000001:${root}:3:7:${issued}:${mac.slice(1)}`,
      `${person.user}:C0000000001:${root}:${mac}`,
      `${value}:extra`,
      `${person.user}:C0000000001:${root}:3:7:${issued + 1}:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:${issued - 1}:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:-${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:0${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:3:7:${mac}`,
      `${person.user}:X0000000001:${root}:3:7:${issued}:${mac}`,
      `${person.user}:C0000000001:1700000000.1:3:7:${issued}:${mac}`,
      `${person.user}:C0000000001:${root}:9999999999999999:7:${issued}:${mac}`,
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
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.muteThread(place, 0)).toBe("stale");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
  });

  test("an unmute sent again with its key changes nothing, so a retry never clears a newer mute, and another key unmutes", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("remuted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start + 1 });
  });

  test("keeps every unmuteKey, so a late retry of an older key after a newer unmute and a new mute never clears that mute", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("remuted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("remuted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start });
  });

  test("checks the mark, the pairing and the opt-in on a retried key too, and records a key on a thread that is not muted, so its late retry never clears a later mute", async () => {
    const { store } = await open();
    const writer = await consented(store);
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("remuted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    expect(await store.chooseVisibleReplies(person, false, 2)).toBeDefined();
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("refused");
    expect(await store.unmuteThread({ ...writer, id: "Ev0000000009" }, place, hex(2))).toBe("refused");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
  });

  test("keeps every unmuteKey across a channel ID change", async () => {
    const { store } = await open();
    const oldPlace = { ...place, channel: "G0000000001" };
    const writer = await consented(store, "G0000000001");
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, oldPlace, hex(1))).toBe("unmuted");
    expect(await store.muteThread(oldPlace, start)).toBe("muted");
    expect(await store.unmuteThread(writer, oldPlace, hex(2))).toBe("unmuted");
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await store.muteThread(place, start + 1)).toBe("muted");
    expect(await store.unmuteThread(writer, oldPlace, hex(1))).toBe("remuted");
    expect(await store.unmuteThread(writer, oldPlace, hex(2))).toBe("remuted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start + 1 });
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
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ muted: false, epoch: start });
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
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toMatchObject({ statusTs, edits: 1, epoch: start + 5_000 });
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
    expect(await store.liveStatusKeyOf(place, statusTs)).toEqual({ statusKey: statusKey(), muteChannel: "C0000000001", channel: "C0000000001" });
    expect(await store.liveStatusKeyOf(place, "1700000009.000100")).toBeUndefined();
    expect(await store.hasLiveStatus(place)).toBe(true);
    expect(await store.hasLiveStatus({ ...place, rootTs: "1700000000.000500" })).toBe(false);
    expect(await store.statusShows(place, statusTs, 0, { muted: true, epoch: 0 })).toBe(false);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.statusShows(place, statusTs, 0, { muted: true, epoch: 0 })).toBe(true);
    expect(await store.statusShows(place, statusTs, 1, { muted: true, epoch: 0 })).toBe(false);
    expect(await store.statusShows(place, statusTs, 0, { muted: true, epoch: 1 })).toBe(false);
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    advance(5_000);
    expect(await store.claimStatusEdit(statusPlace, 30, 5_000, writer)).toMatchObject({ statusTs, edits: 1, epoch: start });
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.statusShows(place, statusTs, 0, { muted: true, epoch: start })).toBe(false);
    expect(await store.statusShows(place, statusTs, 1, { muted: true, epoch: start })).toBe(true);
    expect(await store.chooseVisibleReplies(person, false, 2)).toBeDefined();
    expect(await store.statusShows(place, statusTs, 1, { muted: true, epoch: start })).toBe(false);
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
    expect(await store.muteThread(place, start)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
    advance(1_000);
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 2, to: "C0000000001" });
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start + 1 });
    expect(await store.muteOf({ ...other, channel: "C0000000001" })).toEqual({ muted: true, epoch: 0 });
    expect(await store.muteOf(oldPlace)).toEqual({ muted: true, epoch: start + 1 });
    expect(await store.muteOf(other)).toEqual({ muted: true, epoch: 0 });
    expect(await store.moveMutedChannel("T0000000009", "C0000000001", "C0000000002", 100)).toEqual({ moved: 0, to: "C0000000002" });
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start + 1 });
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 0, to: "C0000000001" });
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: start + 1 });
  });

  test("after a channel ID change, a mark, a status and a button on the old ID read and write the mute of the new ID", async () => {
    const { store } = await open();
    const oldPlace = { ...place, channel: "G0000000001" };
    const writer = await consented(store, "G0000000001");
    const statusPlace = { ...oldPlace, statusKey: statusKey() };
    expect(await store.reserveStatus(statusPlace, "token")).toBe(true);
    await store.postedStatus(statusPlace, "token", statusTs);
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 0, to: "C0000000001" });
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ channel: "G0000000001", muteChannel: "C0000000001", muted: false });
    expect(await store.muteThread(oldPlace, 0)).toBe("muted");
    expect(await store.muteOf(place)).toEqual({ muted: true, epoch: 0 });
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ muted: true, epoch: 0 });
    expect(await store.reserveStatus({ ...statusPlace, statusKey: statusKey(2) }, "token")).toBe(false);
    expect(await store.liveStatusKeyOf(oldPlace, statusTs)).toEqual({ statusKey: statusKey(), muteChannel: "C0000000001", channel: "G0000000001" });
    expect(await store.statusShows(oldPlace, statusTs, 0, { muted: true, epoch: 0 })).toBe(true);
    expect(await store.unmuteThread(writer, oldPlace, hex(1))).toBe("unmuted");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start });
    expect(await store.claimStatusEdit(statusPlace, 30, 0, writer)).toMatchObject({ statusTs, edits: 1, epoch: start });
  });

  test("a chained change G1 to C1 to C2 points every old ID straight at the newest, and a change back to an old ID drops its alias", async () => {
    const { store } = await open();
    const writer = await consented(store, "G0000000001");
    const at = (channel: string) => ({ ...place, channel });
    expect(await store.muteThread(at("G0000000001"), 0)).toBe("muted");
    expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await store.moveMutedChannel(team, "C0000000001", "C0000000002", 200)).toEqual({ moved: 1, to: "C0000000002" });
    for (const channel of ["G0000000001", "C0000000001", "C0000000002"]) expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ muteChannel: "C0000000002", muted: true });
    expect(await store.unmuteThread(writer, at("G0000000001"), hex(1))).toBe("unmuted");
    expect(await store.muteOf(at("C0000000002"))).toEqual({ muted: false, epoch: start });
    expect(await store.moveMutedChannel(team, "C0000000002", "C0000000001", 300)).toEqual({ moved: 1, to: "C0000000001" });
    expect(await store.writeMark(person, 1, markId, root)).toMatchObject({ muteChannel: "C0000000001", epoch: start });
    expect(await store.muteThread(at("C0000000002"), start)).toBe("muted");
    expect(await store.muteOf(at("C0000000001"))).toEqual({ muted: true, epoch: start });
  });

  test("an unmute moves the epoch to at least its own time, so after the sweep deleted the row a new mute and unmute never give back an epoch a 31 day old button still carries", async () => {
    const { store, advance } = await open();
    const writer = await consented(store);
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
    const carried = (await store.muteOf(place)).epoch;
    expect(carried).toBe(start);
    advance(32 * day);
    await store.sweep();
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: 0 });
    advance(3 * day);
    const later = await consented(store, "C0000000001", "Ev0000000002");
    expect(await store.muteThread(place, 0)).toBe("muted");
    expect(await store.unmuteThread(later, place, hex(2))).toBe("unmuted");
    expect((await store.muteOf(place)).epoch).toBe(start + 35 * day);
    expect(await store.muteThread(place, carried)).toBe("stale");
    expect(await store.muteOf(place)).toEqual({ muted: false, epoch: start + 35 * day });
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

test("the hourly sweep deletes an unmuteKey and a channel alias 32 days after they were written, and keeps younger ones", async () => {
  let time = Date.parse("2026-12-05T10:00:00Z");
  const url = databaseFile();
  const store = await openStore(url, { now: () => time, after: () => () => undefined, counts: createCounts(() => time, () => undefined) });
  closers.push(store.close);
  const database = new SQL(url);
  opened.push(database);
  await store.resume(person, 1);
  await store.chooseVisibleReplies(person, true, 1);
  expect(await store.claim(person, 1, "Ev0000000001", { channel: "C0000000001", ts: root, threadTs: "" })).toBe("inserted");
  const writer = { ...person, generation: 1, id: "Ev0000000001" };
  expect(await store.unmuteThread(writer, place, hex(1))).toBe("unmuted");
  expect(await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).toEqual({ moved: 0, to: "C0000000001" });
  time += day;
  expect(await store.unmuteThread(writer, place, hex(2))).toBe("unmuted");
  expect(await store.moveMutedChannel(team, "G0000000002", "C0000000001", 200)).toEqual({ moved: 0, to: "C0000000001" });
  time += statusLifetimeMs - day - 1;
  await store.sweep();
  expect(await database`SELECT unmute_key FROM unmute_keys ORDER BY unmute_key`).toEqual([{ unmute_key: hex(1) }, { unmute_key: hex(2) }]);
  expect(await database`SELECT old_channel FROM channel_aliases ORDER BY old_channel`).toEqual([{ old_channel: "G0000000001" }, { old_channel: "G0000000002" }]);
  time += 1;
  await store.sweep();
  expect(await database`SELECT unmute_key FROM unmute_keys`).toEqual([{ unmute_key: hex(2) }]);
  expect(await database`SELECT old_channel FROM channel_aliases`).toEqual([{ old_channel: "G0000000002" }]);
});

describe("channel ID changes that Slack sends late or again", () => {
  const G1 = "G0000000001";
  const C1 = "C0000000001";
  const C2 = "C0000000002";
  const movedStore = async () => {
    const url = databaseFile();
    const store = await openStore(url, { now: () => start, after: () => () => undefined, counts: createCounts(() => start, () => undefined) });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    await store.resume(person, 1);
    const at = (channel: string) => ({ ...place, channel });
    expect(await store.muteThread(at(G1), 0)).toBe("muted");
    const aliases = async () => {
      const rows = (await database`SELECT old_channel, new_channel, event_order FROM channel_aliases ORDER BY old_channel`) as { old_channel: string; new_channel: string; event_order: unknown }[];
      const pairs = rows.map((row) => [row.old_channel, row.new_channel, Number(row.event_order)] as const);
      for (const [from, to] of pairs) {
        expect(from).not.toBe(to);
        expect(pairs.some(([other]) => other === to)).toBe(false);
      }
      return pairs;
    };
    const rowsAt = async () => ((await database`SELECT channel FROM muted_threads ORDER BY channel`) as { channel: string }[]).map((row) => row.channel);
    return { store, at, aliases, rowsAt };
  };

  test("a retry of G1 to C1 after C1 to C2 changes nothing, and both old IDs keep pointing at C2", async () => {
    const { store, at, aliases, rowsAt } = await movedStore();
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 1, to: C1 });
    expect(await store.moveMutedChannel(team, C1, C2, 200)).toEqual({ moved: 1, to: C2 });
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 0, to: C2 });
    expect(await aliases()).toEqual([[C1, C2, 200], [G1, C2, 200]]);
    expect(await rowsAt()).toEqual([C2]);
    for (const channel of [G1, C1, C2]) expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
  });

  test("a G1 to C1 that arrives after C1 to C2 moves G1's rows straight to C2 and keeps C1 to C2", async () => {
    const { store, at, aliases, rowsAt } = await movedStore();
    expect(await store.moveMutedChannel(team, C1, C2, 200)).toEqual({ moved: 0, to: C2 });
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 1, to: C2 });
    expect(await aliases()).toEqual([[C1, C2, 200], [G1, C2, 200]]);
    expect(await rowsAt()).toEqual([C2]);
    for (const channel of [G1, C1, C2]) expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 0, to: C2 });
    expect(await aliases()).toEqual([[C1, C2, 200], [G1, C2, 200]]);
  });

  test("all delivery orders of a 3-step cycle back to A followed by A to D preserve the mute under D", async () => {
    const steps: Array<[string, string, number]> = [
      ["G0000000001", "C0000000001", 100],
      ["C0000000001", "C0000000002", 200],
      ["C0000000002", "G0000000001", 300],
    ];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const order of orders) {
      const { store, at, rowsAt } = await movedStore();
      for (const index of order) {
        const [from, to, ts] = steps[index]!;
        await store.moveMutedChannel(team, from, to, ts);
      }
      await store.moveMutedChannel(team, "G0000000001", "C0000000003", 400);
      expect(await rowsAt()).toEqual(["C0000000003"]);
      for (const channel of ["G0000000001", "C0000000001", "C0000000002", "C0000000003"]) {
        expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
      }
    }
  });

  test("a later change back C2 to C1 moves the rows to C1 with no loop, and stale copies of the older changes then change nothing", async () => {
    const { store, at, aliases, rowsAt } = await movedStore();
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 1, to: C1 });
    expect(await store.moveMutedChannel(team, C1, C2, 200)).toEqual({ moved: 1, to: C2 });
    expect(await store.moveMutedChannel(team, C2, C1, 300)).toEqual({ moved: 1, to: C1 });
    expect(await aliases()).toEqual([[C2, C1, 300], [G1, C1, 300]]);
    expect(await rowsAt()).toEqual([C1]);
    expect(await store.moveMutedChannel(team, C1, C2, 200)).toEqual({ moved: 0, to: C1 });
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 0, to: C1 });
    expect(await store.moveMutedChannel(team, C1, C1, 400)).toEqual({ moved: 0, to: C1 });
    expect(await aliases()).toEqual([[C2, C1, 300], [G1, C1, 300]]);
    expect(await rowsAt()).toEqual([C1]);
    for (const channel of [G1, C1, C2]) expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
  });

  test("same-second chained moves A to B then B to C both advance to C", async () => {
    const { store, at, aliases, rowsAt } = await movedStore();
    expect(await store.moveMutedChannel(team, G1, C1, 100)).toEqual({ moved: 1, to: C1 });
    expect(await store.moveMutedChannel(team, C1, C2, 100)).toEqual({ moved: 1, to: C2 });
    expect(await aliases()).toEqual([[C1, C2, 100], [G1, C2, 100]]);
    expect(await rowsAt()).toEqual([C2]);
    for (const channel of [G1, C1, C2]) expect(await store.muteOf(at(channel))).toEqual({ muted: true, epoch: 0 });
  });

  test("the alias table refuses a channel that points at itself", async () => {
    const url = databaseFile();
    const store = await openStore(url, { now: () => start, after: () => () => undefined, counts: createCounts(() => start, () => undefined) });
    closers.push(store.close);
    const database = new SQL(url);
    opened.push(database);
    expect(database`INSERT INTO channel_aliases (team, old_channel, new_channel, event_order, updated_at) VALUES (${team}, ${C1}, ${C1}, 1, 0)`).rejects.toThrow();
  });
});

describe("the hub's threadMute ability", () => {
  test("a hub that sent writes and threadMute hears threadMute on ready and gets the Mute button on each status", async () => {
    const { one, hub, first, key } = await setup();
    expect(first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, threadMute: true });
    const id = await marked(one, hub);
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    expect(posted(one).blocks[0]).toMatchObject({ block_id: statusBlockId(0), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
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
    expect(posted(one).blocks.map((block) => block.type)).toEqual(["section", "context"]);
    expect(posted(one).blocks[0]).toMatchObject({ block_id: statusBlockId(0), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(edited(one, 0).blocks[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(edited(one, 1).blocks[0]).toMatchObject({ block_id: statusBlockId(2), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
  });

  test("a status in a thread signs the thread's parent, so every mark of the person in that thread shares one mute", async () => {
    const { one, hub, key } = await setup();
    one.slackApi.threadReply("1700000000.000400", root);
    const id = await marked(one, hub, replyIn(root));
    expect(await write(hub, id, status("hi"))).toEqual({ ok: true });
    expect(posted(one).blocks[0]).toMatchObject({ block_id: statusBlockId(0), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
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
      { type: "section", expand: true, text: { type: "mrkdwn", text: "working", verbatim: true }, accessory: expect.objectContaining({ type: "button", action_id: "hedge_unmute_thread", text: { type: "plain_text", text: "Unmute" } }) },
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
    const link = { url: `https://github.com/o/r/pull/1/${"a".repeat(1_938)}`, label: "PR" };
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
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.muted, blocks: expect.any(String), thread_ts: root, ...quiet }]);
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, 1), "1700000002.000200", { message: edited(one) })))).toBe(200);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
  });

  test("by the owner from an ephemeral reply in a thread mutes the thread and confirms it privately in the thread", async () => {
    const { one, hub, id, key } = await muted();
    const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: muteText.muted, blocks: expect.any(String), thread_ts: root, ...quiet }]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("by the owner from an ephemeral reply on a message with no thread yet confirms without a thread, so Slack shows it", async () => {
    const { one, hub, key } = await setup();
    const id = await marked(one, hub);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Working on it" }], muteButton: true })).toEqual({ ok: true });
    const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toEqual({ channel: "C0000000001", user: person.user, text: muteText.muted, blocks: expect.any(String), ...quiet });
  });

  test("by the owner from the direct-message fallback mutes the marked thread and confirms in the direct message", async () => {
    const { one, hub, id, key } = await muted();
    const fromDirectMessage = { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000003.000100", channel_id: "D0000000001", is_ephemeral: false }, message: { type: "message", ts: "1700000003.000100", text: "hi", blocks: [] } };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromDirectMessage)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "D0000000001", user: person.user, text: muteText.muted, blocks: expect.any(String), ...quiet }]);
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
    for (let n = 0; n < 20; n += 1) expect((await one.slack.secondsLater(n).interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
    expect((await one.slack.secondsLater(20).interact(muteClick(team, teammate.user, value, "1700000002.000100", { message }))).status).toBe(200);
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
    const forged = signMute(muteKeyOf("another-credential-key-of-enough-length"), { place, epoch: 0, revision: 0, issuedAt: issued });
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
    expect(await revokePerson(database, person, one.clock.now())).toBe(true);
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
    expect(edited(one).blocks[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    for (let n = 0; n < 49; n += 1) {
      if (n % 15 === 0) one.clock.advance(60_000);
      expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    }
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
    one.clock.advance(60_000);
    for (let n = 0; n < 10; n += 1) expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
    expect(await write(hub, id, { action: "agent-react", emoji: "rocket" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 agent reactions per Slack mark" });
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
    expect(posted(one).blocks[0]).toMatchObject({ block_id: statusBlockId(0), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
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
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, start), "1000000000.000100", fromEphemeral)))).toBe(200);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(logged(one)).toMatchObject({ "mute unchanged": 1, "mute ok": 1 });
  });

  test("sent again with its key after the owner muted again keeps the newer mute, and a new key unmutes", async () => {
    const { one, hub, id, key, database } = await mutedThread();
    expect(await write(hub, id, unmute(1))).toEqual({ ok: true });
    const fromEphemeral = { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, start), "1700000002.000100", fromEphemeral)))).toBe(200);
    expect(await write(hub, id, unmute(1))).toEqual(mutedAgain);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 1, epoch: start }]);
    expect(await write(hub, id, unmute(2))).toEqual({ ok: true });
    expect(await write(hub, id, unmute(2))).toEqual({ ok: true });
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start + 1 }]);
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
    expect(await database`SELECT thread_ts, muted FROM muted_threads ORDER BY thread_ts`).toEqual([{ thread_ts: root, muted: 1 }]);
    expect(await database`SELECT thread_ts FROM unmute_keys`).toEqual([{ thread_ts: "1700000000.000500" }]);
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
    expect(await write(hub, id, unmute(11))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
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
  const hooks = {
    gateFails: false,
    fenced: false,
    unmuteLost: false,
    reads: [] as string[],
    afterFirstRead: undefined as undefined | (() => Promise<unknown>),
    afterGate: undefined as undefined | (() => Promise<unknown>),
    afterClaim: undefined as undefined | (() => Promise<unknown>),
    beforeQueued: undefined as undefined | (() => Promise<unknown>),
    muteRead: () => undefined as unknown,
  };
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
      if (rootTs && hooks.afterGate) await hooks.afterGate();
      return mark;
    },
    claimStatusEdit: async (...args) => {
      const claimed = await store.claimStatusEdit(...args);
      if (hooks.afterClaim) await hooks.afterClaim();
      return claimed;
    },
    unmuteThread: async (...args) => {
      hooks.reads.push("unmuteThread");
      const unmuted = await store.unmuteThread(...args);
      if (hooks.unmuteLost) throw new Error("the connection closed before the answer");
      return unmuted;
    },
    liveStatusKeyOf: (...args) => {
      hooks.reads.push("liveStatusKeyOf");
      return store.liveStatusKeyOf(...args);
    },
    statusShows: (...args) => {
      hooks.reads.push("statusShows");
      return store.statusShows(...args);
    },
    muteOf: async (at) => {
      hooks.reads.push("muteOf");
      const mute = await store.muteOf(at);
      hooks.muteRead();
      return mute;
    },
  };
  const key = muteKeyOf("test-mute-key");
  const writes = createWrites({ store: watched, slack, counts, routes: { isActive: () => true, isFenced: () => hooks.fenced }, now: () => time, monotonic: () => mono, after: () => () => undefined, allowVisibleReplies, linkHosts: [], statusLimits, muteKey: key });
  const queueStatus: QueueStatus = async (statusPlace, signal, work) => {
    if (hooks.beforeQueued) await hooks.beforeQueued();
    return writes.queueStatus(statusPlace, signal, work);
  };
  const clicks = createMuteClicks({ team, key, store: watched, slack, counts, now: () => time, monotonic: () => mono, after: () => () => undefined, allowVisibleReplies, queueStatus });
  const run = (action: Record<string, unknown>) => new Promise<Written>((resolve) => writes.write(socket, writer, { type: "write", requestId: "request", id: markId, write: action as never }, resolve, { threadMute: true }));
  const tally = () => {
    counts.writeAllHours();
    return JSON.parse(lines.at(-1) ?? "{}") as { writes: Record<string, number>; slackRateLimited: number };
  };
  return { run, clicks, hooks, calls, called, database, key, tally, store, writes, advance: (ms: number) => (time += ms), advanceMonotonic: (ms: number) => (mono += ms) };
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
    for (let n = 0; n < 49; n += 1) {
      if (n % 15 === 0) advanceMonotonic(60_000);
      expect(await run({ action: "post", text: "hi" })).toEqual({ ok: true });
    }
    expect(await run({ action: "post", text: "hi" })).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 50 posts per Slack mark" });
    advanceMonotonic(60_000);
    for (let n = 0; n < 10; n += 1) expect(await run({ action: "agent-react", emoji: "rocket" })).toEqual({ ok: true });
  });
});

describe("the reads around a visible or muteable write", () => {
  const mutedRow = (database: SQL) => database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, 0)`;

  test("an edit reads the gate again after its claim, so a mute or an opt-out while the claim waited on the row lock sends no chat.update", async () => {
    const { run, hooks, calls, database, advance } = await direct();
    expect(await run(status("first"))).toEqual({ ok: true });
    advance(5_000);
    hooks.afterClaim = () => mutedRow(database);
    expect(await run(status("edit"))).toEqual(mutedByOwner);
    hooks.afterClaim = undefined;
    await database`DELETE FROM muted_threads`;
    advance(5_000);
    hooks.afterClaim = () => database`UPDATE user_settings SET visible_replies = 0`;
    expect(await run(status("edit"))).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    advance(5_000);
    hooks.afterClaim = async () => (hooks.gateFails = true);
    expect(await run(status("edit"))).toEqual({ ok: false, code: "unavailable" });
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage"]);
  });

  test("an ephemeral with muteButton whose mark is gone or of a revoked pairing is denied, one whose gate read fails is unavailable, one whose hub was fenced meanwhile is denied, and none of them reaches Slack", async () => {
    const { run, hooks, calls, database } = await direct();
    const ephemeral = { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true };
    hooks.afterFirstRead = () => database`UPDATE user_settings SET min_generation = 2`;
    expect(await run(ephemeral)).toEqual({ ok: false, code: "denied" });
    hooks.afterFirstRead = () => database`UPDATE marks SET expires_at = 0`;
    await database`UPDATE user_settings SET min_generation = 1`;
    expect(await run(ephemeral)).toEqual({ ok: false, code: "denied" });
    hooks.afterFirstRead = undefined;
    await database`UPDATE marks SET expires_at = ${Number.MAX_SAFE_INTEGER}`;
    hooks.gateFails = true;
    expect(await run(ephemeral)).toEqual({ ok: false, code: "unavailable" });
    hooks.gateFails = false;
    hooks.afterGate = async () => (hooks.fenced = true);
    expect(await run(ephemeral)).toEqual({ ok: false, code: "denied" });
    expect(calls).toEqual([]);
    hooks.afterGate = undefined;
    hooks.fenced = false;
    expect(await run(ephemeral)).toEqual({ ok: true });
    expect(calls.map((call) => call.method)).toEqual(["chat.postEphemeral"]);
  });

  test("an unmute whose database answer is lost is unavailable and unknown, and its retry with the same key moves the epoch only once", async () => {
    const { run, hooks, database } = await direct();
    await mutedRow(database);
    hooks.unmuteLost = true;
    expect(await run(unmute(1))).toEqual(unmuteUnknown);
    hooks.unmuteLost = false;
    expect(await run(unmute(1))).toEqual({ ok: true });
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
  });

  test("an unmute that is refused uses none of the mark's 10 private writes, and one whose answer is lost uses one", async () => {
    const { run, hooks, database, advanceMonotonic } = await direct();
    await mutedRow(database);
    expect(await run(unmute(1))).toEqual({ ok: true });
    await database`UPDATE muted_threads SET muted = 1`;
    for (let n = 0; n < 12; n += 1) expect(await run(unmute(1))).toEqual(mutedAgain);
    advanceMonotonic(60_000);
    hooks.unmuteLost = true;
    expect(await run(unmute(2))).toEqual(unmuteUnknown);
    hooks.unmuteLost = false;
    for (let n = 3; n <= 10; n += 1) expect(await run(unmute(n))).toEqual({ ok: true });
    expect(await run(unmute(11))).toEqual({ ok: false, code: "rate_limited", message: "the router allows at most 10 feedback writes per Slack mark" });
  });

  test("an unmute waits in the thread's queue behind a Mute click's chat.update, so the update never lands after the unmute answered", async () => {
    let answerUpdate: (answer: SlackAnswer) => void = () => undefined;
    const update = new Promise<SlackAnswer>((resolve) => (answerUpdate = resolve));
    const setup = await direct({ answers: [{ ok: true, body: { ts: statusTs } }, update] });
    const { run, clicks, hooks, called, calls, database, key } = setup;
    expect(await run(status("working"))).toEqual({ ok: true });
    const message = { ts: statusTs, thread_ts: root, blocks: calls[0]?.args.blocks };
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000100", { message }))).status).toBe(200);
    await called(2);
    expect(calls[1]?.method).toBe("chat.update");
    let reached: () => void = () => undefined;
    const firstRead = new Promise<void>((resolve) => (reached = resolve));
    hooks.afterFirstRead = async () => reached();
    const watchedUnmute = hooks.reads.length;
    const unmuting = run(unmute());
    await firstRead;
    await flush();
    expect(hooks.reads.slice(watchedUnmute)).toEqual([]);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    answerUpdate({ ok: true, body: {} });
    expect(await unmuting).toEqual({ ok: true });
    expect(hooks.reads.slice(watchedUnmute)).toEqual(["unmuteThread"]);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
  });
});

describe("the thread's queue across a channel ID change", () => {
  test("an unmute after G1 to C1 waits behind a Mute click's chat.update that was queued on G1, and so does a write that read G1 before the change", async () => {
    let answerUpdate: (answer: SlackAnswer) => void = () => undefined;
    const update = new Promise<SlackAnswer>((resolve) => (answerUpdate = resolve));
    const setup = await direct({ answers: [{ ok: true, body: { ts: statusTs } }, update] });
    const { run, clicks, hooks, called, calls, database, key, store, writes } = setup;
    const oldPlace = { ...place, channel: "G0000000001" };
    await database`UPDATE marks SET channel = 'G0000000001'`;
    expect(await run(status("working"))).toEqual({ ok: true });
    const message = { ts: statusTs, thread_ts: root, blocks: calls[0]?.args.blocks };
    const inOldChannel = { channel: { id: "G0000000001", name: "private" }, container: { type: "message", message_ts: statusTs, channel_id: "G0000000001", is_ephemeral: false, thread_ts: root }, message };
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0, oldPlace), "1700000002.000100", inOldChannel))).status).toBe(200);
    await called(2);
    expect(calls[1]?.method).toBe("chat.update");
    expect((await store.moveMutedChannel(team, "G0000000001", "C0000000001", 100)).to).toBe("C0000000001");
    writes.moved(team, "G0000000001", "C0000000001");
    const order: string[] = [];
    const late = writes.queueStatus(oldPlace, new AbortController().signal, async () => void order.push("late"));
    const watchedUnmute = hooks.reads.length;
    const unmuting = run(unmute());
    await flush();
    expect(hooks.reads.slice(watchedUnmute)).toEqual([]);
    expect(order).toEqual([]);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 1 }]);
    answerUpdate({ ok: true, body: {} });
    expect(await unmuting).toEqual({ ok: true });
    await late;
    expect(order).toEqual(["late"]);
    expect(hooks.reads.slice(watchedUnmute)).toEqual(["unmuteThread"]);
    expect(await database`SELECT channel, muted, epoch FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 0, epoch: start }]);
  });

  test("forgets a channel change once a write's budget has passed, and keeps at most its limit of changes", async () => {
    const { writes, advanceMonotonic } = await direct();
    const order: string[] = [];
    const signal = new AbortController().signal;
    let release: () => void = () => undefined;
    writes.moved(team, "G0000000001", "C0000000001");
    const held = writes.queueStatus({ ...place, channel: "C0000000001" }, signal, () => new Promise<void>((resolve) => (release = resolve)));
    const followed = writes.queueStatus({ ...place, channel: "G0000000001" }, signal, async () => void order.push("followed"));
    await flush();
    expect(order).toEqual([]);
    release();
    await Promise.all([held, followed]);
    advanceMonotonic(writeBudgetMs);
    writes.sweep();
    const blocking = writes.queueStatus({ ...place, channel: "C0000000001" }, signal, () => new Promise<void>((resolve) => (release = resolve)));
    const apart = writes.queueStatus({ ...place, channel: "G0000000001" }, signal, async () => void order.push("apart"));
    await apart;
    expect(order).toEqual(["followed", "apart"]);
    release();
    await blocking;
    for (let n = 0; n <= movedChannelsLimit; n += 1) writes.moved(team, `G${String(n).padStart(10, "0")}`, `C${String(n).padStart(10, "0")}`);
    const newest = writes.queueStatus({ ...place, channel: `C${String(movedChannelsLimit).padStart(10, "0")}` }, signal, () => new Promise<void>((resolve) => (release = resolve)));
    const oldest = writes.queueStatus({ ...place, channel: "G0000000000" }, signal, async () => void order.push("oldest"));
    const kept = writes.queueStatus({ ...place, channel: `G${String(movedChannelsLimit).padStart(10, "0")}` }, signal, async () => void order.push("kept"));
    await oldest;
    await flush();
    expect(order).toEqual(["followed", "apart", "oldest"]);
    release();
    await Promise.all([newest, kept]);
    expect(order).toEqual(["followed", "apart", "oldest", "kept"]);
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
    expect(calls).toEqual([{ method: "chat.postEphemeral", args: { channel: "C0000000001", user: person.user, text: muteText.muted, blocks: [expect.objectContaining({ accessory: expect.objectContaining({ action_id: "hedge_unmute_thread" }) })], thread_ts: root, unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" } }]);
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
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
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

describe("a Mute click's optional work", () => {
  test("edits no status after the owner turned visible replies off, and confirms privately instead", async () => {
    const setup = await direct();
    const { run, clicks, calls, called, database, key } = setup;
    expect(await run(status("working"))).toEqual({ ok: true });
    const message = { ts: statusTs, thread_ts: root, blocks: calls[0]?.args.blocks };
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000100", { message }))).status).toBe(200);
    await called(2);
    expect(calls.map((call) => call.method)).toEqual(["chat.postMessage", "chat.postEphemeral"]);
    expect(calls[1]?.args.text).toBe(muteText.muted);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("after Slack rate limited a note, stores the owner's mute but reads nothing more for its confirmation until Retry-After passes", async () => {
    const setup = await direct({ answers: [{ ok: true, body: { ts: statusTs } }, { ok: false, error: "ratelimited", retryAfter: "7" }] });
    const { run, clicks, calls, called, hooks, database, key, tally } = setup;
    expect(await run(status("working"))).toEqual({ ok: true });
    const message = { ts: statusTs, thread_ts: root, blocks: calls[0]?.args.blocks };
    expect((await clicks.click(muteClick(team, teammate.user, buttonOf(key, 0, 0), "1700000002.000100", { message }))).status).toBe(200);
    await called(2);
    await flush();
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000002.000200", { message }))).status).toBe(200);
    await flush();
    expect(hooks.reads).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(tally().writes).toMatchObject({ "mute ok": 1, "muteNote skipped": 1 });
  });

  test("with 10 notes in flight, stores the owner's mute but reads nothing more for its confirmation", async () => {
    const pending: ((answer: SlackAnswer) => void)[] = [];
    const answers = Array.from({ length: 10 }, () => new Promise<SlackAnswer>((resolve) => pending.push(resolve)));
    const { clicks, calls, hooks, database, key } = await direct({ answers });
    for (let n = 0; n < 10; n += 1) expect((await clicks.click(muteClick(team, teammate.user, buttonOf(key), "1700000002.000100"))).status).toBe(200);
    await flush();
    expect(calls).toHaveLength(10);
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000200", { message: undefined }))).status).toBe(200);
    await flush();
    expect(hooks.reads).toEqual([]);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    for (const resolve of pending) resolve({ ok: true, body: {} });
  });
});

describe("a Mute button's age", () => {
  const fromEphemeral = { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined };

  test("past 31 days, a click by the owner answers 200, stores nothing even when the sweep deleted the thread's row, and tells the owner the button expired", async () => {
    const { clicks, calls, called, database, key, advance, tally } = await direct();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 0, 1, 0)`;
    advance(muteButtonLifetimeMs + 1_000);
    await database`DELETE FROM muted_threads`;
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral))).status).toBe(200);
    await called(1);
    expect(calls.map((call) => call.args.text)).toEqual([muteText.expired]);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    expect(tally().writes).toEqual({ "mute expired": 1 });
  });

  test("past 31 days, an Unmute click by the owner leaves the thread muted and tells the owner how to get a new button", async () => {
    const { clicks, calls, called, database, key, advance, tally } = await direct();
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, 'C0000000001', ${root}, 1, 0, 0)`;
    advance(muteButtonLifetimeMs + 1_000);
    const unmute = { actions: [{ type: "button", action_id: "hedge_unmute_thread", block_id: "bU1nm", value: buttonOf(unmuteKeyOf(key)), action_ts: "1700000002.000100" }] };
    expect((await clicks.click(muteClick(team, person.user, buttonOf(unmuteKeyOf(key)), "1700000002.000100", { ...fromEphemeral, ...unmute }))).status).toBe(200);
    await called(1);
    expect(calls.map((call) => call.args.text)).toEqual([unmuteText.expired]);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(tally().writes).toEqual({ "unmuteClick expired": 1 });
  });

  test("at 31 days a click still mutes, and a value issued more than 5 minutes ahead of the router's clock is refused with 400", async () => {
    const { clicks, database, key, advance } = await direct();
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key, 0, undefined, place, issued + 301), "1700000002.000100", fromEphemeral))).status).toBe(400);
    expect(await database`SELECT * FROM muted_threads`).toEqual([]);
    advance(muteButtonLifetimeMs);
    expect((await clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000100", fromEphemeral))).status).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });
});

describe("a click whose database answer is late", () => {
  test("counts the time spent resolving a moved channel against the 2.5 seconds", async () => {
    const timers: { ms: number; run: () => void }[] = [];
    const after = (ms: number, run: () => void) => {
      const timer = { ms, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
    };
    const counts = createCounts(() => 0, () => undefined);
    const store = await openStore(":memory:", { now: () => 0, after, counts });
    closers.push(store.close);
    let mono = 0;
    const held: Store = { ...store, canonicalChannelOf: async () => ((mono += 1_000), "C0000000001"), muteThread: () => new Promise(() => undefined) };
    const key = muteKeyOf("test-mute-key");
    const clicks = createMuteClicks({ team, key, store: held, slack: async () => ({ ok: true, body: {} }), counts, now: () => start, monotonic: () => mono, after, allowVisibleReplies: true, queueStatus: (_place, _signal, work) => work() });
    const answer = clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000100", { channel: { id: "G0000000001", name: "private" }, container: { type: "message", is_ephemeral: true, channel_id: "G0000000001", thread_ts: root }, message: undefined }));
    for (let turn = 0; turn < 50 && !timers.some((timer) => timer.ms === clickDeadlineMs - 2_000); turn += 1) await Promise.resolve();
    timers.find((timer) => timer.ms === clickDeadlineMs - 2_000)?.run();
    expect((await answer).status).toBe(500);
  });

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
    const clicks = createMuteClicks({ team, key, store: held, slack, counts, now: () => start, monotonic: () => 0, after, allowVisibleReplies: true, queueStatus: (_place, _signal, work) => work() });
    const answer = clicks.click(muteClick(team, person.user, buttonOf(key), "1700000002.000100", { container: { type: "message", is_ephemeral: true, thread_ts: root }, message: undefined }));
    await Promise.resolve();
    const deadline = timers.find((timer) => timer.ms === clickDeadlineMs);
    expect(deadline).toBeDefined();
    deadline?.run();
    expect((await answer).status).toBe(500);
    expect(calls).toEqual([]);
    commit("muted");
    await ephemeralSent;
    expect(calls).toEqual([{ method: "chat.postEphemeral", args: { channel: "C0000000001", user: person.user, text: muteText.muted, blocks: [expect.objectContaining({ accessory: expect.objectContaining({ action_id: "hedge_unmute_thread" }) })], thread_ts: root, unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" } }]);
    counts.writeAllHours();
    expect(JSON.parse(lines.at(-1) ?? "{}").writes).toEqual({ "mute failed": 1 });
  });
});

describe("a channel ID change from Slack", () => {
  const changeOf = (from: unknown, to: unknown, event: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) => reactionAdded(team, "", { event: { type: "channel_id_changed", old_channel_id: from, new_channel_id: to, event_ts: "1700000000.000100", ...event }, ...envelope });
  const muteIn = (database: SQL, channel: string, workspace = team) => database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${workspace}, ${person.user}, ${channel}, ${root}, 1, 0, ${start})`;
  const mutes = (database: SQL) => database`SELECT team, channel, muted FROM muted_threads ORDER BY team, channel`;
  const aliases = (database: SQL) => database`SELECT team, old_channel, new_channel, event_order FROM channel_aliases ORDER BY old_channel`;
  const tallied = (one: TestRouter) => {
    one.stop();
    const hours = one.logs.map((line) => JSON.parse(line) as { received: Record<string, number>; writes: Record<string, number>; duplicates: number; retried: number });
    return { received: hours.reduce((sum, hour) => sum + (hour.received.channel_id_changed ?? 0), 0), duplicates: hours.reduce((sum, hour) => sum + hour.duplicates, 0), retried: hours.reduce((sum, hour) => sum + hour.retried, 0), moves: logged(one) };
  };

  test("moves the workspace's mutes from the old ID to the new one, and ignores a change of another workspace or of a malformed or unchanged ID", async () => {
    const { one, database } = await setup();
    for (const channel of ["G0000000001", "G0000000002", "D0000000001", "G0000000003", "C0000000004", "G0000000006"]) await muteIn(database, channel);
    await muteIn(database, "G0000000001", "T0000000009");
    expect((await one.slack.send(changeOf("G0000000001", "C0000000001"))).status).toBe(200);
    for (const change of [
      changeOf("G0000000002", "C0000000002", {}, { team_id: "T0000000009" }),
      changeOf("D0000000001", "C0000000003"),
      changeOf("G0000000003", "general"),
      changeOf("C0000000004", "C0000000004"),
      changeOf(undefined, "C0000000005"),
      changeOf("G0000000006", "C0000000006", { team: "T0000000009" }),
    ]) expect((await one.slack.send(change)).status).toBe(200);
    expect(await aliases(database)).toEqual([{ team, old_channel: "G0000000001", new_channel: "C0000000001", event_order: 1_700_000_000_000_100 }]);
    expect(await mutes(database)).toEqual([
      ...["C0000000001", "C0000000004", "D0000000001", "G0000000002", "G0000000003", "G0000000006"].map((channel) => ({ team, channel, muted: 1 })),
      { team: "T0000000009", channel: "G0000000001", muted: 1 },
    ]);
    expect(tallied(one).moves).toEqual({ "channelMove ok": 1 });
  });

  test("orders a change by its event_ts in microseconds, falls back to the envelope's event_time only when event_ts is absent, and drops a change with neither", async () => {
    const { one, database } = await setup();
    for (let n = 2; n <= 9; n += 1) await muteIn(database, `G000000000${n}`);
    expect((await one.slack.send(changeOf("G0000000002", "C0000000002", { event_ts: undefined }, { event_time: 1_700_000_001 }))).status).toBe(200);
    for (const change of [
      changeOf("G0000000003", "C0000000003", { event_ts: "1700000000.1" }, { event_time: 1_700_000_001 }),
      changeOf("G0000000004", "C0000000004", { event_ts: 1_700_000_000 }),
      changeOf("G0000000005", "C0000000005", { event_ts: "9999999999.999999" }),
      changeOf("G0000000006", "C0000000006", { event_ts: undefined }, { event_time: "1700000001" }),
      changeOf("G0000000007", "C0000000007", { event_ts: undefined }, { event_time: 0 }),
      changeOf("G0000000008", "C0000000008", { event_ts: undefined }, { event_time: undefined }),
    ]) expect((await one.slack.send(change)).status).toBe(200);
    expect((await one.slack.send(changeOf("G0000000009", "C0000000009", { event_ts: "1700000000.000200" }))).status).toBe(200);
    expect((await one.slack.send(changeOf("G0000000009", "C0000000010", { event_ts: "1700000000.000199" }))).status).toBe(200);
    expect(await aliases(database)).toEqual([
      { team, old_channel: "G0000000002", new_channel: "C0000000002", event_order: 1_700_000_001_000_000 },
      { team, old_channel: "G0000000009", new_channel: "C0000000009", event_order: 1_700_000_000_000_200 },
    ]);
    expect((await mutes(database)).map((row: { channel: string }) => row.channel)).toEqual(["C0000000002", "C0000000009", "G0000000003", "G0000000004", "G0000000005", "G0000000006", "G0000000007", "G0000000008"]);
    expect(tallied(one).moves).toEqual({ "channelMove ok": 3, "channelMove invalid": 6 });
    expect(eventOrderOf({}, { event_ts: "1700000000.000700" })).toBe(1_700_000_000_000_700);
  });

  test("answers 500 and keeps the event_id unseen when the move did not commit, so Slack's retry moves it, and a later copy is a duplicate", async () => {
    const { one, database } = await setup();
    await muteIn(database, "G0000000001");
    const change = changeOf("G0000000001", "C0000000001");
    await database`ALTER TABLE channel_aliases RENAME TO channel_aliases_aside`;
    expect((await one.slack.send(change)).status).toBe(500);
    await database`ALTER TABLE channel_aliases_aside RENAME TO channel_aliases`;
    expect(await mutes(database)).toEqual([{ team, channel: "G0000000001", muted: 1 }]);
    expect(await aliases(database)).toEqual([]);
    one.clock.advance(1_000);
    expect((await one.slack.retry(change, 1)).status).toBe(200);
    expect(await aliases(database)).toEqual([{ team, old_channel: "G0000000001", new_channel: "C0000000001", event_order: 1_700_000_000_000_100 }]);
    expect(await mutes(database)).toEqual([{ team, channel: "C0000000001", muted: 1 }]);
    one.clock.advance(60_000);
    expect((await one.slack.retry(change, 2)).status).toBe(200);
    expect(tallied(one)).toEqual({ received: 1, duplicates: 1, retried: 2, moves: { "channelMove failed": 1, "channelMove ok": 1 } });
  });
});

describe("a channel ID change on the router", () => {
  test("a status written after the change signs its Mute button with the new ID, and the owner's click on it in the new channel mutes the thread and strips the button", async () => {
    const { one, hub, database, key } = await setup();
    const oldPlace = { ...place, channel: "G0000000001" };
    const id = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "G0000000001", ts: root }, event_ts: "1700000000.000600" } }));
    expect(await write(hub, id, status("first"))).toEqual({ ok: true });
    expect(posted(one).blocks[0]).toMatchObject({ block_id: statusBlockId(0), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000700"))).status).toBe(200);
    one.clock.advance(5_000);
    expect(await write(hub, id, status("second"))).toEqual({ ok: true });
    const refreshed = buttonOf(key, 0, 1, place, issued + 5);
    expect(one.slackApi.callsOf("chat.update").at(-1)?.args.channel).toBe("C0000000001");
    expect(edited(one).blocks[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.channel).toBe("C0000000001");
    expect(JSON.parse(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.blocks ?? "[]")[1]).toEqual(muteBlock(buttonOf(key, 0, undefined, place, issued + 5)));
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, refreshed, "1700000002.000100", { message: edited(one) })))).toBe(200);
    const strip = one.slackApi.callsOf("chat.update").at(-1)?.args ?? {};
    expect([strip.channel, strip.ts, String(strip.text).startsWith("second\n"), String(strip.text).endsWith(" · Muted")]).toEqual(["C0000000001", statusTs, true, true]);
    expect(JSON.parse(strip.blocks ?? "[]").map((block: { type: string }) => block.type)).toEqual(["section", "context"]);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 1 }]);
    expect(await database`SELECT channel, state FROM mark_status`).toEqual([{ channel: "G0000000001", state: "live" }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
  });

  test("a reaction mark whose first write arrives after a rename resolves its thread and writes on the new channel ID", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "G0000000001", ts: root }, event_ts: "1700000000.000600" } }));
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000700"))).status).toBe(200);
    expect(await write(hub, id, { action: "agent-react", emoji: "mag" })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("reactions.get").at(-1)?.args.channel).toBe("C0000000001");
    expect(one.slackApi.callsOf("reactions.add").at(-1)?.args.channel).toBe("C0000000001");
    expect(await write(hub, id, { action: "post", text: "after rename" })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage").at(-1)?.args.channel).toBe("C0000000001");
  });

  test("lets a mark on the old ID see a mute on the new ID, mutes the new ID from an old button in the direct-message fallback, and unmutes it from the old mark", async () => {
    const { one, hub, database, key } = await setup();
    const oldPlace = { ...place, channel: "G0000000001" };
    const id = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "G0000000001", ts: root }, event_ts: "1700000000.000600" } }));
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000700"))).status).toBe(200);
    expect(await database`SELECT old_channel, new_channel FROM channel_aliases`).toEqual([{ old_channel: "G0000000001", new_channel: "C0000000001" }]);
    const fromDirectMessage = { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000003.000100", channel_id: "D0000000001", is_ephemeral: false }, message: { type: "message", ts: "1700000003.000100", text: "hi", blocks: [] } };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, undefined, oldPlace), "1700000002.000100", fromDirectMessage)))).toBe(200);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 1 }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual(mutedByOwner);
    expect(await write(hub, id, unmute())).toEqual({ ok: true });
    expect(await database`SELECT channel, muted, epoch FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 0, epoch: start }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(logged(one)).toMatchObject({ "channelMove ok": 1 });
  });
});

describe("the muted status message", () => {
  test("keeps only the section text and the footer, each within its bound, and refuses any other shape", () => {
    const section = { type: "section", text: { type: "mrkdwn", text: "working" } };
    const context = { type: "context", elements: [{ type: "mrkdwn", text: "footer" }] };
    const actions = { type: "actions", elements: [] };
    const unmute = { type: "button", action_id: "hedge_unmute_thread" };
    expect(mutedMessageOf([section, context, actions], unmute)?.blocks).toEqual([
      { type: "section", expand: true, text: { type: "mrkdwn", text: "working", verbatim: true }, accessory: unmute },
      { type: "context", elements: [{ type: "mrkdwn", text: "footer · Muted", verbatim: true }] },
    ]);
    expect(mutedMessageOf([section, { ...context, elements: [{ type: "mrkdwn", text: "footer · Muted" }] }], unmute)?.text).toBe("working\nfooter · Muted");
    expect(mutedMessageOf([section, { ...context, elements: [{ type: "mrkdwn", text: "x".repeat(2_600) }] }], unmute)).toBeDefined();
    for (const bad of [undefined, [], [section], [context], [{ ...section, text: { type: "plain_text", text: "x" } }, context], [{ ...section, text: { type: "mrkdwn", text: "x".repeat(3_001) } }, context], [section, { ...context, elements: [{ type: "mrkdwn", text: "x".repeat(2_601) }] }], [section, { ...context, elements: [{ type: "mrkdwn", text: "a" }, { type: "mrkdwn", text: "b" }] }]]) expect(mutedMessageOf(bad, unmute)).toBeUndefined();
  });
});

describe("a click on Unmute", () => {
  let triggers = 0;
  const unmuteClick = (user: string, value: string, overrides: Record<string, unknown> = {}) => {
    triggers += 1;
    const actionTs = `1700000005.${String(triggers).padStart(6, "0")}`;
    return muteClick(team, user, value, actionTs, { trigger_id: `1000000000005.1000000000001.${String(triggers).padStart(32, "0")}`, actions: [{ type: "button", action_id: "hedge_unmute_thread", block_id: "bU1nm", value, action_ts: actionTs, text: { type: "plain_text", text: "Unmute", emoji: true } }], ...overrides });
  };
  const fromEphemeral = { container: { type: "message", message_ts: "1700000003.000100", channel_id: "C0000000001", is_ephemeral: true, thread_ts: root }, message: undefined };
  const accessoryOf = (blocks: unknown) => ((blocks as Record<string, unknown>[])[0]?.accessory ?? {}) as { action_id?: string; value?: string; text?: { text: string } };
  const mutedFromStatus = async () => {
    const ready = await setup();
    const id = await marked(ready.one, ready.hub);
    expect(await write(ready.hub, id, status("working"))).toEqual({ ok: true });
    const message = posted(ready.one);
    expect(await clicked(ready.one, "chat.update", () => ready.one.slack.interact(muteClick(team, person.user, buttonOf(ready.key, 0, 0), "1700000002.000100", { message })))).toBe(200);
    return { ...ready, id, message, mutedStatus: edited(ready.one) };
  };
  const mutedFromEphemeral = async () => {
    const ready = await setup();
    const id = await marked(ready.one, ready.hub);
    expect(await clicked(ready.one, "chat.postEphemeral", () => ready.one.slack.interact(muteClick(team, person.user, buttonOf(ready.key), "1700000002.000100", fromEphemeral)))).toBe(200);
    const note = ready.one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args ?? {};
    return { ...ready, id, note, unmuteValue: accessoryOf(JSON.parse(note.blocks ?? "[]")).value ?? "" };
  };

  test("on the muted status unmutes the thread, gives the status back its footer and menu, and makes the Mute button from before stale", async () => {
    const { one, hub, id, key, message, mutedStatus, database } = await mutedFromStatus();
    const unmuteButton = accessoryOf(mutedStatus.blocks);
    expect([unmuteButton.action_id, unmuteButton.text?.text]).toEqual(["hedge_unmute_thread", "Unmute"]);
    expect(mutedStatus.text).toBe(`${message.text} · Muted`);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(person.user, unmuteButton.value ?? "", { message: mutedStatus })))).toBe(200);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
    expect(one.slackApi.callsOf("chat.update").at(-1)?.args).toMatchObject({ channel: "C0000000001", ts: statusTs, text: message.text });
    expect(edited(one).blocks).toEqual(message.blocks);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([expect.objectContaining({ channel: "C0000000001", user: person.user, text: unmuteText.unmuted })]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, 0), "1700000006.000100", fromEphemeral)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.text).toBe(muteText.stale);
    expect(await write(hub, id, { action: "post", text: "still on" })).toEqual({ ok: true });
    expect(logged(one)).toMatchObject({ "mute ok": 1, "unmuteClick ok": 1, "mute unchanged": 1 });
  });

  test("from the private Muted note unmutes the thread and says so, a second click changes nothing, and Slack's retry of a click is taken once", async () => {
    const { one, hub, id, key, note, unmuteValue, database } = await mutedFromEphemeral();
    expect(note).toMatchObject({ channel: "C0000000001", user: person.user, text: muteText.muted, thread_ts: root });
    expect(accessoryOf(JSON.parse(note.blocks ?? "[]")).action_id).toBe("hedge_unmute_thread");
    const first = unmuteClick(person.user, unmuteValue, fromEphemeral);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(first))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ channel: "C0000000001", user: person.user, text: unmuteText.unmuted, thread_ts: root });
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: true });
    one.clock.advance(1_000);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(person.user, unmuteValue, fromEphemeral)))).toBe(200);
    expect(await database`SELECT muted, epoch FROM muted_threads`).toEqual([{ muted: 0, epoch: start }]);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, start), "1700000006.000200", fromEphemeral)))).toBe(200);
    const notes = one.slackApi.callsOf("chat.postEphemeral").length;
    expect((await one.slack.interact(first)).status).toBe(200);
    await flush();
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(notes);
    expect(logged(one)).toMatchObject({ "unmuteClick ok": 1, "unmuteClick unchanged": 1, "unmuteClick duplicate": 1 });
  });

  test("a Mute click on a thread that is already muted shows the Unmute button again", async () => {
    const { one, key } = await mutedFromEphemeral();
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key), "1700000006.000400", fromEphemeral)))).toBe(200);
    const again = one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args ?? {};
    expect(again.text).toBe(muteText.muted);
    expect(accessoryOf(JSON.parse(again.blocks ?? "[]")).action_id).toBe("hedge_unmute_thread");
  });

  test("by a teammate on the muted status changes nothing and tells only the teammate who can unmute it, and a Mute value under the Unmute action is refused", async () => {
    const { one, key, mutedStatus, database } = await mutedFromStatus();
    const unmuteValue = accessoryOf(mutedStatus.blocks).value ?? "";
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(teammate.user, unmuteValue, { message: mutedStatus })))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: teammate.user, text: unmuteText.notOwner });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect((await one.slack.interact(unmuteClick(person.user, buttonOf(key), fromEphemeral))).status).toBe(400);
    expect((await one.slack.interact(muteClick(team, person.user, unmuteValue, "1700000006.000300", fromEphemeral))).status).toBe(400);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
  });

  test("by an owner whose pairing was revoked leaves the thread muted and says nothing", async () => {
    const { one, database, unmuteValue } = await mutedFromEphemeral();
    expect(await revokePerson(database, person, one.clock.now())).toBe(true);
    const notes = one.slackApi.callsOf("chat.postEphemeral").length;
    expect((await one.slack.interact(unmuteClick(person.user, unmuteValue, fromEphemeral))).status).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(logged(one)).toMatchObject({ "unmuteClick denied": 1 });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(notes);
  });

  test("given from a direct message after the channel's ID changed still unmutes once the old ID is forgotten", async () => {
    const { one, hub, database, key } = await setup();
    await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "G0000000001", ts: root }, event_ts: "1700000000.000600" } }));
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000700"))).status).toBe(200);
    const fromDirectMessage = { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000003.000100", channel_id: "D0000000001", is_ephemeral: false }, message: { type: "message", ts: "1700000003.000100", text: "hi", blocks: [] } };
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, undefined, { ...place, channel: "G0000000001" }), "1700000002.000100", fromDirectMessage)))).toBe(200);
    const unmuteValue = accessoryOf(JSON.parse(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.blocks ?? "[]")).value ?? "";
    await database`DELETE FROM channel_aliases`;
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(person.user, unmuteValue, fromDirectMessage)))).toBe(200);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 0 }]);
  });

  test("works after the mark's 25 hours and after the channel's ID changed, and gives the status back on the new ID", async () => {
    const { one, hub, database, key } = await setup();
    const id = await marked(one, hub, reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel: "G0000000001", ts: root }, event_ts: "1700000000.000600" } }));
    expect(await write(hub, id, status("working"))).toEqual({ ok: true });
    const message = posted(one);
    const inOldChannel = { channel: { id: "G0000000001", name: "private" }, container: { type: "message", message_ts: statusTs, channel_id: "G0000000001", is_ephemeral: false, thread_ts: root }, message };
    expect(await clicked(one, "chat.update", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, 0, 0, { ...place, channel: "G0000000001" }), "1700000002.000100", inOldChannel)))).toBe(200);
    const mutedStatus = edited(one);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "G0000000001", muted: 1 }]);
    expect((await one.slack.send(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000700"))).status).toBe(200);
    one.clock.advance(markLifetimeMs + 60 * 60_000);
    expect(await clicked(one, "chat.update", () => one.slack.interact(unmuteClick(person.user, accessoryOf(mutedStatus.blocks).value ?? "", { message: mutedStatus })))).toBe(200);
    expect(await database`SELECT channel, muted FROM muted_threads`).toEqual([{ channel: "C0000000001", muted: 0 }]);
    expect(one.slackApi.callsOf("chat.update").at(-1)?.args).toMatchObject({ channel: "C0000000001", ts: statusTs });
    expect(edited(one).blocks).toEqual(message.blocks);
  });

  test("on a status that changed since leaves it alone and says so privately", async () => {
    const { one, hub, id, key, mutedStatus, database } = await mutedFromStatus();
    expect(await write(hub, id, unmute())).toEqual({ ok: true });
    one.clock.advance(5_000);
    expect(await write(hub, id, status("newer"))).toEqual({ ok: true });
    const [unmuted] = await database<{ epoch: unknown }[]>`SELECT epoch FROM muted_threads`;
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(muteClick(team, person.user, buttonOf(key, Number(unmuted?.epoch)), "1700000006.000500", fromEphemeral)))).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(person.user, accessoryOf(mutedStatus.blocks).value ?? "", { message: mutedStatus })))).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 0 }]);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(2);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.text).toBe(unmuteText.unmuted);
  });

  test("by an owner who turned visible replies off unmutes the thread and leaves the status alone", async () => {
    const { one, mutedStatus, database } = await mutedFromStatus();
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000006.000600"))).status).toBe(200);
    expect(await database`SELECT visible_replies FROM user_settings`).toEqual([{ visible_replies: 0 }]);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(unmuteClick(person.user, accessoryOf(mutedStatus.blocks).value ?? "", { message: mutedStatus })))).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 0 }]);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.text).toBe(unmuteText.unmuted);
  });
});

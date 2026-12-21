import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { channelPostsText } from "./channel-posts.ts";
import { channelIdChanged, homeClick, reactionAdded } from "./fake-slack.ts";
import { messageMenuAction, messageMenuAccessory, statusBlockId } from "./message-menu.ts";
import { muteText, mutedSuffix } from "./mute.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import { allowActionDenied, statusDeleted, statusRetired, writeBudgetMs } from "./writes.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-menu-"));
let databases = 0;
const started: TestRouter[] = [];
const opened: SQL[] = [];
afterAll(() => rmSync(folder, { recursive: true, force: true }));
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
});

const team = "T0000000001";
const owner = { team, user: "U0000000001" };
const teammate = { team, user: "U0000000002" };
const channel = "C0000000001";
const root = "1700000000.000100";
const statusKey = (n = 1) => n.toString(16).padStart(32, "0");
const clicked = async (one: TestRouter, method: string, run: () => Promise<Response>) => {
  const held = one.slackApi.holdBot(method);
  const response = await run();
  await held.callArrived;
  held.release();
  await Promise.resolve();
  return response.status;
};
const blocksOf = (args: Record<string, string> | undefined) => JSON.parse(args?.blocks ?? "[]") as Record<string, unknown>[];
const optionsOf = (args: Record<string, string> | undefined) => ((blocksOf(args)[0]?.accessory as { options?: { value: string }[] } | undefined)?.options ?? []).map((option) => option.value);

async function setup(features: { threadMute?: boolean; replyEdit?: boolean; broadcast?: boolean; statusRetire?: boolean; shortcuts?: boolean; allowTargets?: boolean } = { threadMute: true, replyEdit: true, broadcast: true, statusRetire: true }) {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub, first } = await connectPairedHub(one, { ...owner, writes: true, ...features });
  expect((await one.slack.interact(homeClick(team, owner.user, "on", "1700000001.000001"))).status).toBe(200);
  await hub.nextOf("permissions");
  return { one, hub, first, database };
}

let marks = 0;
async function mark(one: TestRouter, hub: TestHub, ts = root, threadTs?: string) {
  marks += 1;
  const event = reactionAdded(team, owner.user, {
    event: { type: "app_mention", user: owner.user, text: "<@U0000000BOT> go", ts, ...(threadTs ? { thread_ts: threadTs } : {}), channel, event_ts: `1700000000.${String(1000 + marks).padStart(6, "0")}` },
  });
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `req-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: echoed, ...written } = await hub.nextOf("written");
  expect(echoed).toBe(requestId);
  return written;
}

let clicks = 0;
function menuClick(user: string, verb: string, ts: string, blocks: unknown[], overrides: Record<string, unknown> = {}) {
  clicks += 1;
  return {
    type: "block_actions",
    team: { id: team, domain: "test-team" },
    user: { id: user, username: "person", name: "person", team_id: team },
    api_app_id: "A0000000001",
    token: "verification-token-unused",
    container: { type: "message", message_ts: ts, channel_id: channel, is_ephemeral: false, thread_ts: root },
    trigger_id: `1000000000009.1000000000001.${String(clicks).padStart(32, "0")}`,
    channel: { id: channel, name: "general" },
    message: { type: "message", ts, thread_ts: root, text: "body", blocks },
    state: { values: {} },
    actions: [{ type: "overflow", action_id: messageMenuAction, block_id: "hedge_status_0", action_ts: `1700000009.${String(clicks).padStart(6, "0")}`, selected_option: { text: { type: "plain_text", text: verb }, value: verb } }],
    is_enterprise_install: false,
    enterprise: null,
    ...overrides,
  };
}

describe("retiring live status on reply", () => {
  test("deletes the mark's live status after a confirmed reply, retires its row, and keeps human deletion separate", async () => {
    const { one, hub, first, database } = await setup();
    expect(first).toMatchObject({ type: "ready", statusRetire: true });
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    expect(await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working..." })).toEqual({ ok: true, ts: "1700000001.000200" });
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000300" });
    expect(await write(hub, id, { action: "post", text: "Final answer", retireStatusKey: statusKey(1) })).toEqual({ ok: true, ts: "1700000002.000300" });
    expect(one.slackApi.callsOf("chat.delete").map((call) => call.args)).toEqual([{ channel, ts: "1700000001.000200" }]);
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(1)}`).toEqual([{ state: "retired" }]);
    expect(await database`SELECT message_ts FROM bot_posts WHERE message_ts = '1700000001.000200'`).toEqual([]);
    expect(await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Late done" })).toEqual(statusRetired);
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(2);

    const second = await mark(one, hub, "1700000003.000400", root);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000003.000500" });
    expect(await write(hub, second, { action: "status", statusKey: statusKey(2), text: "Second run" })).toEqual({ ok: true, ts: "1700000003.000500" });
    one.clock.advance(6_000);
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    expect(await write(hub, second, { action: "status", statusKey: statusKey(2), text: "Updated" })).toEqual(statusDeleted);
    expect(await write(hub, second, { action: "status", statusKey: statusKey(2), text: "Again" })).toEqual(statusDeleted);
  });

  test("treats message_not_found on delete as retired and still reports ok when chat.delete fails", async () => {
    const { one, hub, database } = await setup();
    const first = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, first, { action: "status", statusKey: statusKey(1), text: "One" });
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000300" });
    one.slackApi.answerBot("chat.delete", { ok: false, error: "message_not_found" });
    expect(await write(hub, first, { action: "post", text: "Done one", retireStatusKey: statusKey(1) })).toEqual({ ok: true, ts: "1700000001.000300" });
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(1)}`).toEqual([{ state: "retired" }]);

    const second = await mark(one, hub, "1700000002.000100", root);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, second, { action: "status", statusKey: statusKey(2), text: "Two" });
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000300" });
    one.slackApi.answerBot("chat.delete", { ok: false, error: "fatal_error" });
    expect(await write(hub, second, { action: "post", text: "Done two", retireStatusKey: statusKey(2) })).toEqual({ ok: true, ts: "1700000002.000300" });
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(2)}`).toEqual([{ state: "live" }]);
  });

  test("keeps the status untouched when the reply fails, omits retireStatusKey, or another mark retires its own status", async () => {
    const { one, hub } = await setup();
    const first = await mark(one, hub);
    const second = await mark(one, hub, "1700000001.000900", root);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, first, { action: "status", statusKey: statusKey(1), text: "First working" });
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, second, { action: "status", statusKey: statusKey(2), text: "Second working" });

    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "fatal_error" });
    expect(await write(hub, first, { action: "post", text: "Lost", retireStatusKey: statusKey(1) })).toMatchObject({ ok: false, unknown: true });
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000300" });
    expect(await write(hub, first, { action: "post", text: "Interim update" })).toEqual({ ok: true, ts: "1700000002.000300" });
    expect(one.slackApi.callsOf("chat.delete")).toEqual([]);

    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000400" });
    expect(await write(hub, second, { action: "post", text: "Second done", retireStatusKey: statusKey(2) })).toEqual({ ok: true, ts: "1700000002.000400" });
    expect(one.slackApi.callsOf("chat.delete").map((call) => call.args)).toEqual([{ channel, ts: "1700000002.000200" }]);
    one.clock.advance(6_000);
    expect(await write(hub, first, { action: "status", statusKey: statusKey(1), text: "First still live" })).toEqual({ ok: true, ts: "1700000001.000200" });
  });

  test("a refused direct status retirement reports failure and can be retried", async () => {
    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    one.slackApi.answerBot("chat.delete", { ok: false, error: "cant_delete_message" });
    const retire = () => write(hub, id, { action: "retire-status", statusKey: statusKey(1) });
    expect(await retire()).toEqual({ ok: false, code: "unavailable" });
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(1)}`).toEqual([{ state: "live" }]);
    expect(await retire()).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.delete")).toHaveLength(2);
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(1)}`).toEqual([{ state: "retired" }]);
  });

  test("rejects retireStatusKey and retire-status without capability negotiation, and retires directly with statusRetire", async () => {
    const plain = await setup({ threadMute: true, replyEdit: true, broadcast: true, statusRetire: false });
    const plainId = await mark(plain.one, plain.hub);
    expect(await write(plain.hub, plainId, { action: "post", text: "hi", retireStatusKey: statusKey(1) })).toEqual({ ok: false, code: "invalid" });
    expect(await write(plain.hub, plainId, { action: "retire-status", statusKey: statusKey(1) })).toEqual({ ok: false, code: "invalid" });
    expect(allowActionDenied.code).toBe("denied");

    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    expect(await write(hub, id, { action: "retire-status", statusKey: statusKey(1) })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.delete").map((call) => call.args)).toEqual([{ channel, ts: "1700000001.000200" }]);
    expect(await database`SELECT state FROM mark_status WHERE status_key = ${statusKey(1)}`).toEqual([{ state: "retired" }]);
  });
});

describe("message overflow menu", () => {
  test("attaches the right overflow items on replies, broadcast replies, edits, statuses, and legacy hubs", async () => {
    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    await database`INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${team}, ${owner.user}, ${channel}, ${root}, 1, 1, 0, ${one.clock.now()})`;

    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    const statusBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    expect(statusBlocks).toHaveLength(2);
    expect(statusBlocks[0]).toMatchObject({ block_id: statusBlockId(0), expand: true, accessory: messageMenuAccessory({ broadcast: false, mute: true }) });

    one.clock.advance(6_000);
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Still working" });
    const editedStatus = blocksOf(one.slackApi.callsOf("chat.update").at(-1)?.args);
    expect(editedStatus[0]).toMatchObject({ block_id: statusBlockId(1), accessory: messageMenuAccessory({ broadcast: false, mute: true }) });

    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, id, { action: "post", text: "Answer" });
    expect(blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args)[0]).toMatchObject({ expand: true, accessory: messageMenuAccessory({ broadcast: true, mute: true }) });

    await write(hub, id, { action: "edit", ts: "1700000002.000200", text: "Edited answer" });
    expect(blocksOf(one.slackApi.callsOf("chat.update").at(-1)?.args)[0]).toMatchObject({ expand: true, accessory: messageMenuAccessory({ broadcast: true, mute: true }) });

    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000003.000200" });
    await write(hub, id, { action: "post", text: "Shared", broadcast: true });
    expect(blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args)[0]).toMatchObject({ accessory: messageMenuAccessory({ broadcast: false, mute: true }) });

    const plain = await setup({ threadMute: false, replyEdit: false, broadcast: false, statusRetire: false });
    const plainId = await mark(plain.one, plain.hub);
    await write(plain.hub, plainId, { action: "post", text: "Plain" });
    await write(plain.hub, plainId, { action: "status", statusKey: statusKey(2), text: "Plain status" });
    for (const posted of plain.one.slackApi.callsOf("chat.postMessage")) expect(optionsOf(posted.args)).toEqual(["remove"]);
    expect(blocksOf(plain.one.slackApi.callsOf("chat.postMessage").at(-1)?.args)[0]).not.toHaveProperty("block_id");
    expect(optionsOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args)).toEqual(["mute", "remove"]);
  });

  test("mutes at the current epoch from reply and status overflow menus and denies non-owners and bad payloads", async () => {
    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    const statusBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, id, { action: "post", text: "Interim" });
    const replyBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);

    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(menuClick(teammate.user, "mute", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: teammate.user, text: muteText.notOwner, thread_ts: root });

    const externalUser = { id: "U0000000009" };
    expect((await one.slack.interact(menuClick(externalUser.id, "mute", "1700000002.000200", replyBlocks, { user: externalUser, is_ext_shared_channel: true }))).status).toBe(200);
    const firstMute = menuClick(owner.user, "mute", "1700000002.000200", replyBlocks);
    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(firstMute))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.user)).toEqual([teammate.user, owner.user]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: owner.user, text: muteText.muted, thread_ts: root });
    expect(await write(hub, id, { action: "unmute", unmuteKey: statusKey(9) })).toEqual({ ok: true });

    one.clock.advance(1_000);
    expect((await one.slack.interact(firstMute)).status).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 0 }]);

    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
    await database`INSERT OR REPLACE INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at) VALUES (${team}, ${owner.user}, ${channel}, ${root}, 1, 2, ${one.clock.now()}, ${one.clock.now()})`;
    expect(await clicked(one, "chat.update", () => one.slack.interact(menuClick(owner.user, "mute", "1700000001.000200", statusBlocks)))).toBe(200);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 0 }]);
    const stripped = one.slackApi.callsOf("chat.update").at(-1)?.args;
    expect(stripped?.text).toContain(mutedSuffix);
    expect(blocksOf(stripped)[0]?.accessory).toMatchObject({ action_id: "hedge_unmute_thread" });

    expect((await one.slack.interact(menuClick(owner.user, "mute", "1700000099.000999", replyBlocks))).status).toBe(200);
    expect((await one.slack.interact(menuClick(owner.user, "unknown", "1700000002.000200", replyBlocks))).status).toBe(400);
    expect((await one.slack.interact(menuClick(owner.user, "mute", "1700000002.000200", replyBlocks, { container: { is_ephemeral: true } }))).status).toBe(400);
    expect((await one.slack.interact(menuClick(owner.user, "mute", "1700000002.000200", replyBlocks, { user: { id: owner.user, team_id: team, is_bot: true } }))).status).toBe(400);
    expect((await one.slack.interact(menuClick(owner.user, "mute", "1700000002.000200", replyBlocks, { message: { ts: "1700000002.000200", thread_ts: "1700000000.000999", blocks: replyBlocks } }))).status).toBe(400);
  });

  test("falls back to mark_status when muting a live status whose bot_posts row is missing", async () => {
    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Still running" });
    const statusBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    await database`DELETE FROM bot_posts WHERE message_ts = ${"1700000001.000200"}`;

    expect(await clicked(one, "chat.update", () => one.slack.interact(menuClick(owner.user, "mute", "1700000001.000200", statusBlocks)))).toBe(200);
    expect(await database`SELECT muted FROM muted_threads`).toEqual([{ muted: 1 }]);
    expect(blocksOf(one.slackApi.callsOf("chat.update").at(-1)?.args)[0]?.accessory).toMatchObject({ action_id: "hedge_unmute_thread" });
  });

  test("falls back to ephemeral muted note when a status overflow click carries a stale revision", async () => {
    const { one, hub } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "First" });
    const staleBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    one.clock.advance(6_000);
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Second" });
    const updatesBefore = one.slackApi.callsOf("chat.update").length;

    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(menuClick(owner.user, "mute", "1700000001.000200", staleBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(updatesBefore);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: owner.user, text: muteText.muted, thread_ts: root });
  });

  test("broadcasts an owner's reply from the overflow menu and refuses status messages, teammates, and bots", async () => {
    const { one, hub } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    const statusBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, id, { action: "post", text: "Answer" });
    const replyBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);

    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(menuClick(owner.user, "broadcast", "1700000001.000200", statusBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: owner.user, text: channelPostsText.notReply });

    expect(await clicked(one, "chat.postEphemeral", () => one.slack.interact(menuClick(teammate.user, "broadcast", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ user: teammate.user, text: channelPostsText.notOwnReply });

    expect((await one.slack.interact(menuClick(owner.user, "broadcast", "1700000002.000200", replyBlocks, { user: { id: owner.user, team_id: team, is_bot: true } }))).status).toBe(400);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);

    expect(await clicked(one, "chat.update", () => one.slack.interact(menuClick(owner.user, "broadcast", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.update").map((call) => call.args)).toEqual([{ channel, ts: "1700000002.000200", reply_broadcast: "true" }]);
  });
});

describe("removing a Hedge message from the overflow menu", () => {
  async function posted() {
    const { one, hub, database } = await setup();
    const id = await mark(one, hub);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000001.000200" });
    await write(hub, id, { action: "status", statusKey: statusKey(1), text: "Working" });
    const statusBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts: "1700000002.000200" });
    await write(hub, id, { action: "post", text: "Answer" });
    const replyBlocks = blocksOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args);
    return { one, hub, id, database, statusBlocks, replyBlocks };
  }
  const deletes = (one: TestRouter) => one.slackApi.callsOf("chat.delete").map((call) => call.args);
  const notes = (one: TestRouter) => one.slackApi.callsOf("chat.postEphemeral").map((call) => [call.args.user, call.args.text]);
  const noteAfter = (one: TestRouter, run: () => Promise<Response>) => clicked(one, "chat.postEphemeral", run);

  test("deletes the owner's reply and live status, also when the status lost its bot_posts row, and tells nobody", async () => {
    const { one, database, statusBlocks, replyBlocks } = await posted();
    expect(optionsOf(one.slackApi.callsOf("chat.postMessage").at(-1)?.args)).toEqual(["broadcast", "mute", "remove"]);
    expect(await clicked(one, "chat.delete", () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    await database`DELETE FROM bot_posts WHERE message_ts = '1700000001.000200'`;
    expect(await clicked(one, "chat.delete", () => one.slack.interact(menuClick(owner.user, "remove", "1700000001.000200", statusBlocks)))).toBe(200);
    expect(deletes(one)).toEqual([
      { channel, ts: "1700000002.000200" },
      { channel, ts: "1700000001.000200" },
    ]);
    expect(await noteAfter(one, () => one.slack.interact(menuClick(teammate.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(notes(one).map(([user]) => user)).toEqual([teammate.user]);
  });

  test("refuses a teammate, a message Hedge did not post, and a click from another thread with a private note, and an outside user or a bot outright", async () => {
    const { one, replyBlocks } = await posted();
    expect(await noteAfter(one, () => one.slack.interact(menuClick(teammate.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).toMatchObject({ channel, user: teammate.user, thread_ts: root, text: "Only the person whose Hedge posted this message can remove it (within 32 days)." });
    expect(await noteAfter(one, () => one.slack.interact(menuClick(owner.user, "remove", "1700000099.000999", replyBlocks)))).toBe(200);
    expect(await noteAfter(one, () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks, { message: { ts: "1700000002.000200", thread_ts: "1700000000.000999", blocks: replyBlocks } })))).toBe(200);
    expect(notes(one)).toEqual([
      [teammate.user, channelPostsText.notOwnMessage],
      [owner.user, channelPostsText.notOwnMessage],
      [owner.user, channelPostsText.notOwnMessage],
    ]);
    const outsider = { id: "U0000000009", team_id: "T0000000009" };
    expect((await one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks, { user: outsider, is_ext_shared_channel: true }))).status).toBe(400);
    expect((await one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks, { user: { id: owner.user, team_id: team, is_bot: true } }))).status).toBe(400);
    expect(deletes(one)).toEqual([]);
  });

  test("says nothing when the message is already gone, and tells the owner when Slack may or may not have deleted it", async () => {
    const { one, replyBlocks } = await posted();
    const remove = () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks));
    one.slackApi.answerBot("chat.delete", { ok: false, error: "message_not_found" });
    one.slackApi.answerBot("chat.delete", { ok: false, error: "fatal_error" });
    one.slackApi.answerBot("chat.delete", { ok: false, error: "cant_delete_message" });
    expect(await clicked(one, "chat.delete", remove)).toBe(200);
    expect(await noteAfter(one, remove)).toBe(200);
    expect(await noteAfter(one, remove)).toBe(200);
    expect(deletes(one)).toHaveLength(3);
    expect(notes(one)).toEqual([
      [owner.user, "Slack did not confirm whether this message was removed. Check the thread before you try again."],
      [owner.user, "Hedge could not remove this message. Try again in a minute."],
    ]);
  });

  test("waits out Slack's Retry-After before it deletes again, and deletes a repeated click only once", async () => {
    const { one, replyBlocks } = await posted();
    const once = menuClick(owner.user, "remove", "1700000002.000200", replyBlocks);
    one.slackApi.answerBot("chat.delete", { ok: false, error: "ratelimited" }, 429, { "retry-after": "30" });
    expect(await noteAfter(one, () => one.slack.interact(once))).toBe(200);
    expect((await one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks, { trigger_id: once.trigger_id }))).status).toBe(200);
    one.clock.advance(29_000);
    expect(await noteAfter(one, () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(deletes(one)).toHaveLength(1);
    expect(notes(one)).toEqual([
      [owner.user, channelPostsText.removeFailed],
      [owner.user, channelPostsText.removeFailed],
    ]);
    one.clock.advance(1_000);
    expect(await clicked(one, "chat.delete", () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(deletes(one)).toHaveLength(2);
  });

  test("tells the owner Slack did not confirm when the write budget runs out while Slack deletes", async () => {
    const { one, replyBlocks } = await posted();
    const deleting = one.slackApi.holdBot("chat.delete");
    expect((await one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks))).status).toBe(200);
    await deleting.callArrived;
    const noted = one.slackApi.holdBot("chat.postEphemeral");
    one.clock.advance(writeBudgetMs);
    await noted.callArrived;
    noted.release();
    deleting.release();
    expect(notes(one)).toEqual([[owner.user, channelPostsText.removeUnconfirmed]]);
  });

  test("waits for an edit in the same thread before it deletes", async () => {
    const { one, hub, id, replyBlocks } = await posted();
    const updating = one.slackApi.holdBot("chat.update");
    hub.send({ type: "write", requestId: "held-edit", id, action: "edit", ts: "1700000002.000200", text: "Edited answer" });
    await updating.callArrived;
    const deleting = one.slackApi.holdBot("chat.delete");
    expect((await one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks))).status).toBe(200);
    expect(await noteAfter(one, () => one.slack.interact(menuClick(teammate.user, "remove", "1700000002.000200", replyBlocks)))).toBe(200);
    expect(deletes(one)).toEqual([]);
    updating.release();
    await deleting.callArrived;
    deleting.release();
    expect(deletes(one)).toEqual([{ channel, ts: "1700000002.000200" }]);
  });

  test("deletes on the channel's new ID after Slack moved the channel", async () => {
    const { one, replyBlocks } = await posted();
    const moved = "C0000000002";
    expect((await one.slack.send(channelIdChanged(team, channel, moved, "1700000000.000700"))).status).toBe(200);
    expect(await clicked(one, "chat.delete", () => one.slack.interact(menuClick(owner.user, "remove", "1700000002.000200", replyBlocks, { channel: { id: moved, name: "general" }, container: { type: "message", message_ts: "1700000002.000200", channel_id: moved, is_ephemeral: false, thread_ts: root } })))).toBe(200);
    expect(deletes(one)).toEqual([{ channel: moved, ts: "1700000002.000200" }]);
  });
});

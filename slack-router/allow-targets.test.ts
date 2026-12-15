import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { allowRevokeAction, allowRevokeKeyOf, allowRevokeLifetimeMs, readAllowRevoke, signAllowRevoke, type AllowRevokeButton } from "./allow-button.ts";
import { allowRevokeLimits, allowRevokeText, createAllowRevokes } from "./allow-revokes.ts";
import { allowStoreCases, openAllowStore } from "./allow-store-cases.ts";
import { channelPostsText } from "./channel-posts.ts";
import { createCounts } from "./counts.ts";
import { channelIdChanged, messageShortcut, muteClick, reactionAdded, threadSuggestion, viewSubmission } from "./fake-slack.ts";
import { clickDeadlineMs } from "./home.ts";
import { messageMenuAction } from "./message-menu.ts";
import { issuedAtOf, muteKeyOf } from "./mute-button.ts";
import { allowCallback, allowText } from "./shortcuts.ts";
import type { SlackAnswer } from "./slack-api.ts";
import { markLifetimeMs, type AllowRevoke, type Store } from "./store.ts";
import { connectPairedHub, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";
import { allowActionDeniedMessage, allowNotOwnedPostMessage, allowReceiptMs, allowThreadOnlyMessage, allowTopLevelOnlyMessage, broadcastEditDenied, messageGone, mutedByOwner, revokedByOwnerMessage, threadTargetDeniedMessage } from "./writes.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-allow-"));
let databases = 0;
const databaseFile = () => `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const close of closers.splice(0)) await close();
  for (const sql of opened.splice(0)) await sql.close();
});

const beside = (url: string) => {
  const sql = new SQL(url);
  opened.push(sql);
  return sql;
};

allowStoreCases("SQLite", async (before) => {
  const url = databaseFile();
  const sql = beside(url);
  await before?.(sql);
  const harness = await openAllowStore(url, sql);
  closers.push(harness.store.close);
  return harness;
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const other = { team, user: "U0000000002" };
const channel = "C0000000001";
const rootTs = "1700000000.000100";
const capable = { writes: true, shortcuts: true, replyEdit: true, allowTargets: true };
const capableThreads = { ...capable, channelThreads: true };
const messageText = "The build fails on main";
const infoView = (title: string, body: string) => ({ type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [{ type: "section", text: { type: "mrkdwn", text: body, verbatim: true } }] });
const replacedBy = (title: string, body: string) => ({ status: 200, body: { response_action: "update", view: infoView(title, body) } });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const databaseUrl = databaseFile();
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, ...settings });
  started.push(one);
  const database = beside(databaseUrl);
  return { one, database, databaseUrl, key: allowRevokeKeyOf(muteKeyOf(one.credentialKey)) };
}

async function allowHub(one: TestRouter, database: SQL, who = person, features: Record<string, boolean> = capable) {
  const connected = await connectPairedHub(one, { ...who, ...features });
  await database`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${who.user}`;
  return connected;
}

let triggers = 0;
const freshTrigger = () => `${1_000_000_200_000 + (triggers += 1)}.1000000000001.0123456789abcdef0123456789abcdef`;
let views = 0;
const freshViewId = () => `V${String(1_000 + (views += 1)).padStart(10, "0")}`;

const allowShortcut = (who: { user: string }, message: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => messageShortcut(team, who.user, message, { callback_id: allowCallback, trigger_id: freshTrigger(), ...overrides });

type View = Record<string, unknown> & { private_metadata?: string; blocks: Record<string, unknown>[] };
async function openAllow(one: TestRouter, who: { user: string } = person, message: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  const before = one.slackApi.callsOf("views.open").length;
  const response = await one.slack.interact(allowShortcut(who, message, overrides));
  const calls = one.slackApi.callsOf("views.open");
  const view = calls.length > before ? (JSON.parse(calls.at(-1)?.args.view ?? "{}") as View) : undefined;
  return { status: response.status, view, nonce: view?.private_metadata ?? "" };
}

const asAllow = <T extends { view: Record<string, unknown> }>(payload: T, values?: Record<string, unknown>) => ({ ...payload, view: { ...payload.view, callback_id: allowCallback, title: { type: "plain_text", text: "Allow Hedge to post here", emoji: true }, ...(values ? { state: { values } } : {}) } });
const allowSuggestion = (who: { user: string }, nonce: string, value = "", overrides: Record<string, unknown> = {}) => asAllow(threadSuggestion(team, who.user, nonce, value, overrides));
type Fields = { viewId?: string; target?: string | null; mode?: string | null };
const allowSubmission = (who: { user: string }, nonce: string, { viewId = "V0000000002", target = "thread-1", mode = "thread" }: Fields = {}, overrides: Record<string, unknown> = {}) =>
  asAllow(viewSubmission(team, who.user, nonce, { viewId }, overrides), {
    hedge_target_block: { hedge_target_thread: { type: "external_select", selected_option: target === null ? null : { text: { type: "plain_text", text: "Fix the build", emoji: true }, value: target } } },
    hedge_allow_mode_block: { hedge_allow_mode: { type: "radio_buttons", selected_option: mode === null ? null : { text: { type: "plain_text", text: "This Slack thread", emoji: true }, value: mode } } },
  });

async function submitAllow(one: TestRouter, who: { user: string }, nonce: string, fields: Fields = {}, overrides: Record<string, unknown> = {}) {
  const response = await one.slack.interact(allowSubmission(who, nonce, fields, overrides));
  const body = await response.text();
  return { status: response.status, body: body === "" ? undefined : JSON.parse(body) };
}

async function granted(one: TestRouter, hub: TestHub, { who = person, mode = "thread", target = "thread-1", message = {} as Record<string, unknown>, overrides = {} as Record<string, unknown> } = {}) {
  const { nonce } = await openAllow(one, who, message, overrides);
  expect(nonce).not.toBe("");
  const viewId = freshViewId();
  expect(await submitAllow(one, who, nonce, { viewId, target, mode })).toEqual({ status: 200, body: undefined });
  const event = await hub.nextOf("event");
  expect(event.id).toBe(`allow:${viewId}`);
  hub.claim(event.id);
  expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.id, granted: true });
  return event.id;
}

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: answered, ...written } = await hub.nextOf("written");
  expect(answered).toBe(requestId);
  return written;
}

const nextIsEventFor = async (one: TestRouter, hub: TestHub, who: { user: string } = person) => {
  const event = reactionAdded(team, who.user);
  await one.slack.send(event);
  expect((await hub.nextOf("event")).id).toBe(event.event_id);
};

const argsOf = (one: TestRouter, method: string) => one.slackApi.callsOf(method).at(-1)?.args ?? {};
const answerPost = (one: TestRouter, ts: string) => one.slackApi.answerBot("chat.postMessage", { ok: true, channel, ts, message: { type: "message", ts } });
const revokeElementsOf = (args: Record<string, string>) => (JSON.parse(args.blocks ?? "[]") as { type: string; elements?: { action_id: string; value: string; style?: string; text: { text: string } }[] }[]).find((block) => block.type === "actions")?.elements ?? [];

const revokeClick = (who: { user: string }, value: string, overrides: Record<string, unknown> = {}) =>
  muteClick(team, who.user, value, "1700000005.000100", { actions: [{ type: "button", action_id: allowRevokeAction, block_id: "bA1", value, action_ts: "1700000005.000100", text: { type: "plain_text", text: "Revoke access", emoji: true } }], ...overrides });

async function told<T>(one: TestRouter, method: string, act: () => Promise<T>) {
  const held = one.slackApi.holdBot(method);
  const acted = await act();
  await held.callArrived;
  held.release();
  return { acted, args: argsOf(one, method) };
}

async function revokeButton(one: TestRouter, hub: TestHub, id: string) {
  expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "You can revoke this grant." }], revokeButton: true })).toEqual({ ok: true });
  const [element] = revokeElementsOf(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args ?? {});
  return element?.value ?? "";
}

describe("Allow Hedge to post here: the hub's ability", () => {
  test("ready names allowTargets only for a hub that offered it with writes, reply edits and shortcuts", async () => {
    const { one } = await setup();
    expect((await connectPairedHub(one, { ...person, ...capable })).first).toMatchObject({ type: "ready", shortcuts: true, replyEdit: true, allowTargets: true });
    for (const [index, features] of [{ ...capable, replyEdit: false }, { ...capable, shortcuts: false }, { ...capable, writes: false }, { ...capable, allowTargets: false }].entries()) {
      const { first } = await connectPairedHub(one, { team, user: `U00000001${index}0`, ...features });
      expect(first.type).toBe("ready");
      expect(first).not.toHaveProperty("allowTargets");
    }
  });

  test("a hub without allowTargets has its allow claims refused and its allow writes called invalid", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, { writes: true, shortcuts: true, replyEdit: true });
    hub.claim("allow:V0000000091");
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: "allow:V0000000091", granted: false });
    expect(await write(hub, "allow:V0000000091", { action: "post", text: "hi" })).toEqual({ ok: false, code: "invalid" });
    expect(await database`SELECT id FROM allow_marks`).toEqual([]);
  });

  test("a hub that took a grant's event but lost allowTargets cannot claim it", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    const viewId = freshViewId();
    await submitAllow(one, person, nonce, { viewId });
    expect((await first.hub.nextOf("event")).id).toBe(`allow:${viewId}`);
    await first.hub.close();
    const { hub } = await allowHub(one, database, person, { writes: true, shortcuts: true, replyEdit: true });
    hub.claim(`allow:${viewId}`);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: `allow:${viewId}`, granted: false });
    expect(await database`SELECT id FROM allow_marks`).toEqual([]);
  });

  test("the Events API never delivers an event whose id has the allow prefix", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    await one.slack.send(reactionAdded(team, person.user, { event_id: "allow:V0000000001" }));
    await nextIsEventFor(one, hub);
  });

  test("a revoke button is refused for a mark that is no grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const event = reactionAdded(team, person.user);
    await one.slack.send(event);
    await hub.nextOf("event");
    hub.claim(event.event_id);
    await hub.nextOf("claimed");
    expect(await write(hub, event.event_id, { action: "ephemeral", parts: [{ text: "hi" }], revokeButton: true })).toEqual({ ok: false, code: "invalid" });
    expect(await write(hub, event.event_id, { action: "ephemeral", parts: [{ text: "hi" }], revokeButton: "yes" })).toEqual({ ok: false, code: "invalid" });
  });
});

describe("opening Allow Hedge to post here", () => {
  test("opens the grant dialog without the clicked message's text and without asking Slack for it", async () => {
    const { one, database } = await setup();
    await allowHub(one, database);
    const { status, view, nonce } = await openAllow(one, person, { text: messageText });
    expect(status).toBe(200);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(view).toMatchObject({ type: "modal", callback_id: allowCallback, title: { type: "plain_text", text: "Allow Hedge to post here" }, submit: { type: "plain_text", text: "Allow for 25h" }, close: { type: "plain_text", text: "Close" } });
    expect(JSON.stringify(view)).not.toContain(messageText);
    const [preview, target, mode] = view?.blocks ?? [];
    expect(preview).toMatchObject({ type: "section" });
    expect(target).toMatchObject({ type: "input", block_id: "hedge_target_block", element: { type: "external_select", action_id: "hedge_target_thread" } });
    expect(mode).toEqual({
      type: "input",
      block_id: "hedge_allow_mode_block",
      optional: false,
      label: { type: "plain_text", text: "Where may Hedge post?" },
      element: { type: "radio_buttons", action_id: "hedge_allow_mode", options: [{ text: { type: "plain_text", text: "This Slack thread" }, value: "thread" }, { text: { type: "plain_text", text: "Top-level posts in this channel" }, value: "channel" }] },
    });
    expect(one.slackApi.callsOf("reactions.get")).toEqual([]);
  });

  test.each([
    ["a direct message", { channel: { id: "D0000000001", name: "directmessage" } }, allowText.directMessage],
    ["a channel the payload calls external shared", { is_ext_shared_channel: true }, allowText.externalShared],
    ["a channel that says it is external shared", { channel: { id: channel, name: "shared", is_ext_shared: true } }, allowText.externalShared],
  ])("refuses %s with a Not supported dialog", async (_case, overrides, body) => {
    const { one, database } = await setup();
    await allowHub(one, database);
    const { view } = await openAllow(one, person, {}, overrides);
    expect(view).toEqual(infoView("Not supported", body) as unknown as View);
  });

  test.each([
    ["a person of another workspace", { user: { id: other.user, username: "someone", name: "someone", team_id: "T0000000009" }, is_ext_shared_channel: true }],
    ["a bot", { user: { id: other.user, username: "bot", name: "bot", team_id: team, is_bot: true } }],
    ["a payload from a bot", { bot_id: "B0000000001" }],
  ])("ignores %s at every allow endpoint", async (_case, overrides) => {
    const { one, database, key } = await setup();
    const { hub } = await allowHub(one, database);
    const { status, view } = await openAllow(one, person, {}, overrides);
    expect([status, view]).toEqual([400, undefined]);
    const { nonce } = await openAllow(one);
    const suggestion = await one.slack.interact(allowSuggestion(person, nonce, "", overrides));
    expect(await suggestion.json()).toEqual({ options: [] });
    expect((await submitAllow(one, person, nonce, {}, overrides)).status).toBe(400);
    const value = signAllowRevoke(key, { team, user: person.user, channel, suffix: "V0000000001", issuedAt: issuedAtOf(one.clock.now()) });
    expect((await one.slack.interact(revokeClick(person, value, overrides))).status).toBe(400);
    await nextIsEventFor(one, hub);
  });

  test("tells a router without visible replies, a person who turned them off, an older hub and an offline hub why it cannot open", async () => {
    const closed = await setup({ allowVisibleReplies: false });
    await allowHub(closed.one, closed.database);
    expect((await openAllow(closed.one)).view).toEqual(infoView("Hedge", channelPostsText.notAllowed) as unknown as View);
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect((await openAllow(one)).view).toEqual(infoView("Hedge", channelPostsText.optedOut) as unknown as View);
    await database`UPDATE user_settings SET visible_replies = 1`;
    await hub.close();
    const older = await allowHub(one, database, person, { writes: true, shortcuts: true, replyEdit: true });
    expect((await openAllow(one)).view).toEqual(infoView("Hedge", allowText.older) as unknown as View);
    await older.hub.close();
    expect((await openAllow(one)).view).toEqual(infoView("Hedge", "Your Hedge hub is offline. Start your hub and try again.") as unknown as View);
  });
});

describe("suggesting threads for a grant", () => {
  test("asks the hub only for threads that can reply, and keeps grant and route dialogs apart", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    const reply = one.slack.interact(allowSuggestion(person, nonce, "build"));
    const query = await hub.nextOf("list-threads");
    expect(query).toMatchObject({ type: "list-threads", query: "build", replyableOnly: true });
    hub.send({ type: "threads-list", requestId: query.requestId, options: [{ value: "thread-1", label: "Fix the build" }] });
    expect(await (await reply).json()).toEqual({ options: [{ text: { type: "plain_text", text: "Fix the build", emoji: true }, value: "thread-1" }] });
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, "route"))).json()).toEqual({ options: [] });
    expect(await submitAllow(one, person, "not-a-nonce")).toEqual(replacedBy("Expired", allowText.expired));
    const routed = await one.slack.interact(viewSubmission(team, person.user, nonce, { viewId: freshViewId() }));
    expect((await routed.json()).view.blocks[0].text.text).toContain("Send to Hedge thread");
    await nextIsEventFor(one, hub);
  });
});

describe("submitting a grant", () => {
  test("sends the hub a grant without message text and claims it into allow_marks", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one, person, { text: messageText });
    const viewId = freshViewId();
    expect(await submitAllow(one, person, nonce, { viewId, target: "thread-7", mode: "thread" })).toEqual({ status: 200, body: undefined });
    const event = await hub.nextOf("event");
    const submittedAt = Math.floor(one.clock.now() / 1000);
    expect(event).toEqual({ type: "event", id: `allow:${viewId}`, team, event: { type: allowCallback, team, user: person.user, channel, ts: rootTs, mode: "thread", target: "thread-7", submitted_at: submittedAt, expires_at: submittedAt * 1000 + markLifetimeMs } });
    expect(JSON.stringify(event)).not.toContain(messageText);
    hub.claim(event.id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.id, granted: true });
    const rows = await database`SELECT channel, ts, thread_ts, mode, target, revoked FROM allow_marks`;
    expect(rows).toEqual([{ channel, ts: rootTs, thread_ts: "", mode: "thread", target: "thread-7", revoked: 0 }]);
    expect(JSON.stringify(await database`SELECT * FROM allow_marks`)).not.toContain(messageText);
    expect(await database`SELECT id FROM shortcut_marks UNION ALL SELECT id FROM marks`).toEqual([]);
  });

  test("a channel grant on a reply names no thread", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one, person, { ts: "1700000000.000300", thread_ts: rootTs });
    await submitAllow(one, person, nonce, { viewId: freshViewId(), mode: "channel" });
    expect((await hub.nextOf("event")).event).not.toHaveProperty("thread_ts");
  });

  test.each([
    ["no thread", { target: null }, "hedge_target_block", "Pick an open thread."],
    ["a thread value with a slash", { target: "env-1/thread-1" }, "hedge_target_block", "Pick an open thread."],
    ["no place", { mode: null }, "hedge_allow_mode_block", allowText.pickMode],
    ["an unknown place", { mode: "everywhere" }, "hedge_allow_mode_block", allowText.pickMode],
  ])("a submission with %s gets a field error and keeps its dialog", async (_case, fields, block, message) => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    const viewId = freshViewId();
    expect(await submitAllow(one, person, nonce, { viewId, ...fields })).toEqual({ status: 200, body: { response_action: "errors", errors: { [block]: message } } });
    expect((await submitAllow(one, person, nonce, { viewId })).body).toBeUndefined();
    expect((await hub.nextOf("event")).id).toBe(`allow:${viewId}`);
  });

  test("a muted thread refuses a thread grant but not a channel grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${rootTs}, 1, 1, ${one.clock.now()})`;
    const first = await openAllow(one);
    expect(await submitAllow(one, person, first.nonce, { viewId: freshViewId(), mode: "thread" })).toEqual(replacedBy("Thread is muted", allowText.muted));
    const second = await openAllow(one);
    const viewId = freshViewId();
    expect((await submitAllow(one, person, second.nonce, { viewId, mode: "channel" })).body).toBeUndefined();
    expect((await hub.nextOf("event")).id).toBe(`allow:${viewId}`);
  });

  test("visible replies turned off after opening refuse the grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await submitAllow(one, person, nonce, { viewId: freshViewId() })).toEqual(replacedBy("Hedge", channelPostsText.optedOut));
    await nextIsEventFor(one, hub);
  });

  test("a hub that lost allowTargets after the dialog opened is told to update", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    await first.hub.close();
    const { hub } = await allowHub(one, database, person, { writes: true, shortcuts: true, replyEdit: true });
    expect(await submitAllow(one, person, nonce, { viewId: freshViewId() })).toEqual(replacedBy("Hedge", allowText.older));
    await nextIsEventFor(one, hub);
  });

  test("a dialog submitted again sends one grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    const viewId = freshViewId();
    const answers = await Promise.all([submitAllow(one, person, nonce, { viewId }), submitAllow(one, person, nonce, { viewId }, { trigger_id: freshTrigger() })]);
    expect(answers).toEqual([{ status: 200, body: undefined }, { status: 200, body: undefined }]);
    expect(await submitAllow(one, person, nonce, { viewId }, { trigger_id: freshTrigger() })).toEqual({ status: 200, body: undefined });
    expect((await hub.nextOf("event")).id).toBe(`allow:${viewId}`);
    await nextIsEventFor(one, hub);
  });

  test("a grant submitted while the hub is briefly away is delivered on reconnect and claims its place", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database);
    const { nonce } = await openAllow(one);
    await first.hub.close();
    const viewId = freshViewId();
    expect((await submitAllow(one, person, nonce, { viewId, mode: "channel" })).body).toBeUndefined();
    const { hub } = await allowHub(one, database);
    const event = await hub.nextOf("event");
    expect(event.id).toBe(`allow:${viewId}`);
    hub.claim(event.id);
    expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
    expect(await database`SELECT mode, thread_ts FROM allow_marks`).toEqual([{ mode: "channel", thread_ts: "" }]);
  });
});

describe("writing under a grant", () => {
  test("a thread grant posts into the thread and remembers the post apart from Hedge's own posts", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    expect(await write(hub, id, { action: "post", text: "Build fixed" })).toMatchObject({ ok: true });
    const args = argsOf(one, "chat.postMessage");
    expect([args.channel, args.thread_ts, args.reply_broadcast]).toEqual([channel, rootTs, "false"]);
    expect(await database`SELECT channel, message_ts, user_id, mode, root_ts, target FROM allow_posts`).toEqual([{ channel, message_ts: "1700000001.000200", user_id: person.user, mode: "thread", root_ts: rootTs, target: "thread-1" }]);
    expect(await database`SELECT message_ts FROM bot_posts`).toEqual([]);
    expect(one.slackApi.callsOf("reactions.get")).toEqual([]);
  });

  test("a channel grant posts at the top level of the channel", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub, { mode: "channel", message: { ts: "1700000000.000300", thread_ts: rootTs } });
    expect(await write(hub, id, { action: "post", text: "Deploy done" })).toMatchObject({ ok: true });
    const args = argsOf(one, "chat.postMessage");
    expect(args.channel).toBe(channel);
    expect(args).not.toHaveProperty("thread_ts");
    expect(args).not.toHaveProperty("reply_broadcast");
    expect(await database`SELECT mode, root_ts FROM allow_posts`).toEqual([{ mode: "channel", root_ts: "" }]);
  });

  test.each([
    ["a reaction", { action: "react", emoji: "eyes" }],
    ["a removed reaction", { action: "unreact", emoji: "eyes" }],
    ["an agent reaction", { action: "agent-react", emoji: "wave" }],
    ["a status", { action: "status", statusKey: "1".padStart(32, "0"), text: "Working" }],
  ])("a grant refuses %s", async (_case, action) => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const before = one.slackApi.botCalls.length;
    expect(await write(hub, id, action)).toEqual({ ok: false, code: "denied", message: allowActionDeniedMessage });
    expect(one.slackApi.botCalls.length).toBe(before);
  });

  test("a grant refuses a channel-shared reply and the mute and channel-post buttons", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, { ...capable, broadcast: true, threadMute: true });
    const id = await granted(one, hub);
    for (const action of [{ action: "post", text: "hi", broadcast: true }, { action: "ephemeral", parts: [{ text: "hi" }], muteButton: true }, { action: "ephemeral", parts: [{ text: "hi" }], broadcastButton: true }, { action: "unmute", unmuteKey: "a".repeat(32) }]) {
      const written = await write(hub, id, action);
      expect(written.ok).toBe(false);
    }
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "plain" }] })).toEqual({ ok: true });
  });

  test("edits its own grant posts only", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    answerPost(one, "1700000003.000100");
    expect(await write(hub, id, { action: "post", text: "first" })).toMatchObject({ ok: true });
    expect(await write(hub, id, { action: "edit", ts: "1700000003.000100", text: "second" })).toEqual({ ok: true, ts: "1700000003.000100" });
    expect(argsOf(one, "chat.update")).toMatchObject({ channel, ts: "1700000003.000100" });
    const updates = one.slackApi.callsOf("chat.update").length;
    await database`INSERT INTO bot_posts (team, channel, message_ts, user_id, root_ts, kind, created_at) VALUES (${team}, ${channel}, '1700000004.000100', ${person.user}, ${rootTs}, 'post', ${one.clock.now()})`;
    await database`INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at) VALUES (${team}, ${channel}, '1700000004.000200', ${person.user}, 'thread', ${rootTs}, 'thread-2', ${one.clock.now()})`;
    await database`INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at) VALUES (${team}, ${channel}, '1700000004.000300', ${other.user}, 'thread', ${rootTs}, 'thread-1', ${one.clock.now()})`;
    for (const ts of ["1700000004.000100", "1700000004.000200", "1700000004.000300", "1700000004.000400"]) {
      expect(await write(hub, id, { action: "edit", ts, text: "taken over" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });
    }
    expect(one.slackApi.callsOf("chat.update").length).toBe(updates);
  });

  test("forgets a grant post that Slack no longer has", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    await write(hub, id, { action: "post", text: "first" });
    one.slackApi.answerBot("chat.update", { ok: false, error: "message_not_found" });
    expect(await write(hub, id, { action: "edit", ts: "1700000001.000200", text: "second" })).toMatchObject({ ok: false, code: "denied" });
    expect(await database`SELECT message_ts FROM allow_posts`).toEqual([]);
  });

  test("a muted thread stops a thread grant but not a channel grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const thread = await granted(one, hub);
    const top = await granted(one, hub, { mode: "channel" });
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${rootTs}, 1, 1, ${one.clock.now()})`;
    expect(await write(hub, thread, { action: "post", text: "hi" })).toMatchObject({ ok: false, code: "denied" });
    expect(await write(hub, top, { action: "post", text: "hi" })).toMatchObject({ ok: true });
  });

  test("visible replies turned off, the end of the 25 hours and a new pairing all stop a grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    await database`UPDATE user_settings SET visible_replies = 0`;
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
    await database`UPDATE user_settings SET visible_replies = 1`;
    one.clock.advance(markLifetimeMs);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
  });

  test("follows a channel move for posts and edits", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub, { mode: "channel" });
    await write(hub, id, { action: "post", text: "first" });
    expect((await one.slack.send(channelIdChanged(team, channel, "C0000000002", "1700000000.000700"))).status).toBe(200);
    expect(await database`SELECT channel FROM allow_posts`).toEqual([{ channel: "C0000000002" }]);
    one.clock.advance(5_000);
    expect(await write(hub, id, { action: "edit", ts: "1700000001.000200", text: "second" })).toEqual({ ok: true, ts: "1700000001.000200" });
    expect(argsOf(one, "chat.update").channel).toBe("C0000000002");
    answerPost(one, "1700000006.000100");
    expect(await write(hub, id, { action: "post", text: "third" })).toMatchObject({ ok: true });
    expect(argsOf(one, "chat.postMessage").channel).toBe("C0000000002");
  });

  test("channelThreads negotiates only alongside allowTargets and updates the modal copy for capable hubs", async () => {
    const { one, database } = await setup();
    expect((await connectPairedHub(one, { ...person, ...capableThreads })).first).toMatchObject({ type: "ready", allowTargets: true, channelThreads: true });
    await database`UPDATE user_settings SET visible_replies = 1 WHERE user_id = ${person.user}`;
    const { view } = await openAllow(one);
    expect(view?.blocks[2]).toMatchObject({
      element: { options: [{ text: { text: "This Slack thread" }, value: "thread" }, { text: { text: "This channel and its threads" }, value: "channel" }] },
    });
    const withoutAllow = await connectPairedHub(one, { ...other, writes: true, shortcuts: true, replyEdit: true, channelThreads: true });
    expect(withoutAllow.first).not.toHaveProperty("channelThreads");
  });

  test("a buffered channel-and-threads grant waits for a channelThreads hub, never replays to an older hub, and emits include_threads", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database, person, capableThreads);
    const { nonce } = await openAllow(one);
    const viewId = freshViewId();
    expect((await submitAllow(one, person, nonce, { viewId, mode: "channel" })).body).toBeUndefined();
    const initial = await first.hub.nextOf("event");
    expect(initial.event).toMatchObject({ mode: "channel", include_threads: true });
    await first.hub.close();
    const older = await allowHub(one, database, person, capable);
    older.hub.claim(initial.id);
    expect(await older.hub.nextOf("claimed")).toEqual({ type: "claimed", id: initial.id, granted: false });
    older.hub.send({ type: "ack", id: initial.id });
    const marker = reactionAdded(team, person.user);
    await one.slack.send(marker);
    expect((await older.hub.nextOf("event")).id).toBe(marker.event_id);
    older.hub.send({ type: "ack", id: marker.event_id });
    await older.hub.close();
    const upgraded = await allowHub(one, database, person, capableThreads);
    const replayed = await upgraded.hub.nextOf("event");
    expect(replayed.id).toBe(initial.id);
    expect(replayed.event).toMatchObject({ mode: "channel", include_threads: true });
    upgraded.hub.claim(replayed.id);
    expect(await upgraded.hub.nextOf("claimed")).toEqual({ type: "claimed", id: replayed.id, granted: true });
  });

  test("a hub that downgraded from channelThreads while the dialog was open cannot submit a channel grant", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database, person, capableThreads);
    const { nonce } = await openAllow(one);
    await first.hub.close();
    const { hub } = await allowHub(one, database, person, capable);
    expect(await submitAllow(one, person, nonce, { viewId: freshViewId(), mode: "channel" })).toEqual(replacedBy("Hedge", allowText.older));
    await nextIsEventFor(one, hub);
  });

  test("a hub that upgraded to channelThreads while a top-level dialog was open still receives a top-level-only grant", async () => {
    const { one, database } = await setup();
    const first = await allowHub(one, database, person, capable);
    const { nonce } = await openAllow(one);
    await first.hub.close();
    const { hub } = await allowHub(one, database, person, capableThreads);
    const viewId = freshViewId();
    expect(await submitAllow(one, person, nonce, { viewId, target: "thread-1", mode: "channel" })).toEqual({ status: 200, body: undefined });
    const event = await hub.nextOf("event");
    expect(event.id).toBe(`allow:${viewId}`);
    expect(event.event).not.toHaveProperty("include_threads");
    hub.claim(event.id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: event.id, granted: true });
    expect(await write(hub, event.id, { action: "post", text: "Top only" })).toMatchObject({ ok: true });
    expect(await write(hub, event.id, { action: "post", text: "No threads", threadTs: rootTs })).toEqual({ ok: false, code: "denied", message: allowTopLevelOnlyMessage });
  });

  test("after a router restart, a hub without channelThreads cannot re-claim a live expanded grant", async () => {
    const { one, database, databaseUrl } = await setup();
    const first = await allowHub(one, database, person, capableThreads);
    const id = await granted(one, first.hub, { mode: "channel" });
    await first.hub.close();
    one.stop();
    const restarted = await startTestRouter({ databaseUrl, allowVisibleReplies: true });
    started.push(restarted);
    const downgraded = await connectPairedHub(restarted, { ...person, generation: 1, ...capable });
    downgraded.hub.claim(id);
    expect(await downgraded.hub.nextOf("claimed")).toEqual({ type: "claimed", id, granted: false });
    await downgraded.hub.close();
    const upgraded = await connectPairedHub(restarted, { ...person, generation: 1, ...capableThreads });
    upgraded.hub.claim(id);
    expect(await upgraded.hub.nextOf("claimed")).toEqual({ type: "claimed", id, granted: true });
  });

  test("a channel-and-threads grant posts top-level, starts a new thread on a top-level message, resolves a reply ts to its parent root, and respects mutes on that root", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, capableThreads);
    const mutedForDialog = "1700000011.000100";
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${mutedForDialog}, 1, 1, ${one.clock.now()})`;
    const mutedOpen = await openAllow(one, person, { ts: mutedForDialog, thread_ts: mutedForDialog });
    expect(await submitAllow(one, person, mutedOpen.nonce, { viewId: freshViewId(), mode: "thread" })).toEqual(replacedBy("Thread is muted", "This thread is muted. Unmute it first, or choose This channel and its threads."));
    const id = await granted(one, hub, { mode: "channel" });
    const topTarget = "1700000010.000100";
    const oldRoot = "1690000000.000100";
    const oldReply = "1690000005.000200";
    const mutedRoot = "1695000000.000100";
    const mutedReply = "1695000005.000200";
    one.slackApi.threadReply(oldReply, oldRoot);
    one.slackApi.threadReply(mutedReply, mutedRoot);
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${mutedRoot}, 1, 1, ${one.clock.now()})`;

    answerPost(one, "1700000020.000100");
    expect(await write(hub, id, { action: "post", text: "Top post" })).toEqual({ ok: true, ts: "1700000020.000100" });
    expect(argsOf(one, "chat.postMessage")).not.toHaveProperty("thread_ts");
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(0);

    answerPost(one, "1700000020.000200");
    expect(await write(hub, id, { action: "post", text: "Start thread", threadTs: topTarget })).toEqual({ ok: true, ts: "1700000020.000200" });
    expect(argsOf(one, "chat.postMessage")).toMatchObject({ channel, thread_ts: topTarget, reply_broadcast: "false" });

    answerPost(one, "1700000020.000300");
    expect(await write(hub, id, { action: "post", text: "Old thread reply", threadTs: oldReply })).toEqual({ ok: true, ts: "1700000020.000300" });
    expect(argsOf(one, "chat.postMessage")).toMatchObject({ channel, thread_ts: oldRoot, reply_broadcast: "false" });

    expect(await write(hub, id, { action: "post", text: "Blocked root", threadTs: mutedRoot })).toEqual(mutedByOwner);
    expect(await write(hub, id, { action: "post", text: "Blocked via reply", threadTs: mutedReply })).toEqual(mutedByOwner);

    const foreignChannel = "C0000000099";
    const foreignTs = "1700000099.000100";
    one.slackApi.answerBot("reactions.get", { ok: true, type: "message", channel: foreignChannel, message: { type: "message", user: "U0000000099", text: "foreign", ts: foreignTs, team } });
    expect(await write(hub, id, { action: "post", text: "Foreign", threadTs: foreignTs })).toEqual({ ok: false, code: "unavailable" });
    expect(argsOf(one, "reactions.get")).toEqual({ channel, timestamp: foreignTs });
    one.slackApi.answerBot("reactions.get", { ok: false, error: "message_not_found" });
    expect(await write(hub, id, { action: "post", text: "Missing", threadTs: "1700000099.000200" })).toEqual(messageGone);
    expect(argsOf(one, "reactions.get")).toEqual({ channel, timestamp: "1700000099.000200" });
    expect(one.slackApi.callsOf("chat.postMessage").filter((call) => call.args.channel === foreignChannel)).toEqual([]);

    expect(await database`SELECT message_ts, mode, root_ts FROM allow_posts ORDER BY message_ts`).toEqual([
      { message_ts: "1700000020.000100", mode: "channel", root_ts: "" },
      { message_ts: "1700000020.000200", mode: "thread", root_ts: topTarget },
      { message_ts: "1700000020.000300", mode: "thread", root_ts: oldRoot },
    ]);
  });

  test("channel-and-threads grant stays independent from a thread grant, refuses cross-thread posts on a thread grant, legacy channel grant, and reaction mark", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, capableThreads);
    const channelGrant = await granted(one, hub, { mode: "channel" });
    const threadGrant = await granted(one, hub, { mode: "thread" });
    const otherRoot = "1700000050.000100";
    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${otherRoot}, 1, 1, ${one.clock.now()})`;

    expect(await write(hub, threadGrant, { action: "post", text: "Own root", threadTs: rootTs })).toMatchObject({ ok: true });
    expect(await write(hub, threadGrant, { action: "post", text: "Wrong root", threadTs: otherRoot })).toEqual({ ok: false, code: "denied", message: allowThreadOnlyMessage });
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(0);

    await database`INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, include_threads, target, revoked, generation, claimed_at, expires_at) VALUES ('allow:LEGACY', ${team}, ${person.user}, ${channel}, ${rootTs}, '', 'channel', 0, 'thread-1', 0, 1, ${one.clock.now()}, ${one.clock.now() + markLifetimeMs})`;
    expect(await write(hub, "allow:LEGACY", { action: "post", text: "No threads", threadTs: "1700000060.000100" })).toEqual({ ok: false, code: "denied", message: allowTopLevelOnlyMessage });
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(0);

    const reaction = reactionAdded(team, person.user);
    await one.slack.send(reaction);
    await hub.nextOf("event");
    hub.claim(reaction.event_id);
    await hub.nextOf("claimed");
    expect(await write(hub, reaction.event_id, { action: "post", text: "No thread override", threadTs: "1700000060.000100" })).toEqual({ ok: false, code: "denied", message: threadTargetDeniedMessage });
    expect(one.slackApi.callsOf("reactions.get")).toHaveLength(0);

    expect(await write(hub, channelGrant, { action: "post", text: "Still works in threads", threadTs: "1700000060.000100" })).toMatchObject({ ok: true });
    expect(await write(hub, channelGrant, { action: "post", text: "Both flags", broadcast: true, threadTs: "1700000060.000100" })).toEqual({ ok: false, code: "invalid" });
  });

  test("rejects threadTs as invalid when the hub did not negotiate channelThreads", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, capable);
    const id = await granted(one, hub, { mode: "channel" });
    expect(await write(hub, id, { action: "post", text: "Nope", threadTs: rootTs })).toEqual({ ok: false, code: "invalid" });
  });

  test("a channel-and-threads grant edits its top-level, channel-thread, and same-target thread-grant posts while honoring thread mutes and broadcast locks", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, capableThreads);
    const channelGrant = await granted(one, hub, { mode: "channel" });
    const threadGrant = await granted(one, hub, { mode: "thread" });
    const otherRoot = "1700000070.000100";
    answerPost(one, "1700000071.000100");
    await write(hub, channelGrant, { action: "post", text: "top" });
    answerPost(one, "1700000071.000200");
    await write(hub, channelGrant, { action: "post", text: "in other thread", threadTs: otherRoot });
    answerPost(one, "1700000071.000300");
    await write(hub, threadGrant, { action: "post", text: "in root thread" });

    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000100", text: "top v2" })).toEqual({ ok: true, ts: "1700000071.000100" });
    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000200", text: "other v2" })).toEqual({ ok: true, ts: "1700000071.000200" });
    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000300", text: "root v2" })).toEqual({ ok: true, ts: "1700000071.000300" });
    expect(await write(hub, threadGrant, { action: "edit", ts: "1700000071.000100", text: "cannot edit top" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });
    expect(await write(hub, threadGrant, { action: "edit", ts: "1700000071.000200", text: "cannot edit other" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });

    await database`INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, include_threads, target, revoked, generation, claimed_at, expires_at) VALUES ('allow:LEGACY2', ${team}, ${person.user}, ${channel}, ${rootTs}, '', 'channel', 0, 'thread-1', 0, 1, ${one.clock.now()}, ${one.clock.now() + markLifetimeMs})`;
    expect(await write(hub, "allow:LEGACY2", { action: "edit", ts: "1700000071.000200", text: "legacy cannot edit reply" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });
    expect(await write(hub, "allow:LEGACY2", { action: "edit", ts: "1700000071.000100", text: "legacy edits top" })).toEqual({ ok: true, ts: "1700000071.000100" });

    const foreignChannel = "C0000000099";
    const foreignGrant = await granted(one, hub, { mode: "channel", overrides: { channel: { id: foreignChannel } } });
    answerPost(one, "1700000071.000400");
    await write(hub, foreignGrant, { action: "post", text: "in foreign channel" });
    const updatesBefore = one.slackApi.callsOf("chat.update").length;
    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000400", text: "cross-channel edit" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(updatesBefore);

    await database`INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at) VALUES (${team}, ${person.user}, ${channel}, ${otherRoot}, 1, 1, ${one.clock.now()})`;
    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000200", text: "muted edit" })).toEqual(mutedByOwner);
    expect(await write(hub, threadGrant, { action: "edit", ts: "1700000071.000200", text: "not owned before mute" })).toEqual({ ok: false, code: "denied", message: allowNotOwnedPostMessage });

    const promote = messageShortcut(team, person.user, { bot_id: "B0000000BOT", ts: "1700000071.000300", thread_ts: rootTs, user: undefined }, { callback_id: "hedge_broadcast_reply", trigger_id: freshTrigger() });
    await told(one, "chat.update", () => one.slack.interact(promote));
    expect(await write(hub, channelGrant, { action: "edit", ts: "1700000071.000300", text: "after broadcast" })).toEqual(broadcastEditDenied);
  });

  test("retries reactions.get once when the channel moves concurrently during a threaded channel-grant post", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database, person, capableThreads);
    const id = await granted(one, hub, { mode: "channel" });
    const targetTs = "1700000080.000100";
    const held = one.slackApi.holdBot("reactions.get");
    one.slackApi.answerBot("reactions.get", { ok: false, error: "channel_not_found" });
    const posting = write(hub, id, { action: "post", text: "After move", threadTs: targetTs });
    await held.callArrived;
    await one.slack.send(channelIdChanged(team, channel, "C0000000002", "1700000000.000900"));
    held.release();
    expect(await posting).toMatchObject({ ok: true });
    expect(argsOf(one, "chat.postMessage")).toMatchObject({ channel: "C0000000002", thread_ts: targetTs });
  });
});

describe("sending a reply to the channel", () => {
  const sendToChannel = (who: { user: string }, ts: string) => messageShortcut(team, who.user, { bot_id: "B0000000BOT", ts, thread_ts: rootTs, user: undefined }, { callback_id: "hedge_broadcast_reply", trigger_id: freshTrigger() });
  const grantPostBroadcast = async (database: SQL) => (await database`SELECT broadcast FROM allow_posts`).map((row: { broadcast: number }) => row.broadcast);

  test("shows the owner's thread grant reply in the channel, and then refuses its edits and a second send", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const ts = "1700000001.000200";
    expect(await write(hub, id, { action: "post", text: "Build fixed" })).toEqual({ ok: true, ts });
    const { args } = await told(one, "chat.update", () => one.slack.interact(sendToChannel(person, ts)));
    expect(args).toEqual({ channel, ts, reply_broadcast: "true" });
    expect(await grantPostBroadcast(database)).toEqual([1]);
    expect(await write(hub, id, { action: "edit", ts, text: "Build fixed again" })).toEqual(broadcastEditDenied);
    one.clock.advance(60_000);
    const again = await told(one, "chat.postEphemeral", () => one.slack.interact(sendToChannel(person, ts)));
    expect(again.args.text).toBe(channelPostsText.alreadyBroadcast);
    expect(one.slackApi.callsOf("chat.update")).toHaveLength(1);
  });

  test("refuses a thread grant reply to anyone but its owner", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    await allowHub(one, database, other);
    const id = await granted(one, hub);
    const ts = "1700000001.000200";
    expect(await write(hub, id, { action: "post", text: "Build fixed" })).toEqual({ ok: true, ts });
    const { args } = await told(one, "chat.postEphemeral", () => one.slack.interact(sendToChannel(other, ts)));
    expect([args.user, args.text]).toEqual([other.user, channelPostsText.notOwnReply]);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
    expect(await grantPostBroadcast(database)).toEqual([0]);
  });

  test("refuses a top-level channel grant post", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub, { mode: "channel" });
    const ts = "1700000001.000200";
    expect(await write(hub, id, { action: "post", text: "Build fixed" })).toEqual({ ok: true, ts });
    const shortcut = messageShortcut(team, person.user, { bot_id: "B0000000BOT", ts, user: undefined }, { callback_id: "hedge_broadcast_reply", trigger_id: freshTrigger() });
    const { args } = await told(one, "chat.postEphemeral", () => one.slack.interact(shortcut));
    expect(args.text).toBe(channelPostsText.notOwnReply);
    expect(one.slackApi.callsOf("chat.update")).toEqual([]);
  });

  test("refuses a remembered post that names no thread, which only a top-level grant post could be", async () => {
    const { one, database } = await setup();
    await allowHub(one, database);
    const ts = "1700000009.000100";
    await database`INSERT INTO bot_posts (team, channel, message_ts, user_id, root_ts, kind, created_at) VALUES (${team}, ${channel}, ${ts}, ${person.user}, '', 'post', ${one.clock.now()})`;
    const shortcut = messageShortcut(team, person.user, { bot_id: "B0000000BOT", ts, user: undefined }, { callback_id: "hedge_broadcast_reply", trigger_id: freshTrigger() });
    const { args } = await told(one, "chat.postEphemeral", () => one.slack.interact(shortcut));
    expect(args.text).toBe(channelPostsText.notOwnReply);
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
  });
});

describe("removing a grant post from its overflow menu", () => {
  let removals = 0;
  const removeClick = (who: { user: string }, message: { ts: string; thread_ts?: string; blocks?: unknown }) => {
    removals += 1;
    return muteClick(team, who.user, "", `1700000006.${String(removals).padStart(6, "0")}`, {
      container: { type: "message", message_ts: message.ts, channel_id: channel, is_ephemeral: false },
      trigger_id: freshTrigger(),
      channel: { id: channel, name: "general" },
      message: { type: "message", ...message },
      actions: [{ type: "overflow", action_id: messageMenuAction, block_id: "b1", action_ts: `1700000006.${String(removals).padStart(6, "0")}`, selected_option: { text: { type: "plain_text", text: "Remove message" }, value: "remove" } }],
    });
  };
  const optionsOf = (args: Record<string, string>) => ((JSON.parse(args.blocks ?? "[]") as { accessory?: { options: { value: string }[] } }[])[0]?.accessory?.options ?? []).map((option) => option.value);

  test("a thread grant post and its edit carry a menu that only removes, and only its owner removes it", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    await allowHub(one, database, other);
    const id = await granted(one, hub);
    const ts = "1700000001.000200";
    expect(await write(hub, id, { action: "post", text: "Build fixed" })).toEqual({ ok: true, ts });
    expect(optionsOf(argsOf(one, "chat.postMessage"))).toEqual(["remove"]);
    expect(await write(hub, id, { action: "edit", ts, text: "Build fixed again" })).toEqual({ ok: true, ts });
    expect(optionsOf(argsOf(one, "chat.update"))).toEqual(["remove"]);
    const refused = await told(one, "chat.postEphemeral", () => one.slack.interact(removeClick(other, { ts, thread_ts: rootTs })));
    expect([refused.args.user, refused.args.text]).toEqual([other.user, channelPostsText.notOwnMessage]);
    const removed = await told(one, "chat.delete", () => one.slack.interact(removeClick(person, { ts, thread_ts: rootTs })));
    expect(removed.args).toEqual({ channel, ts });
    expect(one.slackApi.callsOf("chat.delete")).toHaveLength(1);
  });

  test("the owner removes a top-level channel grant post, also once it has replies, but not from another thread", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub, { mode: "channel" });
    answerPost(one, "1700000001.000200");
    await write(hub, id, { action: "post", text: "Deploy done" });
    answerPost(one, "1700000001.000300");
    await write(hub, id, { action: "post", text: "Deploy done again" });
    expect(optionsOf(argsOf(one, "chat.postMessage"))).toEqual(["remove"]);
    const refused = await told(one, "chat.postEphemeral", () => one.slack.interact(removeClick(person, { ts: "1700000001.000200", thread_ts: rootTs })));
    expect(refused.args.text).toBe(channelPostsText.notOwnMessage);
    await told(one, "chat.delete", () => one.slack.interact(removeClick(person, { ts: "1700000001.000200" })));
    await told(one, "chat.delete", () => one.slack.interact(removeClick(person, { ts: "1700000001.000300", thread_ts: "1700000001.000300" })));
    expect(one.slackApi.callsOf("chat.delete").map((call) => call.args)).toEqual([
      { channel, ts: "1700000001.000200" },
      { channel, ts: "1700000001.000300" },
    ]);
  });
});

describe("the Revoke access button", () => {
  test("a grant ephemeral carries a signed danger button and a direct message receipt", async () => {
    const { one, database, key } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    const ephemeralArgs = one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args ?? {};
    const [element] = revokeElementsOf(ephemeralArgs);
    expect(element).toMatchObject({ action_id: allowRevokeAction, style: "danger", text: { text: "Revoke access" } });
    expect(ephemeralArgs.user).toBe(person.user);
    expect(readAllowRevoke(key, team, value)).toEqual({ team, user: person.user, channel, suffix: id.slice("allow:".length), issuedAt: issuedAtOf(one.clock.now()) });
    expect(readAllowRevoke(key, "T0000000009", value)).toBeUndefined();
    const receipt = argsOf(one, "chat.postMessage");
    expect(receipt.channel).toBe(person.user);
    expect(receipt.text).toBe(`For <#${channel}>:\nYou can revoke this grant.`);
    expect(revokeElementsOf(receipt)[0]?.value).toBe(value);
  });

  test("the receipt waits at most its own budget, and the ephemeral still counts as sent", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const held = one.slackApi.holdBot("chat.postMessage");
    const requestId = `request-${(requests += 1)}`;
    const scheduled = one.clock.scheduled(allowReceiptMs);
    hub.send({ type: "write", requestId, id, action: "ephemeral", parts: [{ text: "hi" }], revokeButton: true });
    await held.callArrived;
    await scheduled;
    one.clock.advance(allowReceiptMs);
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId, ok: true });
    held.release();
  });

  test("an owner outside the channel gets the button by direct message, and a person who left ends the grant", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], revokeButton: true })).toEqual({ ok: true });
    const direct = argsOf(one, "chat.postMessage");
    expect(direct.channel).toBe(person.user);
    expect(direct.text?.startsWith(`For <#${channel}>:\nhi`)).toBe(true);
    expect(revokeElementsOf(direct)).toHaveLength(1);
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "user_not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "hi" }], revokeButton: true })).toMatchObject({ ok: false });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
  });

  test("the owner's click revokes the grant at once and says so in the thread", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub, { message: { ts: "1700000000.000300", thread_ts: rootTs } });
    const value = await revokeButton(one, hub, id);
    const { acted, args } = await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(person, value)));
    expect(acted.status).toBe(200);
    expect([args.channel, args.user, args.text, args.thread_ts]).toEqual([channel, person.user, allowRevokeText.revoked, rootTs]);
    expect(await database`SELECT revoked, expires_at FROM allow_marks`).toEqual([{ revoked: 1, expires_at: 0 }]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied", message: revokedByOwnerMessage });
    const again = await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(person, value, { trigger_id: freshTrigger() })));
    expect(again.args.text).toBe(allowRevokeText.already);
  });

  test("a revoke survives a router restart, and a new pairing hides it", async () => {
    const { one, database, databaseUrl } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(person, value)));
    one.stop();
    const again = await startTestRouter({ databaseUrl, start: one.clock.now(), allowVisibleReplies: true });
    started.push(again);
    const { hub: same } = await allowHub(again, database);
    expect(await write(same, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied", message: revokedByOwnerMessage });
    const { hub: repaired } = await allowHub(again, database, { ...person, generation: 2 } as typeof person);
    expect(await write(repaired, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "denied" });
  });

  test("a local person who is not the owner is told so, a guest is refused, and the grant stays", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    const { acted, args } = await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(other, value)));
    expect(acted.status).toBe(200);
    expect([args.user, args.text]).toEqual([other.user, allowRevokeText.notOwner]);
    const ephemerals = one.slackApi.callsOf("chat.postEphemeral").length;
    const foreign = await one.slack.interact(revokeClick(other, value, { user: { id: other.user, username: "guest", name: "guest", team_id: "T0000000009" }, is_ext_shared_channel: true }));
    expect(foreign.status).toBe(400);
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").length).toBe(ephemerals);
  });

  test.each([
    ["a forged signature", (value: string) => `${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`],
    ["a value over the limit", (value: string) => `${value}${"A".repeat(2_000)}`],
    ["another user's name in the value", (value: string) => value.replace(person.user, other.user)],
    ["a direct message channel in the value", (value: string) => value.replace(channel, "D0000000001")],
  ])("refuses a click with %s", async (_case, change) => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    expect((await one.slack.interact(revokeClick(person, change(value)))).status).toBe(400);
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: true });
  });

  test("refuses a button issued too far in the future and calls an old one expired", async () => {
    const { one, database, key } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const suffix = id.slice("allow:".length);
    const now = issuedAtOf(one.clock.now());
    const signed = (issuedAt: number) => signAllowRevoke(key, { team, user: person.user, channel, suffix, issuedAt });
    expect((await one.slack.interact(revokeClick(person, signed(now + 301)))).status).toBe(400);
    const old = await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(person, signed(now - allowRevokeLifetimeMs / 1000 - 1))));
    expect([old.acted.status, old.args.text]).toEqual([200, allowRevokeText.expired]);
    expect(await write(hub, id, { action: "post", text: "hi" })).toMatchObject({ ok: true });
  });

  test("a click from a direct message answers there, and a click from an unrelated channel is refused", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    expect((await one.slack.interact(revokeClick(person, value, { channel: { id: "C0000000003", name: "elsewhere" } }))).status).toBe(400);
    const { acted, args } = await told(one, "chat.postMessage", () => one.slack.interact(revokeClick(person, value, { channel: { id: "D0000000001", name: "directmessage" }, container: { type: "message", message_ts: "1700000001.000200", channel_id: "D0000000001", is_ephemeral: false } })));
    expect(acted.status).toBe(200);
    expect([args.channel, args.text]).toEqual([person.user, allowRevokeText.revoked]);
  });

  test("a click after a channel move still revokes", async () => {
    const { one, database } = await setup();
    const { hub } = await allowHub(one, database);
    const id = await granted(one, hub);
    const value = await revokeButton(one, hub, id);
    await one.slack.send(channelIdChanged(team, channel, "C0000000002", "1700000000.000700"));
    const { args } = await told(one, "chat.postEphemeral", () => one.slack.interact(revokeClick(person, value, { channel: { id: "C0000000002", name: "general" } })));
    expect([args.channel, args.text]).toEqual(["C0000000002", allowRevokeText.revoked]);
  });
});

describe("revoke clicks against a slow store", () => {
  type Timer = { due: number; run: () => void };
  function harness(revoke: () => Promise<AllowRevoke>) {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const timers: Timer[] = [];
    const after = (ms: number, run: () => void) => {
      const timer = { due: time + ms, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer), 1);
    };
    const advance = (ms: number) => {
      time += ms;
      for (const timer of timers.filter((one) => one.due <= time)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    };
    const ended: [string, string, boolean][] = [];
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const answered = <T>(work: PromiseLike<T>, deadlineMs: number) =>
      new Promise<T>((resolve, reject) => {
        const stop = after(deadlineMs, () => reject(new Error("late")));
        work.then((value) => (stop(), resolve(value)), reject);
      });
    const store = { answered, canonicalChannelOf: async (_team: string, at: string) => at, revokeAllowMark: revoke } as unknown as Store;
    const slack = async (method: string, args: Record<string, unknown>): Promise<SlackAnswer> => (calls.push({ method, args }), { ok: true, body: {} });
    const muteKey = muteKeyOf("k".repeat(32));
    const revokes = createAllowRevokes({ team, muteKey, store, slack, counts: createCounts(() => time, () => undefined), now: () => time, monotonic: () => time, after, endLocal: (who, id, revoked) => void ended.push([who.user, id, revoked]) });
    const button: AllowRevokeButton = { team, user: person.user, channel, suffix: "V0000000001", issuedAt: issuedAtOf(time) };
    const click = (who = person) => revokes.click(revokeClick(who, signAllowRevoke(allowRevokeKeyOf(muteKey), button)));
    return { advance, ended, calls, click, revokes };
  }
  const settle = () => new Promise((done) => setImmediate(done));

  test("a revoke that commits after the click deadline still ends the grant in this router", async () => {
    let commit: (outcome: AllowRevoke) => void = () => undefined;
    const { advance, ended, calls, click } = harness(() => new Promise((resolve) => (commit = resolve)));
    const answered = click();
    await settle();
    advance(clickDeadlineMs);
    expect((await answered).status).toBe(500);
    await settle();
    expect(calls.map((call) => call.args.text)).toEqual([allowRevokeText.failed]);
    expect(ended).toEqual([]);
    commit("revoked");
    await settle();
    expect(ended).toEqual([[person.user, "allow:V0000000001", true]]);
  });

  test("clicking revoke on an already-expired grant ends it locally without marking it owner-revoked", async () => {
    const { ended, calls, click } = harness(async () => "expired");
    expect((await click()).status).toBe(200);
    await settle();
    expect(ended).toEqual([[person.user, "allow:V0000000001", false]]);
    expect(calls.map((call) => call.args.text)).toEqual([allowRevokeText.already]);
  });

  test("a failed revoke returns 500 and ends nothing", async () => {
    const { ended, calls, click } = harness(() => Promise.reject(new Error("down")));
    expect((await click()).status).toBe(500);
    await settle();
    expect(ended).toEqual([]);
    expect(calls.map((call) => call.args.text)).toEqual([allowRevokeText.failed]);
  });

  test("an owner over the click limit still revokes but gets no more notes until the window passes", async () => {
    const { advance, ended, calls, click, revokes } = harness(async () => "already_revoked");
    for (let index = 0; index <= allowRevokeLimits.perPerson; index += 1) {
      expect((await click()).status).toBe(200);
      await settle();
    }
    expect(ended).toHaveLength(allowRevokeLimits.perPerson + 1);
    expect(calls).toHaveLength(allowRevokeLimits.perPerson);
    advance(allowRevokeLimits.windowMs);
    revokes.sweep();
    await click();
    await settle();
    expect(calls).toHaveLength(allowRevokeLimits.perPerson + 1);
  });

  test("a non-owner over the click limit gets no more notes", async () => {
    const { ended, calls, click } = harness(async () => "revoked");
    for (let index = 0; index <= allowRevokeLimits.perPerson; index += 1) {
      await click(other);
      await settle();
    }
    expect(ended).toEqual([]);
    expect(calls).toHaveLength(allowRevokeLimits.perPerson);
  });
});

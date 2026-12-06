import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { homeClick, homeOpened, reactionAdded } from "./fake-slack.ts";
import { botTeamOf, slackBot } from "./slack-api.ts";
import { connectPairedHub, startTestRouter, type TestHub, testBotToken, type TestRouter } from "./test-hub.ts";
import { inviteHint } from "./writes.ts";

type Recorded = { method: string; body: Record<string, unknown> };
const { answers } = (await Bun.file(new URL("./fixtures/slack-api.json", import.meta.url)).json()) as { answers: Record<string, Recorded> };
const recorded = (name: string) => {
  const found = answers[name];
  if (!found) throw new Error(`no recorded answer ${name}`);
  return found;
};
const messageOf = (name: string) => recorded(name).body.message as Record<string, string>;

const team = "T01TEAM0001";
const owner = "U01USER0001";
const ownDirect = "D01CHAN0001";
const parentTs = messageOf("reactionsGetTopLevel").ts ?? "";
const replyTs = messageOf("reactionsGetReply").ts ?? "";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-live-"));
let databases = 0;
const started: TestRouter[] = [];
const opened: SQL[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => rmSync(folder, { recursive: true, force: true }));
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const server of servers.splice(0)) server.stop(true);
  for (const sql of opened.splice(0)) await sql.close();
});

describe("Slack's recorded answers", () => {
  test("keep a reply's thread before the reply, one channel for the bot's direct message, and Slack's warnings", () => {
    expect(messageOf("reactionsGetReply").thread_ts).toBe(parentTs);
    expect(parentTs.localeCompare(replyTs)).toBe(-1);
    expect(messageOf("chatPostMessageThreaded")).toMatchObject({ ts: replyTs, thread_ts: parentTs });
    for (const name of ["reactionsGetTopLevel", "reactionsGetReply", "chatPostMessageDirect", "chatPostMessageThreaded"]) expect(recorded(name).body.channel).toBe(ownDirect);
    for (const name of ["reactionsAdd", "reactionsRemove", "chatPostEphemeral", "chatPostMessageThreaded", "viewsPublish"]) expect(recorded(name).body).toMatchObject({ warning: "superfluous_charset", response_metadata: { warnings: ["superfluous_charset"] } });
  });

  test("read through the bot's Slack client as Slack meant them, and auth.test names the workspace", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const [, name = "", method] = new URL(request.url).pathname.split("/");
        const found = answers[name];
        if (found?.method !== method) return new Response("", { status: 404 });
        return new Response(JSON.stringify(found.body), { headers: { "content-type": "application/json; charset=utf-8" } });
      },
    });
    servers.push(server);
    const clientOf = (name: string) => slackBot(testBotToken, `http://127.0.0.1:${server.port}/${name}/`);
    const signal = new AbortController().signal;
    for (const [name, { method, body }] of Object.entries(answers)) {
      const answer = await clientOf(name)(method, {}, signal);
      expect([name, answer]).toEqual([name, body.ok === true ? { ok: true, body } : { ok: false, error: String(body.error) }]);
    }
    expect(await botTeamOf(clientOf("authTest"), signal)).toBe(team);
  });
});

async function setup() {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, team, users: [owner], allowVisibleReplies: true });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub } = await connectPairedHub(one, { team, user: owner, writes: true });
  expect((await one.slack.interact(homeClick(team, owner, "on", "1700000001.000001"))).status).toBe(200);
  expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
  return { one, hub, database };
}

const answer = (one: TestRouter, ...names: string[]) => {
  for (const name of names) one.slackApi.answerBot(recorded(name).method, recorded(name).body);
};

let events = 0;
async function marked(one: TestRouter, hub: TestHub, channel: string, ts: string) {
  events += 1;
  const event = reactionAdded(team, owner, { event: { type: "reaction_added", user: owner, reaction: "eyes", item_user: "U01BOT00001", item: { type: "message", channel, ts }, event_ts: `1700000009.${String(events).padStart(6, "0")}` } });
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: answered, ...written } = await hub.nextOf("written");
  expect(answered).toBe(requestId);
  return written;
}

const ephemeral = { action: "ephemeral", parts: [{ text: "hi" }] };
const lastDirect = (one: TestRouter) => one.slackApi.callsOf("chat.postMessage").at(-1)?.args;

describe("the router replays Slack's recorded answers", () => {
  test("a top-level message gets an ephemeral reply outside a thread, and a reply's thread comes from reactions.get for a visible post", async () => {
    const { one, hub } = await setup();
    const top = await marked(one, hub, ownDirect, parentTs);
    answer(one, "reactionsGetTopLevel", "chatPostEphemeral");
    expect(await write(hub, top, ephemeral)).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args).not.toHaveProperty("thread_ts");
    const reply = await marked(one, hub, ownDirect, replyTs);
    answer(one, "reactionsGetReply", "chatPostMessageThreaded");
    expect(await write(hub, reply, { action: "post", text: "hi" })).toEqual({ ok: true });
    expect(lastDirect(one)).toMatchObject({ channel: ownDirect, thread_ts: parentTs });
  });

  test("a reaction Slack already has, or one it no longer has, counts as done", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, ownDirect, parentTs);
    answer(one, "reactionsAdd", "reactionsAddAlreadyReacted", "reactionsRemove", "reactionsRemoveNoReaction");
    for (const action of ["react", "react", "unreact", "unreact"]) expect(await write(hub, id, { action, emoji: "eyes" })).toEqual({ ok: true });
  });

  test.each([
    ["a public channel the bot did not join", "C01CHAN0002", "reactionsGetNotInChannel", "reactionsAddNotInChannel", true],
    ["a private channel without the bot", "C01CHAN0003", "reactionsGetChannelNotFound", "reactionsAddChannelNotFound", true],
    ["a direct message between two other people", "D01CHAN0002", "reactionsGetChannelNotFound", "reactionsAddChannelNotFound", false],
  ])("in %s an ephemeral reply goes to the owner's direct message, and a reaction or visible post answers not_in_channel", async (_place, channel, notFound, addRefused, hinted) => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, channel, "1700000000.000500");
    answer(one, notFound, "chatPostMessageDirect");
    expect(await write(hub, id, ephemeral)).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
    expect(lastDirect(one)?.channel).toBe(owner);
    expect(lastDirect(one)?.text?.endsWith(inviteHint)).toBe(hinted);
    answer(one, addRefused, notFound);
    expect(await write(hub, id, { action: "react", emoji: "eyes" })).toEqual({ ok: false, code: "not_in_channel" });
    expect(await write(hub, id, { action: "post", text: "hi" })).toEqual({ ok: false, code: "not_in_channel" });
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
  });

  test.each(["chatPostEphemeralNotInChannel", "chatPostEphemeralChannelNotFound"])("an ephemeral reply Slack refuses with %s goes to the owner's direct message", async (refused) => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, ownDirect, parentTs);
    answer(one, "reactionsGetTopLevel", refused, "chatPostMessageDirect");
    expect(await write(hub, id, ephemeral)).toEqual({ ok: true });
    expect(lastDirect(one)).toMatchObject({ channel: owner });
    expect(lastDirect(one)?.text?.endsWith(inviteHint)).toBe(false);
  });

  test("user_not_in_channel ends the mark without a direct message", async () => {
    const { one, hub, database } = await setup();
    const id = await marked(one, hub, ownDirect, parentTs);
    answer(one, "reactionsGetTopLevel", "chatPostEphemeralUserNotInChannel");
    expect(await write(hub, id, ephemeral)).toEqual({ ok: false, code: "unavailable" });
    expect(one.slackApi.callsOf("chat.postMessage")).toEqual([]);
    expect(await database`SELECT expires_at FROM marks WHERE id = ${id}`).toEqual([{ expires_at: 0 }]);
  });

  test("message_not_found leaves the write unavailable", async () => {
    const { one, hub } = await setup();
    const id = await marked(one, hub, ownDirect, parentTs);
    answer(one, "reactionsGetMessageNotFound");
    expect(await write(hub, id, ephemeral)).toEqual({ ok: false, code: "unavailable" });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
  });

  test("a Home view Slack accepts with a charset warning counts as published", async () => {
    const { one } = await setup();
    const openHome = async () => {
      const held = one.slackApi.holdBot("views.publish");
      await one.slack.send(homeOpened(team, owner));
      await held.callArrived;
      held.release();
    };
    answer(one, "viewsPublish");
    await openHome();
    await openHome();
    one.clock.advance(60 * 60_000);
    const writes = one.logs.map((line) => JSON.parse(line).writes ?? {});
    expect(writes.reduce((sum, counted) => sum + (counted["home ok"] ?? 0), 0)).toBeGreaterThanOrEqual(1);
    expect(writes.some((counted) => "home failed" in counted)).toBe(false);
  });
});

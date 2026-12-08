import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { createCounts } from "./counts.ts";
import { createSlackEvents } from "./events.ts";
import { homeClick, muteClick, reactionAdded, slackSignature } from "./fake-slack.ts";
import { createSlackSignatures } from "./slack-signature.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-signature-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const channel = "C0000000001";
const root = "1700000000.000100";
const signingSecret = ["test", "signing", "secret"].join("-");

async function setup() {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, allowVisibleReplies: true, signingSecret });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  const { hub } = await connectPairedHub(one, { ...person, writes: true, threadMute: true, replyEdit: true, broadcast: true });
  return { one, hub, database };
}

type Signed = { body: string; headers: Record<string, string> };

const signedNow = (one: TestRouter, body: string): Signed => {
  const timestamp = Math.floor(one.clock.now() / 1000);
  return { body, headers: { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) } };
};
const formOf = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const postTo = (one: TestRouter, path: string, { body, headers }: Signed) => fetch(new URL(path, one.router.url), { method: "POST", headers, body });
const visibleRepliesOf = (database: SQL) => database`SELECT visible_replies FROM user_settings WHERE user_id = ${person.user}`;

async function eventually(check: () => boolean) {
  for (let turn = 0; turn < 2000 && !check(); turn += 1) await new Promise((wake) => setImmediate(wake));
  return check();
}

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  hub.send({ type: "write", requestId: `request-${(requests += 1)}`, id, ...action });
  const { type: _type, requestId: _requestId, ...written } = await hub.nextOf("written");
  return written;
}

async function claimedMark(one: TestRouter, hub: TestHub) {
  const event = reactionAdded(team, person.user, { event: { type: "reaction_added", user: person.user, reaction: "eyes", item_user: "U0000000099", item: { type: "message", channel, ts: root }, event_ts: "1700000000.000200" } });
  await one.slack.send(event);
  await hub.nextOf("event");
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
  return event.event_id;
}

function mentionThatHoldsAForm(payload: unknown) {
  const typed = `hi &payload=${encodeURIComponent(JSON.stringify(payload))}& bye`;
  return reactionAdded(team, "U0000000666", {
    is_ext_shared_channel: false,
    event: {
      type: "app_mention",
      user: "U0000000666",
      text: `<@U0000000BOT> ${typed.replaceAll("&", "&amp;")}`,
      ts: "1700000200.000100",
      channel,
      event_ts: "1700000200.000100",
      blocks: [{ type: "rich_text", block_id: "b1", elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: "U0000000BOT" }, { type: "text", text: ` ${typed}` }] }] }],
    },
  });
}

describe("an interaction body", () => {
  test.each([
    ["holds a field beside payload", (payload: unknown) => `${formOf(payload)}&extra=1`],
    ["holds payload twice", (payload: unknown) => `${formOf(payload)}&${formOf(payload)}`],
    ["is a Slack event whose text holds a payload field", (payload: unknown) => JSON.stringify(mentionThatHoldsAForm(payload))],
  ])("that %s gets 400 and changes nothing, even when Slack signed it", async (_name, bodyOf) => {
    const { one, database } = await setup();
    const response = await postTo(one, "/slack/interactions", signedNow(one, bodyOf(homeClick(team, person.user, "on", "1700000300.000001"))));
    expect(response.status).toBe(400);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });
});

describe("a signed request sent again", () => {
  test("from Slack's events endpoint to the interactions endpoint gets 401 and changes nothing", async () => {
    const { one, database } = await setup();
    const signed = signedNow(one, JSON.stringify(mentionThatHoldsAForm(homeClick(team, person.user, "on", "1700000300.000001"))));
    expect((await postTo(one, "/slack/events", signed)).status).toBe(200);
    expect((await postTo(one, "/slack/interactions", signed)).status).toBe(401);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });

  test("to the interactions endpoint within 5 minutes gets 401, so a captured Stop channel posts click cannot stop a later Allow", async () => {
    const { one, hub, database } = await setup();
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await claimedMark(one, hub);
    const notes = () => one.slackApi.callsOf("chat.postEphemeral").length;
    const lastButton = () => {
      const blocks = JSON.parse(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.blocks ?? "[]") as { elements?: { action_id?: string; value?: string }[] }[];
      return blocks.flatMap((block) => block.elements ?? []).find((element) => element.action_id === "hedge_channel_posts")?.value ?? "";
    };
    const click = async (value: string, actionTs: string) => {
      const seen = notes();
      const signed = signedNow(one, formOf(muteClick(team, person.user, value, actionTs, { actions: [{ type: "button", action_id: "hedge_channel_posts", block_id: "bC1", value, action_ts: actionTs, text: { type: "plain_text", text: "x", emoji: true } }] })));
      expect((await postTo(one, "/slack/interactions", signed)).status).toBe(200);
      expect(await eventually(() => notes() === seen + 1)).toBe(true);
      one.clock.advance(1_000);
      return signed;
    };
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "may I post to the channel?" }], broadcastButton: true })).toMatchObject({ ok: true });
    await click(lastButton(), "1700000300.000001");
    const capturedStop = await click(lastButton(), "1700000301.000001");
    await click(lastButton(), "1700000302.000001");
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 1 }]);

    one.clock.advance(4 * 60_000 + 50_000);
    expect((await postTo(one, "/slack/interactions", capturedStop)).status).toBe(401);
    expect(await database`SELECT allowed FROM channel_post_grants`).toEqual([{ allowed: 1 }]);
  });

  test("to the events endpoint after a failed answer is taken, so Slack's retry of a failed channel move runs", async () => {
    const now = Date.parse("2026-12-05T10:00:00Z");
    const results = [false, true];
    const moved: string[] = [];
    const events = createSlackEvents({ signatures: createSlackSignatures(signingSecret, () => now), team, monotonic: () => 0, counts: createCounts(() => 0, () => undefined), routes: { deliver: () => true }, home: { opened: () => undefined, mentioned: () => undefined }, channelMoved: async (_team, from) => Boolean(moved.push(from)) && (results.shift() ?? true) });
    const body = JSON.stringify({ type: "event_callback", team_id: team, event_id: "Ev1", event: { type: "channel_id_changed", old_channel_id: "G0000000001", new_channel_id: "C0000000001", event_ts: "1700000000.000100" } });
    const timestamp = Math.floor(now / 1000);
    const send = () => events.fetch(new Request("http://router.test/slack/events", { method: "POST", headers: { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) }, body }));
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(401);
    expect(moved).toEqual(["G0000000001", "G0000000001"]);
  });
});

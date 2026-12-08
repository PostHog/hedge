import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { channelIdChanged, homeClick, messageShortcut, muteClick, reactionAdded, slackSignature, threadSuggestion } from "./fake-slack.ts";
import { connectPairedHub, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import { sweepIntervalMs } from "./router.ts";
import { createSlackSignatures } from "./slack-signature.ts";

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
  const { hub } = await connectPairedHub(one, { ...person, writes: true, shortcuts: true, threadMute: true, replyEdit: true, broadcast: true });
  return { one, hub, database };
}

type Signed = { body: string; headers: Record<string, string> };

const signedNow = (one: TestRouter, body: string): Signed => {
  const timestamp = Math.floor(one.clock.now() / 1000);
  return { body, headers: { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) } };
};
const formOf = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const contentTypeOf = (body: string) => (body.startsWith("{") ? "application/json" : "application/x-www-form-urlencoded");
const postTo = (one: TestRouter, path: string, { body, headers }: Signed) => fetch(new URL(path, one.router.url), { method: "POST", headers: { "content-type": contentTypeOf(body), ...headers }, body });
const visibleRepliesOf = (database: SQL) => database`SELECT visible_replies FROM user_settings WHERE user_id = ${person.user}`;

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
    ["starts with a question mark", (payload: unknown) => `?${formOf(payload)}`],
    ["is a Slack event whose text holds a payload field", (payload: unknown) => JSON.stringify(mentionThatHoldsAForm(payload))],
  ])("that %s gets 400 and changes nothing, even when Slack signed it", async (_name, bodyOf) => {
    const { one, database } = await setup();
    const response = await postTo(one, "/slack/interactions", signedNow(one, bodyOf(homeClick(team, person.user, "on", "1700000300.000001"))));
    expect(response.status).toBe(400);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });
});

describe("a signed request sent again", () => {
  test("from Slack's events endpoint to the interactions endpoint gets 400 and changes nothing", async () => {
    const { one, database } = await setup();
    const signed = signedNow(one, JSON.stringify(mentionThatHoldsAForm(homeClick(team, person.user, "on", "1700000300.000001"))));
    expect((await postTo(one, "/slack/events", signed)).status).toBe(200);
    expect((await postTo(one, "/slack/interactions", signed)).status).toBe(400);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });

  test("to the other endpoint first does not use up its signature, so a copy that races ahead cannot block the person's click or Slack's event", async () => {
    const { one, hub, database } = await setup();
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    expect((await postTo(one, "/slack/events", click)).status).toBe(400);
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(200);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 1 }]);
    expect(await hub.nextOf("permissions")).toMatchObject({ permissions: { visibleReplies: true } });

    const mark = reactionAdded(team, person.user);
    const event = signedNow(one, JSON.stringify(mark));
    expect((await postTo(one, "/slack/interactions", event)).status).toBe(400);
    expect((await postTo(one, "/slack/events", event)).status).toBe(200);
    expect(await hub.nextOf("event")).toMatchObject({ id: mark.event_id });
  });

  test("after its 5 minutes stays refused when the router's wall clock moves back within 10 minutes of taking it", async () => {
    const { one } = await setup();
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(200);
    one.clock.advance(6 * 60_000);
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
    one.clock.time -= 6 * 60_000;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
    one.clock.advance(sweepIntervalMs);
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
  });

  test("stays refused while its timestamp is still fresh on a wall clock that moved back, however long ago the router took it", async () => {
    const { one } = await setup();
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(200);
    one.clock.time -= 10 * 60_000;
    one.clock.advance(11 * 60_000);
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
  });

  test("signed near 5 minutes ahead of the router stays refused when the wall clock moves back by less than 5 minutes after the sweeps", async () => {
    const { one } = await setup();
    one.clock.time += 299_000;
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    one.clock.time -= 299_000;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(200);
    one.clock.advance(11 * 60_000);
    one.clock.time -= 2 * 60_000;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
  });

  test("keeps a taken click and never refuses a fresh one after the router's wall clock jumped ahead and came back", async () => {
    const { one, database } = await setup();
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(200);
    one.clock.time += 11 * 60_000;
    one.clock.advance(sweepIntervalMs);
    one.clock.time -= 11 * 60_000 + sweepIntervalMs;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
    expect((await postTo(one, "/slack/interactions", signedNow(one, formOf(homeClick(team, person.user, "off", "1700000301.000001"))))).status).toBe(200);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });

  test("to the interactions endpoint within 5 minutes gets 401, so a captured Stop channel posts click cannot stop a later Allow", async () => {
    const { one, hub, database } = await setup();
    await database`UPDATE user_settings SET visible_replies = 1`;
    const id = await claimedMark(one, hub);
    const lastButton = () => {
      const blocks = JSON.parse(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.blocks ?? "[]") as { elements?: { action_id?: string; value?: string }[] }[];
      return blocks.flatMap((block) => block.elements ?? []).find((element) => element.action_id === "hedge_channel_posts")?.value ?? "";
    };
    const click = async (value: string, actionTs: string) => {
      const signed = signedNow(one, formOf(muteClick(team, person.user, value, actionTs, { actions: [{ type: "button", action_id: "hedge_channel_posts", block_id: "bC1", value, action_ts: actionTs, text: { type: "plain_text", text: "x", emoji: true } }] })));
      const note = one.slackApi.holdBot("chat.postEphemeral");
      expect((await postTo(one, "/slack/interactions", signed)).status).toBe(200);
      await note.callArrived;
      note.release();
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

  test("to the interactions endpoint as the same thread search within its second gets no options and asks the hub nothing, so a captured search cannot read thread titles", async () => {
    const { one, hub } = await setup();
    expect((await postTo(one, "/slack/interactions", signedNow(one, formOf(messageShortcut(team, person.user))))).status).toBe(200);
    const nonce = (JSON.parse(one.slackApi.callsOf("views.open").at(-1)?.args.view ?? "{}") as { private_metadata?: string }).private_metadata ?? "";
    const search = signedNow(one, formOf(threadSuggestion(team, person.user, nonce, "ab")));
    const first = postTo(one, "/slack/interactions", search);
    const query = await hub.nextOf("list-threads");
    hub.send({ type: "threads-list", requestId: query.requestId, options: [{ value: "env-1/thread-1", label: "Fix the build" }] });
    expect(await (await first).json()).toEqual({ options: [{ text: { type: "plain_text", text: "Fix the build", emoji: true }, value: "env-1/thread-1" }] });

    const again = await postTo(one, "/slack/interactions", search);
    expect([again.status, await again.json()]).toEqual([200, { options: [] }]);
    const mark = reactionAdded(team, person.user);
    await one.slack.send(mark);
    expect(await hub.next()).toMatchObject({ type: "event", id: mark.event_id });
  });

  test("to the interactions endpoint after the router answered 500 gets 401, so a click that may have landed never runs twice", async () => {
    const { one, database } = await setup();
    const click = signedNow(one, formOf(homeClick(team, person.user, "on", "1700000300.000001")));
    await database`ALTER TABLE user_settings RENAME TO user_settings_aside`;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(500);
    await database`ALTER TABLE user_settings_aside RENAME TO user_settings`;
    expect((await postTo(one, "/slack/interactions", click)).status).toBe(401);
    expect(await visibleRepliesOf(database)).toEqual([{ visible_replies: 0 }]);
  });

  test("to the events endpoint after the router answered 500 is taken, so Slack's retry of a failed channel move runs", async () => {
    const { one, database } = await setup();
    const signed = signedNow(one, JSON.stringify(channelIdChanged(team, "G0000000001", "C0000000001", "1700000000.000100")));
    await database`ALTER TABLE channel_aliases RENAME TO channel_aliases_aside`;
    expect((await postTo(one, "/slack/events", signed)).status).toBe(500);
    await database`ALTER TABLE channel_aliases_aside RENAME TO channel_aliases`;
    expect((await postTo(one, "/slack/events", signed)).status).toBe(200);
    expect(await database`SELECT old_channel, new_channel FROM channel_aliases`).toEqual([{ old_channel: "G0000000001", new_channel: "C0000000001" }]);
    expect((await postTo(one, "/slack/events", signed)).status).toBe(401);
  });
});

describe("the taken signatures", () => {
  test("are forgotten once they are 10 minutes old on both clocks, so the router's memory stays bounded", () => {
    let wall = 1_700_000_000_000;
    let elapsed = 0;
    const signatures = createSlackSignatures("unused", () => wall, () => elapsed);
    const headers = new Headers({ "x-slack-request-timestamp": String(wall / 1000), "x-slack-signature": "v0=taken" });
    expect(signatures.takeOnce(headers)).toBe(true);
    wall += 10 * 60_000;
    elapsed += 10 * 60_000;
    signatures.sweep();
    expect(signatures.takeOnce(headers)).toBe(false);
    wall += 1;
    elapsed += 1;
    signatures.sweep();
    expect(signatures.takeOnce(headers)).toBe(true);
  });
});

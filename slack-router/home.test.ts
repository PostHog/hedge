import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { homeClick, homeOpened, mentionIn, reactionAdded } from "./fake-slack.ts";
import { actionTsOf, homeText, introText } from "./home.ts";
import { graceMs } from "./routes.ts";
import { connectPairedHub, startTestRouter, type TestRouter } from "./test-hub.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-home-"));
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
const other = { team, user: "U0000000002" };
const stranger = { team, user: "U0000000003" };

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  return { one, database };
}

type Block = { text?: { text: string }; accessory?: { action_id: string; value: string } };
const viewsOf = (one: TestRouter) => one.slackApi.callsOf("views.publish").map((call) => ({ user: call.args.user_id, view: JSON.parse(call.args.view ?? "{}") as { type: string; blocks: Block[] } }));
const textsOf = (view: { blocks: Block[] }) => view.blocks.map((block) => block.text?.text);
const buttonOf = (view: { blocks: Block[] }) => view.blocks.find((block) => block.accessory)?.accessory;

async function slackCall(one: TestRouter, method: string, trigger: () => Promise<unknown>) {
  const held = one.slackApi.holdBot(method);
  await trigger();
  await held.callArrived;
  held.release();
  return one.slackApi.callsOf(method).at(-1);
}

const openHome = async (one: TestRouter, who: { team: string; user: string }) => {
  await slackCall(one, "views.publish", () => one.slack.send(homeOpened(who.team, who.user)));
  return viewsOf(one).at(-1);
};
const settingsOf = async (database: SQL, who: { user: string }) => (await database`SELECT visible_replies, visible_replies_action_ts FROM user_settings WHERE user_id = ${who.user}`).map((row: { visible_replies: unknown; visible_replies_action_ts: unknown }) => [Number(row.visible_replies), Number(row.visible_replies_action_ts)]);

describe("the App Home tab", () => {
  test("answers Slack before the view is published, and shows a person who may not use Hedge only that it is not enabled", async () => {
    const { one } = await setup();
    const held = one.slackApi.holdBot("views.publish");
    expect((await one.slack.send(homeOpened(team, stranger.user))).status).toBe(200);
    await held.callArrived;
    held.release();
    const [published] = viewsOf(one);
    expect(published?.user).toBe(stranger.user);
    expect(published && textsOf(published.view)).toEqual([homeText.notEnabled]);
  });

  test("shows an allowed person whether their hub is unpaired, connected or paired but offline, with the visible-replies button only where the workspace allows it", async () => {
    const plain = await setup();
    expect(textsOf((await openHome(plain.one, person))?.view ?? { blocks: [] })).toEqual([homeText.unpaired]);
    const { hub } = await connectPairedHub(plain.one, { ...person, writes: true });
    const connected = await openHome(plain.one, person);
    expect([textsOf(connected?.view ?? { blocks: [] }), buttonOf(connected?.view ?? { blocks: [] })]).toEqual([[homeText.connected], undefined]);
    await hub.close();
    expect(textsOf((await openHome(plain.one, person))?.view ?? { blocks: [] })).toEqual([homeText.offline]);

    const allowing = await setup({ allowVisibleReplies: true });
    await connectPairedHub(allowing.one, { ...person, writes: true });
    const off = await openHome(allowing.one, person);
    expect([textsOf(off?.view ?? { blocks: [] }), buttonOf(off?.view ?? { blocks: [] })]).toEqual([[homeText.connected, `${homeText.visibleReplies}\nVisible replies are off.`], { type: "button", action_id: "hedge_visible_replies", value: "on", text: { type: "plain_text", text: "Turn on" } } as never]);
    await allowing.database`UPDATE user_settings SET visible_replies = 1`;
    expect(buttonOf((await openHome(allowing.one, person))?.view ?? { blocks: [] })).toMatchObject({ value: "off", text: { text: "Turn off" } });
    expect(textsOf((await openHome(allowing.one, other))?.view ?? { blocks: [] })).toEqual([homeText.unpaired]);
  });

  test("publishes nothing for the Messages tab, or when the database cannot read the person's settings", async () => {
    const { one, database } = await setup();
    await one.slack.send(homeOpened(team, person.user, "messages"));
    await database`DROP TABLE user_settings`;
    await one.slack.send(homeOpened(team, person.user));
    await openHome(one, stranger);
    expect(viewsOf(one).map((published) => published.user)).toEqual([stranger.user]);
  });
});

describe("the visible-replies button", () => {
  const allowed = async () => {
    const ready = await setup({ allowVisibleReplies: true });
    const { hub, permissions } = await connectPairedHub(ready.one, { ...person, writes: true });
    expect(permissions).toEqual({ visibleReplies: false });
    return { ...ready, hub };
  };

  test("takes the newest click by Slack's action time, so on, off and a late on stays off, and tells the hub each change", async () => {
    const { one, database, hub } = await allowed();
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000003.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: false } });
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000002.000001"))).status).toBe(200);
    expect(await settingsOf(database, person)).toEqual([[0, 1_700_000_003_000_001]]);
    await one.slack.send(reactionAdded(team, person.user));
    expect((await hub.next()).type).toBe("event");
  });

  test("changes only the clicking person's own setting: one person's click never turns on another's replies", async () => {
    const { one, database, hub } = await allowed();
    const theirs = await connectPairedHub(one, { ...other, writes: true });
    expect((await one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await theirs.hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect([await settingsOf(database, person), await settingsOf(database, other)]).toEqual([[[0, 0]], [[1, 1_700_000_001_000_001]]]);
    await one.slack.send(reactionAdded(team, person.user));
    expect((await hub.next()).type).toBe("event");
  });

  test("refuses a click from another workspace, an outside Slack Connect member, a person not allowed, or a person not paired, and changes nothing", async () => {
    const { one, database } = await allowed();
    const foreign = [
      homeClick("T0000000002", person.user, "on", "1700000001.000001"),
      homeClick(team, person.user, "on", "1700000001.000001", { user: { id: person.user, team_id: "T0000000002" } }),
      homeClick(team, person.user, "on", "1700000001.000001", { team: { id: "T0000000002" }, view: { type: "home" } }),
    ];
    for (const payload of foreign) expect((await one.slack.interact(payload)).status).toBe(400);
    expect((await one.slack.interact(homeClick(team, stranger.user, "on", "1700000001.000001"))).status).toBe(403);
    await database`INSERT INTO user_settings (team, user_id, issued_generation, updated_at) VALUES (${team}, ${other.user}, 7, 0)`;
    await slackCall(one, "views.publish", () => one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001")));
    expect(await database`SELECT user_id, visible_replies FROM user_settings ORDER BY user_id`).toEqual([{ user_id: person.user, visible_replies: 0 }, { user_id: other.user, visible_replies: 0 }]);
    expect(textsOf(viewsOf(one).at(-1)?.view ?? { blocks: [] })).toEqual([homeText.unpaired]);
  });

  test("checks Slack's signature on the raw body before it reads the payload, and refuses anything but this one home-tab button with an explicit state", async () => {
    const { one, database } = await allowed();
    expect((await one.slack.interactUnsigned(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(401);
    const malformed = [
      "{not json",
      homeClick(team, person.user, "yes", "1700000001.000001"),
      homeClick(team, person.user, "on", "1700000001"),
      homeClick(team, person.user, "on", "99999999999.000001"),
      homeClick(team, person.user, "on", "1700000001.000001", { type: "view_submission" }),
      homeClick(team, person.user, "on", "1700000001.000001", { view: { type: "modal" } }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ action_id: "other", value: "on", action_ts: "1700000001.000001" }] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000001" }, { action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000002" }] }),
    ];
    for (const payload of malformed) expect((await one.slack.interact(payload)).status).toBe(400);
    expect(await settingsOf(database, person)).toEqual([[0, 0]]);
  });

  test("is not limited per source address, as Slack sends every click from its own few addresses", async () => {
    const { one } = await setup({ allowVisibleReplies: true, limitPerMinute: { hub: 1, callback: 1, sources: 1 } });
    await connectPairedHub(one, { ...person, writes: true });
    const statuses: number[] = [];
    for (let second = 1; second <= 30; second += 1) statuses.push((await one.slack.interact(homeClick(team, person.user, second % 2 ? "on" : "off", `17000000${String(second).padStart(2, "0")}.000001`))).status);
    expect(new Set(statuses)).toEqual(new Set([200]));
  });

  test("is refused while the workspace does not allow visible replies, and answers 500 when the database cannot store the choice", async () => {
    const closed = await setup();
    await connectPairedHub(closed.one, { ...person, writes: true });
    expect((await closed.one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(403);
    const { one, database } = await allowed();
    await database`DROP TABLE user_settings`;
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000001.000001"))).status).toBe(500);
  });

  test("tells a hub its setting right after ready and before the events it missed, says off while the workspace forbids visible replies, and never tells a hub that did not offer writes", async () => {
    const { one, hub } = await allowed();
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    await hub.nextOf("permissions");
    await hub.close();
    await one.slack.send(reactionAdded(team, person.user));
    const again = await connectPairedHub(one, { ...person, writes: true });
    expect([again.first, again.permissions, (await again.hub.next()).type]).toEqual([{ type: "ready", claims: true, writes: true }, { visibleReplies: true }, "event"]);
    const legacy = await connectPairedHub(one, { ...other });
    expect((await one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001"))).status).toBe(200);
    await one.slack.send(reactionAdded(team, other.user));
    expect((await legacy.hub.next()).type).toBe("event");
    const forbidding = await setup({ databaseUrl: `sqlite://${join(folder, `${databases}.db`)}`, start: one.clock.now() });
    expect((await connectPairedHub(forbidding.one, { ...person, writes: true })).permissions).toEqual({ visibleReplies: false });
  });
});

describe("the intro for a mention that reaches no hub", () => {
  const introOf = async (one: TestRouter, event: Record<string, unknown>) => (await slackCall(one, "chat.postEphemeral", () => one.slack.send(event)))?.args;

  test("tells an unpaired person to pair through the Home tab, once a day, in the mention's thread when it has one", async () => {
    const { one } = await setup();
    expect(await introOf(one, mentionIn(team, person.user, { thread_ts: "1700000000.000100" }))).toMatchObject({ channel: "C0000000002", user: person.user, text: introText.unpaired, thread_ts: "1700000000.000100", parse: "none", link_names: "false" });
    await one.slack.send(mentionIn(team, person.user));
    await openHome(one, stranger);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(1);
    one.clock.advance(24 * 60 * 60_000);
    const later = await introOf(one, mentionIn(team, person.user));
    expect([later?.thread_ts, one.slackApi.callsOf("chat.postEphemeral").length]).toEqual([undefined, 2]);
  });

  test("tells a paired person whose hub is gone past its grace that the hub is not connected, and says nothing while a hub or its grace takes the mention", async () => {
    const { one } = await setup();
    const { hub } = await connectPairedHub(one, { ...person, writes: true });
    await one.slack.send(mentionIn(team, person.user));
    await hub.nextOf("event");
    await hub.close();
    await one.slack.send(mentionIn(team, person.user));
    one.clock.advance(graceMs);
    expect((await introOf(one, mentionIn(team, person.user)))?.text).toBe(introText.offline);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(1);
  });

  test("stays silent for a person not allowed, an outside Slack Connect member, a bot, or when the database cannot read the person's settings", async () => {
    const { one, database } = await setup();
    await one.slack.send(mentionIn(team, stranger.user));
    await one.slack.send(mentionIn(team, person.user, { user_team: "T0000000002" }));
    await one.slack.send(mentionIn(team, person.user, { bot_id: "B0000000001" }));
    expect((await introOf(one, mentionIn(team, person.user)))?.user).toBe(person.user);
    await database`DROP TABLE user_settings`;
    await one.slack.send(mentionIn(team, other.user));
    await openHome(one, stranger);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.user)).toEqual([person.user]);
  });
});

describe("Slack's action time", () => {
  test("becomes whole microseconds, and anything else is refused", () => {
    expect(["1700000001.000001", "1700000001.5", "1.000001", "1700000001.123456"].map(actionTsOf)).toEqual([1_700_000_001_000_001, 1_700_000_001_500_000, 1_000_001, 1_700_000_001_123_456]);
    expect(actionTsOf("9007199254.740991")).toBe(Number.MAX_SAFE_INTEGER);
    expect(["1700000001", "0.000000", "1700000001.1234567", "99999999999.000001", "9007199254.740992", "-1.000001", " 1700000001.000001", 1_700_000_001].map(actionTsOf)).toEqual(Array.from({ length: 8 }, () => undefined));
  });
});

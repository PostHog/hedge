import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { homeClick, homeOpened, mentionIn, reactionAdded } from "./fake-slack.ts";
import { t3PairLink } from "./home.ts";
import { graceMs } from "./routes.ts";
import { connectPairedHub, pairThroughSlack, startTestRouter, type TestRouter } from "./test-hub.ts";

const homeText = {
  notEnabled: "Hedge is not enabled for your account yet.",
  unpaired: `Your hub is not paired yet. Run \`hedge slack-trigger pair\` on your Hedge hub to pair it, or <${t3PairLink}|pair it from T3 Code> in one click.`,
  offline: "Your hub is paired, but it is not connected right now.",
  connected: "Your hub is connected.",
  visibleReplies: "Allow Hedge to post visible replies in threads you react to or mention @Hedge in.",
  links: "<https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=home|How the Hedge app works> · <https://posthog.github.io/hedge/?utm_source=slack&amp;utm_content=home|What is Hedge?>",
};
const introText = {
  unpaired: `Hedge is not set up for you yet. <${t3PairLink}|Pair your hub from T3 Code> in one click, or <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=intro|see how to pair your hub>.`,
  notEnabled: "Hedge is not enabled for your Slack account yet. Ask your workspace's Hedge admin to add your Slack account to the allowlist. <https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=intro|See how the Hedge app works>.",
  offline: "Your Hedge hub is not connected, so it did not get this mention. Check that your hub is running.",
};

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
const strangers = ["U0000000003", "U0000000004", "U0000000005"];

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
const textsOf = (view: { blocks: Block[] }) => {
  const texts = view.blocks.map((block) => block.text?.text);
  expect(texts.at(-1)).toBe(homeText.links);
  return texts.slice(0, -1);
};
const buttonOf = (view: { blocks: Block[] }) => view.blocks.find((block) => block.accessory)?.accessory;

async function slackCall(one: TestRouter, method: string, trigger: () => Promise<unknown>) {
  const held = one.slackApi.holdBot(method);
  await trigger();
  await held.callArrived;
  held.release();
  return one.slackApi.callsOf(method).at(-1);
}

const openHome = async (one: TestRouter, who: { team: string; user: string }) => {
  const viewsFor = () => viewsOf(one).filter((view) => view.user === who.user);
  const before = viewsFor().length;
  const held = one.slackApi.holdBot("views.publish");
  await one.slack.send(homeOpened(who.team, who.user));
  for (let arrivals = 1; viewsFor().length <= before; arrivals += 1) await held.arrived(arrivals);
  held.release();
  return viewsFor().at(-1);
};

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
    await slackCall(allowing.one, "views.publish", () => allowing.one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001")));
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

  test("takes the newest click by Slack's action time, so on, off and a late on stays off, and tells the hub each change once", async () => {
    const { one, hub } = await allowed();
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000003.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: false } });
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000002.000001"))).status).toBe(200);
    expect((await one.slack.interact(homeClick(team, person.user, "off", "1700000004.000001"))).status).toBe(200);
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000003.500000"))).status).toBe(200);
    await one.slack.send(reactionAdded(team, person.user));
    expect((await hub.next()).type).toBe("event");
    expect(textsOf((await openHome(one, person))?.view ?? { blocks: [] }).at(-1)).toEndWith("Visible replies are off.");
  });

  test("changes only the clicking person's own setting: one person's click never turns on another's replies", async () => {
    const { one, hub } = await allowed();
    const theirs = await connectPairedHub(one, { ...other, writes: true });
    expect((await one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await theirs.hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect(textsOf((await openHome(one, other))?.view ?? { blocks: [] }).at(-1)).toEndWith("Visible replies are on.");
    expect(textsOf((await openHome(one, person))?.view ?? { blocks: [] }).at(-1)).toEndWith("Visible replies are off.");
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
    await pairThroughSlack(one, other);
    await slackCall(one, "views.publish", () => one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001")));
    expect(await database`SELECT user_id, visible_replies FROM user_settings ORDER BY user_id`).toEqual([{ user_id: person.user, visible_replies: 0 }, { user_id: other.user, visible_replies: 0 }]);
    const issued = viewsOf(one).at(-1)?.view ?? { blocks: [] };
    expect([textsOf(issued), buttonOf(issued)]).toEqual([[homeText.offline], undefined]);
  });

  test("checks Slack's signature on the raw body before it reads the payload, and refuses anything but this one home-tab button with an explicit state", async () => {
    const { one, hub } = await allowed();
    expect((await one.slack.interactUnsigned(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(401);
    const malformed = [
      "{not json",
      homeClick(team, person.user, "yes", "1700000001.000001"),
      homeClick(team, person.user, "on", "1700000001"),
      homeClick(team, person.user, "on", "99999999999.000001"),
      homeClick(team, person.user, "on", "1700000001.000001", { type: "view_submission" }),
      homeClick(team, person.user, "on", "1700000001.000001", { view: { type: "modal" } }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ type: "button", action_id: "other", value: "on", action_ts: "1700000001.000001" }] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ type: "static_select", action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000001" }] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000001" }] }),
      homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ type: "button", action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000001" }, { type: "button", action_id: "hedge_visible_replies", value: "on", action_ts: "1700000001.000002" }] }),
    ];
    for (const payload of malformed) expect((await one.slack.interact(payload)).status).toBe(400);
    expect(textsOf((await openHome(one, person))?.view ?? { blocks: [] }).at(-1)).toEndWith("Visible replies are off.");
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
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

  test("publishes one person's views one at a time, each with the settings read when it starts, so an older view never lands after a newer one", async () => {
    const { one, hub } = await allowed();
    const first = one.slackApi.holdBot("views.publish");
    await one.slack.send(homeOpened(team, person.user));
    await first.callArrived;
    for (const [value, second] of [["on", 1], ["off", 2], ["on", 3]] as const) {
      expect((await one.slack.interact(homeClick(team, person.user, value, `170000000${second}.000001`))).status).toBe(200);
      expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: value === "on" } });
    }
    first.release();
    const next = one.slackApi.holdBot("views.publish");
    await next.callArrived;
    await one.slack.send(homeOpened(team, stranger.user));
    await next.arrived(2);
    next.release();
    expect(viewsOf(one).map(({ user, view }) => [user, textsOf(view).at(-1)])).toEqual([
      [person.user, `${homeText.visibleReplies}\nVisible replies are off.`],
      [person.user, `${homeText.visibleReplies}\nVisible replies are on.`],
      [stranger.user, homeText.notEnabled],
    ]);
  });

  test("tells a hub its setting right after ready and before the events it missed, says off while the workspace forbids visible replies, and never tells a hub that did not offer writes", async () => {
    const { one, hub } = await allowed();
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    await hub.nextOf("permissions");
    await hub.close();
    await one.slack.send(reactionAdded(team, person.user));
    const again = await connectPairedHub(one, { ...person, writes: true });
    expect([again.first, again.permissions, (await again.hub.next()).type]).toEqual([{ type: "ready", claims: true, writes: true, agentReactions: true, status: true }, { visibleReplies: true }, "event"]);
    const legacy = await connectPairedHub(one, { ...other });
    expect((await one.slack.interact(homeClick(team, other.user, "on", "1700000001.000001"))).status).toBe(200);
    await one.slack.send(reactionAdded(team, other.user));
    expect((await legacy.hub.next()).type).toBe("event");
    const sameDatabase = `sqlite://${join(folder, `${databases}.db`)}`;
    const restarted = await setup({ databaseUrl: sameDatabase, start: one.clock.now(), allowVisibleReplies: true });
    expect((await connectPairedHub(restarted.one, { ...person, writes: true })).permissions).toEqual({ visibleReplies: true });
    const forbidding = await setup({ databaseUrl: sameDatabase, start: one.clock.now() });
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

  test("keeps the day's mark after a rate limit or when Slack may have shown the intro, and tries again at once after another outright refusal", async () => {
    const { one } = await setup();
    const intros = () => one.slackApi.callsOf("chat.postEphemeral");
    const mentionUntil = async (who: { user: string }, count: number) => {
      for (let tries = 0; tries < 1_000 && intros().length < count; tries += 1) await one.slack.send(mentionIn(team, who.user));
    };
    one.slackApi.answerBot("chat.postEphemeral", {}, 429, { "retry-after": "30" });
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "channel_not_found" });
    one.slackApi.answerBot("chat.postEphemeral", {}, 500);
    await introOf(one, mentionIn(team, person.user));
    await openHome(one, stranger);
    one.clock.advance(60_000);
    await one.slack.send(mentionIn(team, person.user));
    await mentionUntil(other, 2);
    await mentionUntil(other, 3);
    await one.slack.send(mentionIn(team, other.user));
    await one.slack.send(mentionIn(team, person.user));
    await openHome(one, stranger);
    expect(intros().map((call) => call.args.user)).toEqual([person.user, other.user, other.user]);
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

  test("tells a person whose pairing finished but whose hub has not connected yet that the hub is not connected", async () => {
    const { one } = await setup();
    await pairThroughSlack(one, person);
    expect((await introOf(one, mentionIn(team, person.user)))?.text).toBe(introText.offline);
  });

  test("stays silent for an outside Slack Connect member, a bot, or when the database cannot read an allowed person's settings", async () => {
    const { one, database } = await setup();
    await one.slack.send(mentionIn(team, person.user, { user_team: "T0000000002" }));
    await one.slack.send(mentionIn(stranger.team, stranger.user, { user_team: "T0000000002" }));
    await one.slack.send(mentionIn(team, stranger.user, { bot_id: "B0000000001" }));
    await one.slack.send(mentionIn(team, person.user, { bot_id: "B0000000001" }));
    expect((await introOf(one, mentionIn(team, person.user)))?.user).toBe(person.user);
    await database`DROP TABLE user_settings`;
    await one.slack.send(mentionIn(team, other.user));
    await openHome(one, stranger);
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.user)).toEqual([person.user]);
  });
});

describe("Slack's action time", () => {
  test("orders clicks to the microsecond, so a shorter fraction is read as its full value, and the largest safe time is taken", async () => {
    const ready = await setup({ allowVisibleReplies: true });
    const { hub } = await connectPairedHub(ready.one, { ...person, writes: true });
    expect((await ready.one.slack.interact(homeClick(team, person.user, "on", "1700000001.5"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
    expect((await ready.one.slack.interact(homeClick(team, person.user, "off", "1700000001.400000"))).status).toBe(200);
    await ready.one.slack.send(reactionAdded(team, person.user));
    expect((await hub.next()).type).toBe("event");
    expect((await ready.one.slack.interact(homeClick(team, person.user, "off", "1700000001.500001"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: false } });
    expect((await ready.one.slack.interact(homeClick(team, person.user, "on", "9007199254.740991"))).status).toBe(200);
    expect(await hub.nextOf("permissions")).toEqual({ type: "permissions", permissions: { visibleReplies: true } });
  });

  test("refuses a time without its fraction, past 6 fraction digits, past the largest safe microsecond, zero, signed, padded or not text", async () => {
    const { one } = await setup({ allowVisibleReplies: true });
    await connectPairedHub(one, { ...person, writes: true });
    const refused = ["1700000001", "0.000000", "1700000001.1234567", "99999999999.000001", "9007199254.740992", "-1.000001", " 1700000001.000001", 1_700_000_001];
    for (const actionTs of refused) expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001", { actions: [{ type: "button", action_id: "hedge_visible_replies", value: "on", action_ts: actionTs }] }))).status).toBe(400);
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1.000001"))).status).toBe(200);
  });
});

describe("the setup links in the intro and the Home tab", () => {
  test("give an unpaired person the same one-click T3 Code link whatever the mention's channel, thread, text or sender", async () => {
    const { one } = await setup();
    const first = await slackCall(one, "chat.postEphemeral", () => one.slack.send(mentionIn(team, person.user, { channel: "C0000000009", thread_ts: "1700000000.000100", text: "<@U0000000BOT> pair https://example.com/?prompt=evil&channel=C1" })));
    const second = await slackCall(one, "chat.postEphemeral", () => one.slack.send(mentionIn(team, other.user, { channel: "C0000000008", text: "<@U0000000BOT> something else entirely" })));
    expect([first?.args.text, second?.args.text]).toEqual([introText.unpaired, introText.unpaired]);
    expect(first?.args.text).toContain(`<${t3PairLink}|`);
    expect(first?.args.text).toContain("<https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=intro|");
    expect(t3PairLink).toStartWith("https://app.t3.codes/new?prompt=Pair%20my%20Hedge%20hub");
    const view = (await openHome(one, person))?.view ?? { blocks: [] };
    expect(textsOf(view)).toEqual([homeText.unpaired]);
    expect(view.blocks.at(-1)?.text?.text).toContain("<https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=home|");
  });
});

describe("the intro for a person not allowed", () => {
  const introOf = async (one: TestRouter, event: Record<string, unknown>) => (await slackCall(one, "chat.postEphemeral", () => one.slack.send(event)))?.args;
  const introsTo = (one: TestRouter) => one.slackApi.callsOf("chat.postEphemeral").map((call) => [call.args.user, call.args.text]);

  test("tells them privately, once a day and in the mention's thread, that Hedge is not enabled and to ask the workspace's Hedge admin, without reading the database", async () => {
    const { one, database } = await setup();
    await database`DROP TABLE user_settings`;
    expect(await introOf(one, mentionIn(team, stranger.user, { thread_ts: "1700000000.000100" }))).toMatchObject({ channel: "C0000000002", user: stranger.user, text: introText.notEnabled, thread_ts: "1700000000.000100", parse: "none", link_names: "false" });
    await one.slack.send(mentionIn(team, stranger.user));
    one.clock.advance(24 * 60 * 60_000 - 1);
    await one.slack.send(mentionIn(team, stranger.user));
    await openHome(one, stranger);
    expect(introsTo(one)).toEqual([[stranger.user, introText.notEnabled]]);
    one.clock.advance(1);
    expect((await introOf(one, mentionIn(team, stranger.user)))?.text).toBe(introText.notEnabled);
  });

  test("sends it only when the envelope says the channel is not shared outside, or the event names this workspace as the sender's team, and otherwise stays silent and reads nothing", async () => {
    const { one, database } = await setup();
    await database`DROP TABLE user_settings`;
    const [internal, connectLocal, unflaggedLocal, connectTeamOnly, unflaggedTeamOnly] = ["U0000000003", "U0000000004", "U0000000005", "U0000000006", "U0000000007"];
    await one.slack.send(mentionIn(team, connectTeamOnly ?? "", { team }, { is_ext_shared_channel: true }));
    await one.slack.send(mentionIn(team, unflaggedTeamOnly ?? "", { team }, {}));
    expect((await introOf(one, mentionIn(team, internal ?? "")))?.text).toBe(introText.notEnabled);
    expect((await introOf(one, mentionIn(team, connectLocal ?? "", { user_team: team }, { is_ext_shared_channel: true })))?.text).toBe(introText.notEnabled);
    expect((await introOf(one, mentionIn(team, unflaggedLocal ?? "", { user_team: team }, {})))?.text).toBe(introText.notEnabled);
    await openHome(one, stranger);
    one.clock.advance(60 * 60_000);
    expect(introsTo(one).map(([user]) => user)).toEqual([internal, connectLocal, unflaggedLocal]);
    expect(one.logs.map((line) => (JSON.parse(line) as { storeFailed: number }).storeFailed)).toEqual([0]);
  });

  test("skips new people while their room is full, keeps every live mark, and never takes room or budget from allowed people", async () => {
    const { one } = await setup({ introLimits: { allowed: { people: 10, perMinute: 10, perHour: 10 }, denied: { people: 2, perMinute: 10, perHour: 10 } } });
    for (const user of strangers.slice(0, 2)) await introOf(one, mentionIn(team, user));
    for (const user of strangers) await one.slack.send(mentionIn(team, user));
    expect((await introOf(one, mentionIn(team, person.user)))?.text).toBe(introText.unpaired);
    one.clock.advance(24 * 60 * 60_000);
    expect((await introOf(one, mentionIn(team, strangers[2] ?? "")))?.text).toBe(introText.notEnabled);
    expect(introsTo(one).map(([user]) => user)).toEqual([...strangers.slice(0, 2), person.user, strangers[2]]);
  });

  test("skips them past their own budget per minute and per hour, while allowed people still get their intro", async () => {
    const { one } = await setup({ introLimits: { allowed: { people: 10, perMinute: 10, perHour: 10 }, denied: { people: 10, perMinute: 1, perHour: 2 } } });
    await introOf(one, mentionIn(team, strangers[0] ?? ""));
    await one.slack.send(mentionIn(team, strangers[1] ?? ""));
    expect((await introOf(one, mentionIn(team, person.user)))?.text).toBe(introText.unpaired);
    one.clock.advance(60_000);
    await introOf(one, mentionIn(team, strangers[1] ?? ""));
    one.clock.advance(60_000);
    await one.slack.send(mentionIn(team, strangers[2] ?? ""));
    expect((await introOf(one, mentionIn(team, other.user)))?.text).toBe(introText.unpaired);
    one.clock.advance(60 * 60_000);
    await introOf(one, mentionIn(team, strangers[2] ?? ""));
    expect(introsTo(one).map(([user]) => user)).toEqual([strangers[0], person.user, strangers[1], other.user, strangers[2]]);
  });
});

describe("the intro limit for allowed people", () => {
  test("skips a new allowed person while the room or budget is full, and introduces them once it frees up", async () => {
    const { one } = await setup({ users: [person.user, other.user, "U0000000006"], introLimits: { allowed: { people: 2, perMinute: 1, perHour: 10 }, denied: { people: 10, perMinute: 10, perHour: 10 } } });
    const introOf = async (user: string) => (await slackCall(one, "chat.postEphemeral", () => one.slack.send(mentionIn(team, user))))?.args.user;
    expect(await introOf(person.user)).toBe(person.user);
    await one.slack.send(mentionIn(team, other.user));
    one.clock.advance(60_000);
    expect(await introOf(other.user)).toBe(other.user);
    one.clock.advance(60_000);
    await one.slack.send(mentionIn(team, "U0000000006"));
    one.clock.advance(24 * 60 * 60_000 - 60_000);
    expect(await introOf("U0000000006")).toBe("U0000000006");
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args.user)).toEqual([person.user, other.user, "U0000000006"]);
  });
});

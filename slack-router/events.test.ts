import { afterEach, describe, expect, test } from "bun:test";
import { createCounts } from "./counts.ts";
import { createSlackSignatures } from "./slack-signature.ts";
import { createSlackEvents, deliveredLimit } from "./events.ts";
import { appMention, reactionAdded, slackSignature } from "./fake-slack.ts";
import { createRoutes } from "./routes.ts";
import { startRouter } from "./router.ts";
import { connectPairedHub, startTestRouter, testClock, type TestRouter } from "./test-hub.ts";

const started: TestRouter[] = [];
const router = async (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

describe("Slack's signature", () => {
  test("Slack's documented example request passes the signature check", async () => {
    const one = await startTestRouter({ start: 1531420618 * 1000, signingSecret: ["8f742231b10e8888", "abcd99yyyzzz85a5"].join("") });
    started.push(one);
    const body = [
      `token=${["xyzz0Wbap", "A4vBCDEFasx0q6G"].join("")}&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V`,
      "channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=",
      "response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN",
      "trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
    ].join("&");
    const response = await one.slack.post(body, { "x-slack-request-timestamp": "1531420618", "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503" });
    expect(response.status).toBe(400);
  });

  test("a request with a bad signature is refused", async () => {
    const { slack, clock } = await router();
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const timestamp = String(Math.floor(clock.now() / 1000));
    const response = await slack.post(body, { "x-slack-request-timestamp": timestamp, "x-slack-signature": slackSignature("another-secret", Number(timestamp), body) });
    expect(response.status).toBe(401);
  });

  test("a request without a signature is refused", async () => {
    const { slack } = await router();
    const response = await slack.post(JSON.stringify({ type: "url_verification", challenge: "abc" }), {});
    expect(response.status).toBe(401);
  });

  test("a correctly signed request older than five minutes is refused as a replay", async () => {
    const { slack, clock } = await router();
    const signedAt = clock.now();
    clock.advance(5 * 60_000 + 1_000);
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const timestamp = Math.floor(signedAt / 1000);
    const response = await slack.post(body, { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(["test", "signing", "secret"].join("-"), timestamp, body) });
    expect(response.status).toBe(401);
  });

  test("Slack's URL verification gets its challenge back", async () => {
    const { slack } = await router();
    const response = await slack.send({ type: "url_verification", token: "unused", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
  });
});

describe("routing Slack's events to hubs", () => {
  test("a reaction reaches the hub of the person who reacted, with Slack's event id and team", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(envelope)).status).toBe(200);
    expect(await hub.next()).toEqual({ type: "event", id: envelope.event_id, team: "T0000000001", event: envelope.event });
  });

  test("a mention of the app reaches the hub of the person who wrote it", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = appMention("T0000000001", "U0000000001");
    await one.slack.send(envelope);
    expect(await hub.next()).toMatchObject({ type: "event", id: envelope.event_id, event: { type: "app_mention" } });
  });

  test("an event reaches only its own person in its own team", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    await one.slack.send(reactionAdded("T0000000002", "U0000000001"));
    await one.slack.send(reactionAdded("T0000000001", "U0000000002"));
    const own = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(own);
    expect(await hub.next()).toMatchObject({ type: "event", id: own.event_id });
  });

  test("only reactions and mentions are routed", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event: { type: "message", user: "U0000000001", text: "hi", ts: "1.2", channel: "C0000000001" } }));
    await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event: { type: "reaction_removed", user: "U0000000001", reaction: "eyes", item: {} } }));
    const reaction = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(reaction);
    expect(await hub.next()).toMatchObject({ type: "event", id: reaction.event_id });
  });

  test("Slack's retry of an event reaches the hub once", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(envelope);
    one.clock.advance(1_000);
    expect((await one.slack.send(envelope)).status).toBe(200);
    const later = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(later);
    expect((await hub.next()) as unknown).toMatchObject({ id: envelope.event_id });
    expect((await hub.next()) as unknown).toMatchObject({ id: later.event_id });
  });

  test("a wall-clock jump of two hours neither forgets an event the router saw nor ends its claim", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(envelope);
    expect((await hub.next()) as unknown).toMatchObject({ id: envelope.event_id });
    one.clock.time += 2 * 60 * 60_000;
    expect((await one.slack.send(envelope)).status).toBe(200);
    const later = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(later);
    expect((await hub.next()) as unknown).toMatchObject({ id: later.event_id });
    hub.claim(envelope.event_id);
    expect(await hub.nextOf("claimed")).toMatchObject({ id: envelope.event_id, granted: true });
  });

  test("an event for a person with no hub is dropped, and a hub that pairs later never gets it", async () => {
    const one = await router();
    const early = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(early)).status).toBe(200);
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const later = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(later);
    expect(await hub.next()).toMatchObject({ type: "event", id: later.event_id });
  });

  test("a mention that a bot wrote reaches no hub", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const byBot = appMention("T0000000001", "U0000000001");
    await one.slack.send({ ...byBot, event: { ...byBot.event, bot_id: "B0000000001" } });
    const own = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(own);
    expect(await hub.next()).toMatchObject({ type: "event", id: own.event_id });
  });

  test("an event whose id takes the shortcut prefix reaches no hub, so an Events API id never names a sent message", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    expect((await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event_id: "shortcut:V0000000002" }))).status).toBe(200);
    const own = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(own);
    expect(await hub.next()).toMatchObject({ type: "event", id: own.event_id });
  });

  test("keeps the places of at most 10,000 delivered events, and forgets the oldest past that", () => {
    const events = createSlackEvents({ signatures: createSlackSignatures("unused", () => 0), team: "T0000000001", monotonic: () => 0, counts: createCounts(() => 0, () => undefined), routes: { deliver: () => true }, home: { opened: () => undefined, mentioned: () => undefined } });
    const person = { team: "T0000000001", user: "U0000000001" };
    const place = { channel: "C0000000001", ts: "1700000000.000100", threadTs: null };
    for (let index = 0; index <= deliveredLimit; index += 1) events.registerPlace(person, `shortcut:V${index}`, place);
    expect(events.placeDeliveredTo(person, "shortcut:V0")).toBeUndefined();
    expect(events.placeDeliveredTo(person, "shortcut:V1")).toEqual(place);
    expect(events.placeDeliveredTo(person, `shortcut:V${deliveredLimit}`)).toEqual(place);
  });

  test("keeps the place of a buffered event on a real route past 10,000 later events, and binds shortcut places to their pairing generation", () => {
    const counts = createCounts(() => 0, () => undefined);
    const routes = createRoutes(() => 0, counts, 0);
    const person = { team: "T0000000001", user: "U0000000001" };
    const socket = { send: () => undefined, close: () => undefined };
    routes.attach(person, 7, socket, () => undefined, { shortcuts: true, allowTargets: false });
    routes.disconnect(person, socket);
    const events = createSlackEvents({ signatures: createSlackSignatures("unused", () => 0), team: "T0000000001", monotonic: () => 0, counts, routes, home: { opened: () => undefined, mentioned: () => undefined } });
    const place = { channel: "C0000000001", ts: "1700000000.000100", threadTs: "" };
    expect(routes.deliver(person.user, { type: "event", id: "shortcut:V0", team: person.team, event: { type: "hedge_route_to_thread" } }, { generation: 7, requireShortcuts: true, place })).toBe(true);
    events.registerPlace(person, "shortcut:V0", place, 7);
    for (let index = 1; index <= deliveredLimit + 5; index += 1) events.registerPlace(person, `Ev${index}`, place);
    expect(events.placeDeliveredTo(person, "shortcut:V0", 7)).toEqual(place);
    expect(events.placeDeliveredTo(person, "shortcut:V0", 8)).toBeUndefined();
    expect(events.placeDeliveredTo(person, "Ev1")).toBeUndefined();
    expect(events.placeDeliveredTo(person, `Ev${deliveredLimit + 5}`)).toEqual(place);
  });

  test("Slack's rate-limit notice gets 200", async () => {
    const one = await router();
    expect((await one.slack.send({ type: "app_rate_limited", token: "unused", team_id: "T0000000001", minute_rate_limited: 1764932400, api_app_id: "A0000000001" })).status).toBe(200);
  });
});

describe("starting the router", () => {
  const slackApp = { clientId: "1234.5678", clientSecret: ["test", "client", "secret"].join("-"), redirectUri: "https://router.example/slack/oauth/callback" };
  const team = "T0000000001";
  type Overrides = Partial<{ signingSecret: string; credentialKey: string }>;
  const options = (overrides: Overrides) => {
    const clock = testClock(Date.parse("2026-12-05T10:00:00Z"));
    return { signingSecret: ["test", "signing", "secret"].join("-"), credentialKey: ["test", "credential", "key", "of", "enough", "length"].join("-"), slackApp, botToken: "", team, databaseUrl: ":memory:", now: clock.now, monotonic: clock.monotonic, every: clock.every, log: () => {}, ...overrides };
  };

  test("an empty signing secret stops the start", async () => {
    expect(startRouter(options({ signingSecret: "" }))).rejects.toThrow("signing secret");
  });

  test("a credential key under 32 characters stops the start", async () => {
    expect(startRouter(options({ credentialKey: "x".repeat(31) }))).rejects.toThrow("credential key");
  });

});

import { afterEach, describe, expect, test } from "bun:test";
import { appMention, reactionAdded, slackSignature } from "./fake-slack.ts";
import { connectPairedHub, startTestRouter } from "./test-hub.ts";

const started: ReturnType<typeof startTestRouter>[] = [];
const router = () => {
  const one = startTestRouter();
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.router.stop();
});

describe("Slack's signature", () => {
  test("Slack's documented example request passes the signature check", async () => {
    const one = startTestRouter({ start: 1531420618 * 1000, signingSecret: ["8f742231b10e8888", "abcd99yyyzzz85a5"].join("") });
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
    const { slack, clock } = router();
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const timestamp = String(Math.floor(clock.now() / 1000));
    const response = await slack.post(body, { "x-slack-request-timestamp": timestamp, "x-slack-signature": slackSignature("another-secret", Number(timestamp), body) });
    expect(response.status).toBe(401);
  });

  test("a request without a signature is refused", async () => {
    const { slack } = router();
    const response = await slack.post(JSON.stringify({ type: "url_verification", challenge: "abc" }), {});
    expect(response.status).toBe(401);
  });

  test("a correctly signed request older than five minutes is refused as a replay", async () => {
    const { slack, clock } = router();
    const signedAt = clock.now();
    clock.advance(5 * 60_000 + 1_000);
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const timestamp = Math.floor(signedAt / 1000);
    const response = await slack.post(body, { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(["test", "signing", "secret"].join("-"), timestamp, body) });
    expect(response.status).toBe(401);
  });

  test("Slack's URL verification gets its challenge back", async () => {
    const { slack } = router();
    const response = await slack.send({ type: "url_verification", token: "unused", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
  });
});

describe("routing Slack's events to hubs", () => {
  test("a reaction reaches the hub of the person who reacted, with Slack's event id and team", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(envelope)).status).toBe(200);
    expect(await hub.next()).toEqual({ type: "event", id: envelope.event_id, team: "T0000000001", event: envelope.event });
  });

  test("a mention of the app reaches the hub of the person who wrote it", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = appMention("T0000000001", "U0000000001");
    await one.slack.send(envelope);
    expect(await hub.next()).toMatchObject({ type: "event", id: envelope.event_id, event: { type: "app_mention" } });
  });

  test("an event reaches only its own person in its own team", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    await one.slack.send(reactionAdded("T0000000002", "U0000000001"));
    await one.slack.send(reactionAdded("T0000000001", "U0000000002"));
    const own = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(own);
    expect(await hub.next()).toMatchObject({ type: "event", id: own.event_id });
  });

  test("only reactions and mentions are routed", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event: { type: "message", user: "U0000000001", text: "hi", ts: "1.2", channel: "C0000000001" } }));
    await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event: { type: "reaction_removed", user: "U0000000001", reaction: "eyes", item: {} } }));
    const reaction = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(reaction);
    expect(await hub.next()).toMatchObject({ type: "event", id: reaction.event_id });
  });

  test("Slack's retry of an event reaches the hub once", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const envelope = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(envelope);
    expect((await one.slack.send(envelope)).status).toBe(200);
    const later = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(later);
    expect((await hub.next()) as unknown).toMatchObject({ id: envelope.event_id });
    expect((await hub.next()) as unknown).toMatchObject({ id: later.event_id });
  });

  test("an event for a person with no hub is dropped, counted, and never logged", async () => {
    const one = router();
    const envelope = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(envelope)).status).toBe(200);
    expect(one.logs).toEqual([]);
    one.clock.advance(60 * 60_000);
        expect(one.logs.map((line) => JSON.parse(line))).toEqual([{ hour: "2026-12-05T10:00:00.000Z", received: { reaction_added: 1 }, duplicates: 0, routed: 0, replayed: 0, dropped: 1 }]);
  });

  test("the hourly log holds counts per event type and nothing from the events, unacked events expiring as dropped", async () => {
    const one = router();
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    const reaction = reactionAdded("T0000000001", "U0000000001");
    await one.slack.send(reaction);
    await one.slack.send(reaction);
    await one.slack.send(appMention("T0000000001", "U0000000001"));
    await one.slack.send(reactionAdded("T0000000001", "U0000000001", { event: { type: "message", user: "U0000000001", ts: "1.2", channel: "C0000000001" } }));
    await hub.next();
    await hub.next();
        expect(one.logs).toEqual([]);
    one.clock.advance(60 * 60_000);
        expect(one.logs.map((line) => JSON.parse(line))).toEqual([{ hour: "2026-12-05T10:00:00.000Z", received: { reaction_added: 1, app_mention: 1, message: 1 }, duplicates: 1, routed: 2, replayed: 0, dropped: 2 }]);
    expect(one.logs.join("\n")).not.toMatch(/T000|U000|Ev0|C000/);
  });
});

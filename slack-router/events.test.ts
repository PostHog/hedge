import { afterEach, describe, expect, test } from "bun:test";
import { appMention, reactionAdded, slackSignature } from "./fake-slack.ts";
import { startRouter } from "./router.ts";
import { connectPairedHub, startTestRouter, testClock } from "./test-hub.ts";

const started: ReturnType<typeof startTestRouter>[] = [];
const router = (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = startTestRouter(settings);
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
        expect(one.logs.map((line) => JSON.parse(line))).toEqual([{ hour: "2026-12-05T10:00:00.000Z", received: { reaction_added: 1 }, duplicates: 0, routed: 0, replayed: 0, dropped: 1, expired: 0, slackRateLimited: 0 }]);
  });

  test("the hourly log holds counts per event type and nothing from the events, unacked events counted as expired", async () => {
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
        expect(one.logs.map((line) => JSON.parse(line))).toEqual([{ hour: "2026-12-05T10:00:00.000Z", received: { reaction_added: 1, app_mention: 1, message: 1 }, duplicates: 1, routed: 2, replayed: 0, dropped: 0, expired: 2, slackRateLimited: 0 }]);
    expect(one.logs.join("\n")).not.toMatch(/T000|U000|Ev0|C000/);
  });

  const rollsOverWith = async (inNewHour: Record<string, unknown>) => {
    const one = router({ start: Date.parse("2026-12-05T10:59:30Z") });
    await one.slack.send(reactionAdded("T0000000001", "U0000000001"));
    one.clock.advance(45_000);
    await one.slack.send(inNewHour);
    expect(one.logs).toEqual([]);
    one.clock.advance(15_000);
    return one.logs.map((line) => JSON.parse(line));
  };
  const finishedHour = { hour: "2026-12-05T10:00:00.000Z", received: { reaction_added: 1 }, duplicates: 0, routed: 0, replayed: 0, dropped: 1, expired: 0, slackRateLimited: 0 };

  test("an event in a new hour counts in that hour, and only the sweep writes the log", async () => {
    expect(await rollsOverWith(appMention("T0000000001", "U0000000001"))).toEqual([finishedHour]);
  });

  test("a rate-limit notice in a new hour counts in that hour, and only the sweep writes the log", async () => {
    expect(await rollsOverWith({ type: "app_rate_limited", token: "unused", team_id: "T0000000001", minute_rate_limited: 1764932400, api_app_id: "A0000000001" })).toEqual([finishedHour]);
  });

  test("a log sink that fails at the hour's end loses no event", async () => {
    const one = router({ start: Date.parse("2026-12-05T10:59:30Z"), log: () => { throw new Error("stdout closed"); } });
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    one.clock.advance(45_000);
    const envelope = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(envelope)).status).toBe(200);
    expect(await hub.next()).toMatchObject({ type: "event", id: envelope.event_id });
    one.clock.advance(15_000);
    const later = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(later)).status).toBe(200);
    expect(await hub.next()).toMatchObject({ type: "event", id: later.event_id });
  });

  test("a log sink whose promise rejects at the hour's end loses no event", async () => {
    const one = router({ start: Date.parse("2026-12-05T10:59:30Z"), log: () => Promise.reject(new Error("sink closed")) });
    const { hub } = await connectPairedHub(one, { team: "T0000000001", user: "U0000000001" });
    one.clock.advance(45_000);
    const envelope = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(envelope)).status).toBe(200);
    expect(await hub.next()).toMatchObject({ type: "event", id: envelope.event_id });
    one.clock.advance(15_000);
    const later = reactionAdded("T0000000001", "U0000000001");
    expect((await one.slack.send(later)).status).toBe(200);
    expect(await hub.next()).toMatchObject({ type: "event", id: later.event_id });
  });

  test("Slack's rate-limit notice is counted", async () => {
    const one = router();
    expect((await one.slack.send({ type: "app_rate_limited", token: "unused", team_id: "T0000000001", minute_rate_limited: 1518467820, api_app_id: "A0000000001" })).status).toBe(200);
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0] ?? "{}")).toMatchObject({ slackRateLimited: 1, received: {} });
  });
});

describe("starting the router", () => {
  const options = (overrides: { signingSecret?: string; credentialKey?: string }) => {
    const clock = testClock(Date.parse("2026-12-05T10:00:00Z"));
    return { signingSecret: ["test", "signing", "secret"].join("-"), credentialKey: ["test", "credential", "key", "of", "enough", "length"].join("-"), now: clock.now, every: clock.every, log: () => {}, ...overrides };
  };

  test("an empty signing secret stops the start", () => {
    expect(() => startRouter(options({ signingSecret: "" }))).toThrow("signing secret");
  });

  test("a credential key under 32 characters stops the start", () => {
    expect(() => startRouter(options({ credentialKey: "x".repeat(31) }))).toThrow("credential key");
  });
});

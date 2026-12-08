import { afterEach, describe, expect, test } from "bun:test";
import { appMention, homeOpened, mentionIn, reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, pairThroughSlack, startTestRouter, TestHub } from "./test-hub.ts";
import { writeBudgetMs } from "./writes.ts";

const started: Awaited<ReturnType<typeof startTestRouter>>[] = [];
const router = async (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const hour = 60 * 60_000;
const team = "T0000000001";
const user = "U0000000001";
const zero = { received: {}, signIns: {}, writes: {}, retried: 0, duplicates: 0, pairingsStarted: 0, firstMarks: 0, routed: 0, replayed: 0, dropped: 0, expired: 0, slackRateLimited: 0, sourceLimited: 0, storeFailed: 0, dmFallback: 0 };
const logged = (one: Awaited<ReturnType<typeof router>>) => one.logs.map((line) => JSON.parse(line));
const rateLimitNotice = { type: "app_rate_limited", token: "unused", team_id: team, minute_rate_limited: 1764932400, api_app_id: "A0000000001" };

describe("the hourly counts log", () => {
  test("an event for a person with no hub is dropped and counted, and the log holds nothing from it", async () => {
    const one = await router();
    expect((await one.slack.send(reactionAdded(team, user))).status).toBe(200);
    expect(one.logs).toEqual([]);
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, dropped: 1 }]);
    expect(one.logs.join("\n")).not.toMatch(/T000|U000|Ev0/);
  });

  test("counts events per type, Slack's retries, routed events, and unacked events that expire", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team, user });
    const reaction = reactionAdded(team, user);
    await one.slack.send(reaction);
    one.clock.advance(1_000);
    await one.slack.send(reaction);
    await one.slack.send(appMention(team, user));
    await one.slack.send(reactionAdded(team, user, { event: { type: "message", user, ts: "1.2", channel: "C0000000001" } }));
    await hub.next();
    await hub.next();
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1, app_mention: 1, message: 1 }, duplicates: 1, routed: 2, expired: 2 }]);
    expect(one.logs.join("\n")).not.toMatch(/T000|U000|Ev0|C000/);
  });

  test("counts each delivery Slack marks as a retry, also one whose first try never arrived", async () => {
    const one = await router();
    const reaction = reactionAdded(team, user);
    await one.slack.retry(reaction, 1);
    one.clock.advance(1_000);
    await one.slack.retry(reaction, 2);
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, retried: 2, duplicates: 1, dropped: 1 }]);
  });

  test("a retry header without an attempt number is not counted as a retry", async () => {
    const one = await router();
    await one.slack.send(reactionAdded(team, user), { "x-slack-retry-num": "" });
    await one.slack.send(reactionAdded(team, user), { "x-slack-retry-num": "soon" });
    one.clock.advance(hour);
    expect(logged(one)[0]).toMatchObject({ retried: 0, received: { reaction_added: 2 } });
  });

  test("an acked event does not count as expired", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team, user });
    await one.slack.send(reactionAdded(team, user));
    const event = await hub.nextOf("event");
    hub.ack(event.id);
    await hub.close();
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, routed: 1 }]);
  });

  test("counts an unacked event sent again after a reconnect as replayed", async () => {
    const one = await router();
    const { hub, credential } = await connectPairedHub(one, { team, user });
    await one.slack.send(reactionAdded(team, user));
    await hub.nextOf("event");
    await hub.close();
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    const replayed = await again.nextOf("event");
    again.ack(replayed.id);
    await again.close();
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, routed: 1, replayed: 1 }]);
  });

  test("counts the way into Hedge: intro, Home view, pairing started and finished, and the first mark of each pairing, with no Slack ID in the log", async () => {
    const one = await router();
    const arrive = async <T>(method: string, trigger: () => Promise<T>) => {
      const held = one.slackApi.holdBot(method);
      const triggered = await trigger();
      await held.callArrived;
      const answered = one.clock.cleared(writeBudgetMs);
      held.release();
      await answered;
      await new Promise((settled) => setImmediate(settled));
      return triggered;
    };
    await arrive("chat.postEphemeral", () => one.slack.send(mentionIn(team, user)));
    await arrive("views.publish", () => one.slack.send(homeOpened(team, user)));
    const markOnce = async (credential: string, keys: Awaited<ReturnType<typeof pairThroughSlack>>["keys"]) => {
      const hub = await TestHub.connect(one.router.url, keys);
      expect(await hub.reconnect(credential)).toMatchObject({ type: "ready" });
      for (let mark = 0; mark < 2; mark += 1) {
        const event = reactionAdded(team, user);
        await one.slack.send(event);
        hub.ack((await hub.nextOf("event")).id);
        hub.claim(event.event_id);
        expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
      }
      await hub.close();
    };
    const first = await arrive("chat.postMessage", () => pairThroughSlack(one, { team, user }));
    await markOnce(first.credential, first.keys);
    const again = await arrive("chat.postMessage", () => pairThroughSlack(one, { team, user }));
    await markOnce(again.credential, again.keys);
    one.clock.advance(hour);
    expect(logged(one)).toEqual([
      { hour: "2026-12-05T10:00:00.000Z", ...zero, received: { app_mention: 1, app_home_opened: 1, reaction_added: 4 }, writes: { "intro ok": 1, "home ok": 1, "pairingNotice ok": 2 }, pairingsStarted: 2, signIns: { signedIn: 2, paired: 2 }, firstMarks: 2, routed: 4, dropped: 1 },
    ]);
    expect(one.logs.join("\n")).not.toMatch(/[TUCW]0{3,}|Ev0|1700000000/);
  });

  test("a pairing that never marks counts no first mark, and a claim of an older pairing after a newer one counts none either", async () => {
    const one = await router();
    const older = await connectPairedHub(one, { team, user, generation: 1 });
    await pairThroughSlack(one, { team, user });
    const event = reactionAdded(team, user);
    await one.slack.send(event);
    older.hub.ack((await older.hub.nextOf("event")).id);
    older.hub.claim(event.event_id);
    expect(await older.hub.nextOf("claimed")).toMatchObject({ granted: true });
    older.hub.claim(event.event_id);
    expect(await older.hub.nextOf("claimed")).toMatchObject({ granted: true });
    one.clock.advance(hour);
    expect(logged(one)[0]).toMatchObject({ pairingsStarted: 1, signIns: { signedIn: 1, paired: 1 }, firstMarks: 0, routed: 1 });
  });

  test("an event pushed out of a full buffer counts as dropped", async () => {
    const one = await router();
    const { hub } = await connectPairedHub(one, { team, user });
    await hub.close();
    for (let index = 0; index < 201; index += 1) await one.slack.send(reactionAdded(team, user));
    one.clock.advance(hour);
    expect(logged(one)[0]).toMatchObject({ routed: 201, dropped: 1 });
  });

  test("counts Slack's rate-limit notices and a 429 from Slack's sign-in exchange", async () => {
    const one = await router();
    expect((await one.slack.send(rateLimitNotice)).status).toBe(200);
    const hub = await TestHub.connect(one.router.url);
    const registered = await hub.register("laptop");
    if (registered.type !== "registered") throw new Error("expected registered");
    one.slackApi.answerNext(429, { ok: false, error: "ratelimited" });
    const state = new URL(registered.signInUrl).searchParams.get("state") ?? "";
    expect((await fetch(new URL(`/slack/oauth/callback?code=any&state=${state}`, one.router.url))).status).toBe(503);
    one.clock.advance(hour);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, pairingsStarted: 1, signIns: { slackBusy: 1 }, slackRateLimited: 2 }]);
  });

  test("an event in a new hour counts in that hour, and only the sweep writes the finished hour", async () => {
    const one = await router({ start: Date.parse("2026-12-05T10:59:30Z") });
    await one.slack.send(reactionAdded(team, user));
    one.clock.advance(45_000);
    await one.slack.send(rateLimitNotice);
    expect(one.logs).toEqual([]);
    one.clock.advance(15_000);
    expect(logged(one)).toEqual([{ hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, dropped: 1 }]);
    one.clock.advance(hour);
    expect(logged(one)[1]).toEqual({ hour: "2026-12-05T11:00:00.000Z", ...zero, slackRateLimited: 1 });
  });

  test("an hour without events still writes its line, so the log shows the router ran", async () => {
    const one = await router();
    one.clock.advance(2 * hour);
    expect(logged(one)).toEqual([
      { hour: "2026-12-05T10:00:00.000Z", ...zero },
      { hour: "2026-12-05T11:00:00.000Z", ...zero },
    ]);
  });

  test("a clock that steps back across the hour writes each hour once", async () => {
    const one = await router({ start: Date.parse("2026-12-05T10:59:30Z") });
    await one.slack.send(reactionAdded(team, user));
    one.clock.time += 35_000;
    await one.slack.send(reactionAdded(team, user));
    one.clock.time -= 60_000;
    await one.slack.send(reactionAdded(team, user));
    one.clock.advance(2 * hour);
    expect(logged(one).map(({ hour }) => hour)).toEqual(["2026-12-05T10:00:00.000Z", "2026-12-05T11:00:00.000Z"]);
    expect(logged(one)[1]).toMatchObject({ received: { reaction_added: 2 } });
  });

  test("a router that stops writes the hours it has not written yet, the last one marked partial", async () => {
    const one = await router({ start: Date.parse("2026-12-05T10:59:30Z") });
    await one.slack.send(reactionAdded(team, user));
    one.clock.time += 31_000;
    await one.slack.send(rateLimitNotice);
    one.router.stop();
    one.router.stop();
    expect(logged(one)).toEqual([
      { hour: "2026-12-05T10:00:00.000Z", ...zero, received: { reaction_added: 1 }, dropped: 1 },
      { hour: "2026-12-05T11:00:00.000Z", ...zero, slackRateLimited: 1, partial: true },
    ]);
  });

  for (const [name, log] of [
    ["throws", () => { throw new Error("stdout closed"); }],
    ["is async and rejects", async () => { throw new Error("sink closed"); }],
  ] as const) {
    test(`a log sink that ${name} at the hour's end loses no event`, async () => {
      const one = await router({ start: Date.parse("2026-12-05T10:59:30Z"), log });
      const { hub } = await connectPairedHub(one, { team, user });
      await one.slack.send(reactionAdded(team, user));
      hub.ack((await hub.nextOf("event")).id);
      one.clock.advance(60_000);
      const later = reactionAdded(team, user);
      expect((await one.slack.send(later)).status).toBe(200);
      expect(await hub.nextOf("event")).toMatchObject({ id: later.event_id });
    });
  }
});

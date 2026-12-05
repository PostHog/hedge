import { createHmac } from "node:crypto";

export type SlackClock = { now: () => number };

export function slackSignature(signingSecret: string, timestampSeconds: number, body: string) {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestampSeconds}:${body}`).digest("hex")}`;
}

export function fakeSlack(routerUrl: URL, signingSecret: string, clock: SlackClock) {
  const eventsUrl = new URL("/slack/events", routerUrl);
  const post = (body: string, headers: Record<string, string>) => fetch(eventsUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  const signedPost = (body: string) => {
    const timestamp = Math.floor(clock.now() / 1000);
    return post(body, { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) });
  };
  return {
    post,
    signedPost,
    send: (envelope: Record<string, unknown>) => signedPost(JSON.stringify(envelope)),
  };
}

let eventCount = 0;

export function reactionAdded(team: string, user: string, overrides: Record<string, unknown> = {}) {
  eventCount += 1;
  return {
    token: "verification-token-unused",
    team_id: team,
    api_app_id: "A0000000001",
    type: "event_callback",
    event_id: `Ev${String(eventCount).padStart(9, "0")}`,
    event_time: 1_700_000_000,
    event: {
      type: "reaction_added",
      user,
      reaction: "eyes",
      item_user: "U0000000099",
      item: { type: "message", channel: "C0000000001", ts: "1700000000.000100" },
      event_ts: "1700000000.000200",
    },
    ...overrides,
  };
}

export function appMention(team: string, user: string) {
  return reactionAdded(team, user, {
    event: { type: "app_mention", user, text: "<@U0000000BOT> look at this", ts: "1700000000.000300", channel: "C0000000001", event_ts: "1700000000.000300" },
  });
}

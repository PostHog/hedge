import { createHmac } from "node:crypto";
import { sharedUserScopes } from "./scopes.ts";

export type SlackClock = { now: () => number };

export function slackSignature(signingSecret: string, timestampSeconds: number, body: string) {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestampSeconds}:${body}`).digest("hex")}`;
}

export function fakeSlack(routerUrl: URL, signingSecret: string, clock: SlackClock) {
  const eventsUrl = new URL("/slack/events", routerUrl);
  const post = (body: string, headers: Record<string, string>) => fetch(eventsUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  const signedPost = (body: string, headers: Record<string, string> = {}) => {
    const timestamp = Math.floor(clock.now() / 1000);
    return post(body, { ...headers, "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) });
  };
  return {
    post,
    signedPost,
    send: (envelope: Record<string, unknown>, headers: Record<string, string> = {}) => signedPost(JSON.stringify(envelope), headers),
    retry: (envelope: Record<string, unknown>, attempt = 1) => signedPost(JSON.stringify(envelope), { "x-slack-retry-num": String(attempt), "x-slack-retry-reason": "http_timeout" }),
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

export type SlackApp = { clientId: string; clientSecret: string; redirectUri: string };
type Grant = { team: string; user: string; scopes: string[]; tokenParts: [string, string] };

export const grantedScopes = sharedUserScopes;

export function startFakeSlackApi(app: SlackApp) {
  const grants = new Map<string, Grant>();
  let nextAnswer: { status: number; body?: Record<string, unknown> } | undefined;
  let hold: { arrived: () => void; aborted: () => void; released: Promise<void> } | undefined;
  let stall: { headersSent: () => void; aborted: () => void } | undefined;
  const exchanged: { code: string; redirectUri: string }[] = [];
  const isApp = (authorization: string | null) => authorization === `Basic ${btoa(`${app.clientId}:${app.clientSecret}`)}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/api/oauth.v2.access" || request.method !== "POST") return new Response(null, { status: 404 });
      const form = new URLSearchParams(await request.text());
      const held = hold;
      hold = undefined;
      if (held) {
        request.signal.addEventListener("abort", held.aborted);
        held.arrived();
        await held.released;
      }
      const stalled = stall;
      stall = undefined;
      if (stalled) {
        request.signal.addEventListener("abort", stalled.aborted);
        const body = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{"ok":true,')), cancel: stalled.aborted });
        queueMicrotask(stalled.headersSent);
        return new Response(body, { headers: { "content-type": "application/json" } });
      }
      const answer = nextAnswer;
      nextAnswer = undefined;
      if (answer) return Response.json(answer.body ?? {}, { status: answer.status });
      if (!isApp(request.headers.get("authorization"))) return Response.json({ ok: false, error: "invalid_client" });
      const code = form.get("code") ?? "";
      const grant = grants.get(code);
      grants.delete(code);
      exchanged.push({ code, redirectUri: form.get("redirect_uri") ?? "" });
      if (!grant || form.get("redirect_uri") !== app.redirectUri) return Response.json({ ok: false, error: "invalid_code" });
      return Response.json({
        ok: true,
        app_id: "A0000000001",
        authed_user: { id: grant.user, scope: grant.scopes.join(","), access_token: `xoxp-${grant.tokenParts[0]}-${grant.tokenParts[1]}`, token_type: "user" },
        team: { id: grant.team, name: "Test team" },
        enterprise: null,
        is_enterprise_install: false,
      });
    },
  });
  return {
    apiBase: new URL("/api/", server.url),
    exchanged,
    approve(team: string, user: string, scopes = grantedScopes) {
      const code = crypto.randomUUID();
      const tokenParts: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
      grants.set(code, { team, user, scopes, tokenParts });
      return { code, tokenParts };
    },
    answerNext(status: number, body?: Record<string, unknown>) {
      nextAnswer = { status, body };
    },
    holdNext() {
      let arrived = () => {};
      let aborted = () => {};
      let release = () => {};
      const exchangeArrived = new Promise<void>((resolve) => (arrived = resolve));
      const exchangeAborted = new Promise<void>((resolve) => (aborted = resolve));
      hold = { arrived, aborted, released: new Promise<void>((resolve) => (release = resolve)) };
      return { exchangeArrived, exchangeAborted, release };
    },
    stallBodyNext() {
      let headersSent = () => {};
      let aborted = () => {};
      const answered = new Promise<void>((resolve) => (headersSent = resolve));
      const exchangeAborted = new Promise<void>((resolve) => (aborted = resolve));
      stall = { headersSent, aborted };
      return { headersSent: answered.then(() => fetch(new URL("ping", server.url))).then(() => undefined), exchangeAborted };
    },
    stop: () => server.stop(true),
  };
}

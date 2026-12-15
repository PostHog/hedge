import { createHmac } from "node:crypto";
import { sharedUserScopes } from "./scopes.ts";

export type SlackClock = { now: () => number };

export function slackSignature(signingSecret: string, timestampSeconds: number, body: string) {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestampSeconds}:${body}`).digest("hex")}`;
}

export function fakeSlack(routerUrl: URL, signingSecret: string, clock: SlackClock) {
  const eventsUrl = new URL("/slack/events", routerUrl);
  const interactionsUrl = new URL("/slack/interactions", routerUrl);
  const post = (body: string, headers: Record<string, string>, url = eventsUrl) => fetch(url, { method: "POST", headers: { "content-type": url === eventsUrl ? "application/json" : "application/x-www-form-urlencoded", ...headers }, body });
  const form = (payload: unknown) => new URLSearchParams({ payload: typeof payload === "string" ? payload : JSON.stringify(payload) }).toString();
  const deliveriesSignedAt = (signingClock: SlackClock) => {
    const signed = (body: string) => {
      const timestamp = Math.floor(signingClock.now() / 1000);
      return { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) };
    };
    const signedPost = (body: string, headers: Record<string, string> = {}) => post(body, { ...headers, ...signed(body) });
    return {
      signedPost,
      interact: (payload: unknown) => post(form(payload), signed(form(payload)), interactionsUrl),
      send: (envelope: Record<string, unknown>, headers: Record<string, string> = {}) => signedPost(JSON.stringify(envelope), headers),
      retry: (envelope: Record<string, unknown>, attempt = 1) => signedPost(JSON.stringify(envelope), { "x-slack-retry-num": String(attempt), "x-slack-retry-reason": "http_timeout" }),
    };
  };
  return {
    post,
    interactUnsigned: (payload: unknown) => post(form(payload), {}, interactionsUrl),
    ...deliveriesSignedAt(clock),
    secondsLater: (seconds: number) => deliveriesSignedAt({ now: () => clock.now() + seconds * 1000 }),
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

export function channelIdChanged(team: string, from: string, to: string, eventTs: string, overrides: Record<string, unknown> = {}) {
  return reactionAdded(team, "", { event_time: Number(eventTs.split(".")[0]), event: { type: "channel_id_changed", old_channel_id: from, new_channel_id: to, event_ts: eventTs }, ...overrides });
}

export function appMention(team: string, user: string) {
  return reactionAdded(team, user, {
    event: { type: "app_mention", user, text: "<@U0000000BOT> look at this", ts: "1700000000.000300", channel: "C0000000001", event_ts: "1700000000.000300" },
  });
}

export function homeOpened(team: string, user: string, tab = "home") {
  return reactionAdded(team, user, { event: { type: "app_home_opened", user, channel: "D0000000001", tab, event_ts: "1700000000.000700" } });
}

export function mentionIn(team: string, user: string, event: Record<string, unknown> = {}, envelope: Record<string, unknown> = { is_ext_shared_channel: false }) {
  return reactionAdded(team, user, { ...envelope, event: { type: "app_mention", user, text: "<@U0000000BOT> hello", ts: "1700000000.000800", channel: "C0000000002", event_ts: "1700000000.000800", ...event } });
}

export function directMessageIn(team: string, user: string, event: Record<string, unknown> = {}, envelope: Record<string, unknown> = { is_ext_shared_channel: false }) {
  const ts = `1700000010.${String(eventCount + 1).padStart(6, "0")}`;
  return reactionAdded(team, user, { ...envelope, event: { type: "message", channel_type: "im", user, text: "", ts, channel: "D0000000001", event_ts: ts, ...event } });
}

export function dmForwardClick(team: string, user: string, value: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "block_actions",
    team: { id: team, domain: "test-team" },
    user: { id: user, username: "someone", name: "someone", team_id: team },
    api_app_id: "A0000000001",
    token: "verification-token-unused",
    container: { type: "message", message_ts: "1700000001.000200", channel_id: "D0000000001", is_ephemeral: false, thread_ts: "1700000010.000001" },
    trigger_id: "1000000000009.1000000000001.0123456789abcdef0123456789abcdef",
    channel: { id: "D0000000001", name: "directmessage" },
    actions: [{ type: "button", action_id: "hedge_dm_forward_open", block_id: "b1", value, action_ts: "1700000011.000001", text: { type: "plain_text", text: "Choose thread" } }],
    is_enterprise_install: false,
    enterprise: null,
    ...overrides,
  };
}

export function homeClick(team: string, user: string, value: string, actionTs: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "block_actions",
    team: { id: team, domain: "test-team" },
    user: { id: user, team_id: team },
    api_app_id: "A0000000001",
    view: { id: "V0000000001", type: "home", team_id: team },
    actions: [{ type: "button", action_id: "hedge_visible_replies", block_id: "b1", value, action_ts: actionTs, text: { type: "plain_text", text: "Turn on" } }],
    ...overrides,
  };
}

export function muteClick(team: string, user: string, value: string, actionTs: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "block_actions",
    team: { id: team, domain: "test-team" },
    user: { id: user, username: "someone", name: "someone", team_id: team },
    api_app_id: "A0000000001",
    token: "verification-token-unused",
    container: { type: "message", message_ts: "1700000001.000200", channel_id: "C0000000001", is_ephemeral: false, thread_ts: "1700000000.000100" },
    trigger_id: "1000000000003.1000000000001.0123456789abcdef0123456789abcdef",
    channel: { id: "C0000000001", name: "general" },
    message: { type: "message", ts: "1700000001.000200", thread_ts: "1700000000.000100", text: "a status", blocks: [] },
    state: { values: {} },
    response_url: "https://hooks.slack.invalid/actions/T0000000001/1000000000003/unused",
    actions: [{ type: "button", action_id: "hedge_mute_thread", block_id: "bM6pA", value, action_ts: actionTs, text: { type: "plain_text", text: "Mute", emoji: true } }],
    is_enterprise_install: false,
    enterprise: null,
    ...overrides,
  };
}

export function messageShortcut(team: string, user: string, message: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return {
    type: "message_action",
    token: "verification-token-unused",
    action_ts: "1700000002.000100",
    team: { id: team, domain: "test-team" },
    user: { id: user, username: "someone", name: "someone", team_id: team },
    channel: { id: "C0000000001", name: "general" },
    is_enterprise_install: false,
    enterprise: null,
    callback_id: "hedge_route_to_thread",
    trigger_id: "1000000000001.1000000000001.0123456789abcdef0123456789abcdef",
    response_url: "https://hooks.slack.invalid/app/T0000000001/1000000000001/unused",
    message_ts: "1700000000.000100",
    message: { type: "message", user: "U0000000099", text: "The build fails on main", ts: "1700000000.000100", team, ...message },
    ...overrides,
  };
}

const shortcutView = (team: string, nonce: string, viewId: string, values: Record<string, unknown> = {}) => ({
  id: viewId,
  team_id: team,
  type: "modal",
  callback_id: "hedge_route_to_thread",
  private_metadata: nonce,
  hash: "1700000002.abcdefgh",
  title: { type: "plain_text", text: "Send to Hedge thread", emoji: true },
  state: { values },
  app_id: "A0000000001",
  bot_id: "B0000000BOT",
});

export function threadSuggestion(team: string, user: string, nonce: string, value: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "block_suggestion",
    user: { id: user, username: "someone", name: "someone", team_id: team },
    container: { type: "view", view_id: "V0000000002" },
    api_app_id: "A0000000001",
    token: "verification-token-unused",
    action_id: "hedge_target_thread",
    block_id: "hedge_target_block",
    value,
    team: { id: team, domain: "test-team" },
    enterprise: null,
    is_enterprise_install: false,
    view: shortcutView(team, nonce, "V0000000002"),
    ...overrides,
  };
}

export function viewSubmission(team: string, user: string, nonce: string, { viewId = "V0000000002", target = "env-1/thread-1" as string | null, instruction = null as string | null } = {}, overrides: Record<string, unknown> = {}) {
  const values = {
    hedge_target_block: { hedge_target_thread: { type: "external_select", selected_option: target === null ? null : { text: { type: "plain_text", text: "Fix the build", emoji: true }, value: target } } },
    hedge_instruction_block: { hedge_instruction: { type: "plain_text_input", value: instruction } },
  };
  return {
    type: "view_submission",
    team: { id: team, domain: "test-team" },
    user: { id: user, username: "someone", name: "someone", team_id: team },
    api_app_id: "A0000000001",
    token: "verification-token-unused",
    trigger_id: "1000000000002.1000000000001.0123456789abcdef0123456789abcdef",
    view: shortcutView(team, nonce, viewId, values),
    response_urls: [],
    is_enterprise_install: false,
    enterprise: null,
    ...overrides,
  };
}

export type SlackApp = { clientId: string; clientSecret: string; redirectUri: string };
type Grant = { team: string; user: string; scopes: string[]; tokenParts: [string, string] };

export const grantedScopes = sharedUserScopes;

export type BotCall = { method: string; args: Record<string, string>; authorization: string | null };
type BotAnswer = { status: number; body: Record<string, unknown>; headers?: Record<string, string> };
export const botMethods = ["auth.test", "reactions.get", "reactions.add", "reactions.remove", "chat.postEphemeral", "chat.postMessage", "chat.update", "chat.delete", "views.publish", "views.open"];

function botAnswerOf(method: string, args: Record<string, string>, team: string): Record<string, unknown> {
  if (method === "auth.test") return { ok: true, url: "https://test-team.slack.com/", team: "Test team", user: "hedge", team_id: team, user_id: "U0000000BOT", bot_id: "B0000000BOT", is_enterprise_install: false };
  if (method === "reactions.get") return { ok: true, type: "message", channel: args.channel, message: { type: "message", user: "U0000000099", text: "a marked message", ts: args.timestamp, team, reactions: [{ name: "eyes", users: ["U0000000001"], count: 1 }] } };
  if (method === "views.publish") return { ok: true, view: { id: "V0000000001", type: "home" } };
  if (method === "views.open") return { ok: true, view: { id: "V0000000002", type: "modal" } };
  if (method === "chat.postEphemeral") return { ok: true, message_ts: "1700000001.000100" };
  if (method === "chat.postMessage") return { ok: true, channel: args.channel, ts: "1700000001.000200", message: { type: "message", text: args.text, ts: "1700000001.000200" } };
  if (method === "chat.update") return { ok: true, channel: args.channel, ts: args.ts, text: args.text, message: { type: "message", text: args.text, ts: args.ts } };
  if (method === "chat.delete") return { ok: true, channel: args.channel, ts: args.ts };
  return { ok: true };
}

export function startFakeSlackApi(app: SlackApp, bot: { token: string; team: string }, slackNow: () => number = Date.now) {
  const botCalls: BotCall[] = [];
  const served: { method: string; status: number }[] = [];
  const cooldowns = new Map<string, number>();
  const botAnswers = new Map<string, BotAnswer[]>();
  const botHolds = new Map<string, { arrive: () => void; released: Promise<void> }>();
  const threads = new Map<string, string>();
  const answerBot = async (method: string, request: Request) => {
    const args = Object.fromEntries(new URLSearchParams(await request.text()));
    const authorization = request.headers.get("authorization");
    botCalls.push({ method, args, authorization });
    if (authorization !== `Bearer ${bot.token}`) return Response.json({ ok: false, error: "invalid_auth" });
    const arrivedAt = slackNow();
    const coolingMs = (cooldowns.get(method) ?? arrivedAt) - arrivedAt;
    const queued = coolingMs > 0 ? undefined : botAnswers.get(method)?.shift();
    const held = botHolds.get(method);
    if (held) {
      held.arrive();
      await held.released;
    }
    const answer = (body: Record<string, unknown>, status = 200, headers?: Record<string, string>) => {
      served.push({ method, status });
      return Response.json(body, { status, headers });
    };
    if (coolingMs > 0) return answer({ ok: false, error: "ratelimited" }, 429, { "retry-after": String(Math.ceil(coolingMs / 1000)) });
    const announced = queued?.status === 429 ? queued.headers?.["retry-after"] : undefined;
    if (announced !== undefined && /^\d+$/.test(announced)) cooldowns.set(method, arrivedAt + Number(announced) * 1000);
    if (queued) return answer(queued.body, queued.status, queued.headers);
    const body = botAnswerOf(method, args, bot.team);
    const parent = threads.get(args.timestamp ?? "");
    if (method === "reactions.get" && parent) Object.assign(body.message as Record<string, unknown>, { thread_ts: parent });
    return answer(body);
  };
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
      const method = new URL(request.url).pathname.replace(/^\/api\//, "");
      if (request.method === "POST" && botMethods.includes(method)) return answerBot(method, request);
      if (method !== "oauth.v2.access" || request.method !== "POST") return new Response(null, { status: 404 });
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
    botCalls,
    callsOf: (method: string) => botCalls.filter((call) => call.method === method),
    statusesOf: (method: string) => served.filter((one) => one.method === method).map((one) => one.status),
    answerBot(method: string, body: Record<string, unknown>, status = 200, headers?: Record<string, string>) {
      botAnswers.set(method, [...(botAnswers.get(method) ?? []), { status, body, headers }]);
    },
    holdBot(method: string) {
      let release = () => {};
      let count = 0;
      const waiters: { count: number; wake: () => void }[] = [];
      const arrive = () => {
        count += 1;
        for (const waiter of waiters.filter((one) => one.count <= count)) waiter.wake();
      };
      const arrived = (wanted: number) => new Promise<void>((wake) => (count >= wanted ? wake() : waiters.push({ count: wanted, wake })));
      botHolds.set(method, { arrive, released: new Promise<void>((resolve) => (release = resolve)) });
      return {
        callArrived: arrived(1),
        arrived,
        release() {
          botHolds.delete(method);
          release();
        },
      };
    },
    threadReply(ts: string, parent: string) {
      threads.set(ts, parent);
    },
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

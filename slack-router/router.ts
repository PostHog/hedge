import { allowRevokeKeyOf } from "./allow-button.ts";
import { createAllowRevokes } from "./allow-revokes.ts";
import { createCounts } from "./counts.ts";
import { channelMoveDeadlineMs, createSlackEvents } from "./events.ts";
import { createHome } from "./home.ts";
import { defaultIntroLimit, type IntroLimit } from "./intro-limit.ts";
import { createHubConnections, type HubSocketData } from "./hub-connection.ts";
import { createPairing, type SlackAppConfig } from "./pairing.ts";
import { createNotices } from "./notices.ts";
import { createRoutes, type Person } from "./routes.ts";
import { createChannelPosts } from "./channel-posts.ts";
import { createShortcuts } from "./shortcuts.ts";
import { createMuteClicks, isMuteClick } from "./mute.ts";
import { muteKeyOf } from "./mute-button.ts";
import { hubFrameBytesLimit } from "./wire.ts";
import { openStore } from "./store.ts";
import { createHourReport, hourReportIntervalMs, type Analytics } from "./hour-report.ts";
import { createSlackSignatures } from "./slack-signature.ts";
import { botTeamOf, slackBot } from "./slack-api.ts";
import { defaultLinkHosts } from "./slack-text.ts";
import { createWrites, statusLimits, writeBudgetMs, type StatusLimits } from "./writes.ts";
import { createSourceLimit, defaultLimitPerMinute, sourceOf, type LimitedPath, type LimitPerMinute } from "./source-limit.ts";

export type Every = (intervalMs: number, run: () => void) => () => void;
export type RouterOptions = { signingSecret: string; credentialKey: string; slackApp: SlackAppConfig; botToken: string; slackBotApi?: string; allowVisibleReplies?: boolean; linkHosts?: string[]; team: string; databaseUrl: string; now: () => number; monotonic: () => number; every: Every; log: (line: string) => unknown; clientAddressHeader?: string; limitPerMinute?: LimitPerMinute; introLimit?: IntroLimit; statusLimits?: Partial<StatusLimits>; analytics?: Analytics };

export const sweepIntervalMs = 60_000;
export const markSweepIntervalMs = 60 * 60_000;
export const pingIntervalMs = 30_000;
export const minimumCredentialKeyLength = 32;

const once = (every: Every) => (ms: number, run: () => void) => {
  const stop = every(ms, () => {
    stop();
    run();
  });
  return stop;
};

export const realEvery: Every = (intervalMs, run) => {
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
};

const limitedPathOf = (pathname: string): LimitedPath | undefined => (pathname === "/hub" ? "hub" : pathname === "/slack/oauth/callback" ? "callback" : undefined);

export async function startRouter(options: RouterOptions & { hostname?: string; port?: number }) {
  if (!options.signingSecret) throw new Error("the router needs Slack's signing secret");
  if (options.credentialKey.length < minimumCredentialKeyLength) throw new Error(`the router needs a credential key of at least ${minimumCredentialKeyLength} characters`);
  const slack = slackBot(options.botToken, options.slackBotApi);
  const checked = new AbortController();
  const stopChecking = once(options.every)(writeBudgetMs, () => checked.abort());
  const botTeam = await botTeamOf(slack, checked.signal).finally(stopChecking);
  if (botTeam === undefined) throw new Error("Slack did not confirm SLACK_BOT_TOKEN");
  if (botTeam !== options.team) throw new Error("SLACK_BOT_TOKEN belongs to another Slack workspace than HEDGE_ROUTER_ALLOWED_TEAM");
  const counts = createCounts(options.now, options.log);
  const store = await openStore(options.databaseUrl, { now: options.now, after: once(options.every), counts });
  const notices = createNotices({ slack, counts, monotonic: options.monotonic, after: once(options.every) });
  const routes = createRoutes(options.now, counts, store.highestGeneration, notices.replaced);
  const allowVisibleReplies = options.allowVisibleReplies === true;
  const home = createHome({ team: options.team, allowVisibleReplies, store, slack, counts, routes, monotonic: options.monotonic, after: once(options.every), permit: (person, choice) => hubs.permit(person, choice), introLimit: options.introLimit ?? defaultIntroLimit });
  const channelMoved = (team: string, from: string, to: string, order: number) => {
    const moving = store.moveMutedChannel(team, from, to, order).then((move) => {
      writes.moved(team, from, move.to);
      channelPosts.moved(team, from, move.to);
      return move;
    });
    moving.catch(() => undefined);
    return store.answered(moving, channelMoveDeadlineMs).then(
      () => {
        counts.wrote("channelMove", "ok");
        return true;
      },
      () => {
        counts.wrote("channelMove", "failed");
        return false;
      },
    );
  };
  const signatures = createSlackSignatures(options.signingSecret, options.now);
  const events = createSlackEvents({ signatures, team: options.team, monotonic: options.monotonic, counts, routes, home, directMessage: (person, channel, ts, event) => shortcuts.directMessage(person, channel, ts, event), channelMoved });
  const pairing = createPairing({ slackApp: options.slackApp, team: options.team, credentialKey: options.credentialKey, now: options.now, monotonic: options.monotonic, after: once(options.every), counts, issueGeneration: (person) => store.answered(store.issueGeneration(person, routes.nextGeneration())), paired: notices.paired });
  let checkingRevokes = false;
  const revokeMarked = () => {
    const connected = routes.connected();
    if (checkingRevokes || connected.length === 0) return;
    checkingRevokes = true;
    const reading = store.minGenerations(options.team, connected.map(({ user }) => user));
    reading.catch(() => undefined);
    void Promise.resolve()
      .then(() => store.answered(reading))
      .then(
        (rows) => rows.forEach(({ person, minGeneration }) => routes.revokeBelow(person, minGeneration)),
        () => undefined,
      )
      .finally(() => (checkingRevokes = false));
  };
  const muteKey = muteKeyOf(options.credentialKey);
  const limit = createSourceLimit(options.monotonic, options.limitPerMinute ?? defaultLimitPerMinute);
  const linkHosts = [...defaultLinkHosts, ...(options.linkHosts ?? [])];
  const writes = createWrites({ store, slack, counts, routes, now: options.now, monotonic: options.monotonic, after: once(options.every), allowVisibleReplies, linkHosts, statusLimits: { ...statusLimits, ...options.statusLimits }, muteKey, allowRevokeKey: allowRevokeKeyOf(muteKey) });
  const mute = createMuteClicks({ team: options.team, key: muteKey, store, slack, counts, now: options.now, monotonic: options.monotonic, after: once(options.every), allowVisibleReplies, queueStatus: writes.queueStatus });
  const channelPosts = createChannelPosts({ team: options.team, muteKey, store, slack, counts, now: options.now, monotonic: options.monotonic, after: once(options.every), allowVisibleReplies, queueStatus: writes.queueStatus });
  const allowRevokes = createAllowRevokes({ team: options.team, muteKey, store, slack, counts, now: options.now, monotonic: options.monotonic, after: once(options.every), endLocal: (person, id, revoked) => writes.endLocal(person, id, revoked) });
  const shortcutHubs = {
    shortcutHubOf: (person: Person) => hubs.shortcutHubOf(person),
    bufferedHubOf: (person: Person, generation: number, requireForwardStarts = false) => hubs.bufferedHubOf(person, generation, requireForwardStarts),
    allowHubOf: (person: Person) => hubs.allowHubOf(person),
    bufferedAllowHubOf: (person: Person, generation: number, requireChannelThreads = false) => hubs.bufferedAllowHubOf(person, generation, requireChannelThreads),
    listThreads: (person: Person, query: string, generation: number, replyableOnly?: true) => hubs.listThreads(person, query, generation, replyableOnly),
  };
  const shortcuts = createShortcuts({ signatures, team: options.team, store, slack, counts, routes, hubs: shortcutHubs, home, mute: { handles: isMuteClick, click: mute.click, overflow: mute.overflow }, channelPosts, allowRevokes, allowVisibleReplies, registerPlace: events.registerPlace, now: options.now, monotonic: options.monotonic, after: once(options.every) });
  const hubs = createHubConnections({ credentialKey: options.credentialKey, team: options.team, now: options.now, monotonic: options.monotonic, after: once(options.every), routes, pairing, store, placeDeliveredTo: events.placeDeliveredTo, writes, allowVisibleReplies });
  const server = Bun.serve<HubSocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    maxRequestBodySize: 1024 * 1024,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      const limited = limitedPathOf(pathname);
      const source = sourceOf(request, server.requestIP(request)?.address, options.clientAddressHeader);
      if (limited && !limit.allows(limited, source)) {
        counts.add("sourceLimited");
        return new Response("Too many requests from this address. Try again in a minute.\n", { status: 429, headers: { "retry-after": limit.retryAfterSeconds() } });
      }
      if (pathname === "/slack/events" && request.method === "POST") return events.fetch(request);
      if (pathname === "/slack/interactions" && request.method === "POST") return shortcuts.interact(request);
      if (pathname === "/slack/oauth/callback" && request.method === "GET") return pairing.callback(request);
      if (pathname === "/hub" && !hubs.hasRoomForAnother(source)) return new Response(null, { status: 503 });
      if (pathname === "/hub" && server.upgrade(request, { data: hubs.socketData(source) })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: { ...hubs.handlers, maxPayloadLength: hubFrameBytesLimit, backpressureLimit: 4 * 1024 * 1024, closeOnBackpressureLimit: true },
  });
  const stopPinging = options.every(pingIntervalMs, () => {
    hubs.ping();
    revokeMarked();
  });
  const stopSweeping = options.every(sweepIntervalMs, () => {
    routes.sweep();
    notices.sweep();
    hubs.sweep();
    pairing.sweep();
    events.sweep();
    signatures.sweep();
    home.sweep();
    shortcuts.sweep();
    mute.sweep();
    channelPosts.sweep();
    allowRevokes.sweep();
    writes.sweep();
    counts.writeFinishedHours();
  });
  const stopSweepingMarks = options.every(markSweepIntervalMs, () => void store.sweep());
  const analytics = options.analytics;
  const reportHour = analytics && createHourReport({ analytics, now: options.now, after: once(options.every), counts, funnel: (at) => store.answered(store.funnel(options.team, at)), connectedHubs: () => routes.connected().length });
  const stopReporting = reportHour ? options.every(hourReportIntervalMs, () => void reportHour()) : () => undefined;
  let stopped = false;
  return {
    url: server.url,
    stop() {
      if (stopped) return;
      stopped = true;
      stopSweeping();
      stopSweepingMarks();
      stopReporting();
      stopPinging();
      server.stop(true);
      void store.close();
      counts.writeAllHours();
    },
  };
}

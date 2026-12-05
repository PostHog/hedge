import { createSlackEvents } from "./events.ts";
import { createHubConnections, type HubSocketData } from "./hub-connection.ts";
import { createPairing, type Allowlist, type SlackAppConfig } from "./pairing.ts";
import { createRoutes } from "./routes.ts";

export type Every = (intervalMs: number, run: () => void) => () => void;
export type RouterOptions = { signingSecret: string; credentialKey: string; slackApp: SlackAppConfig; allow: Allowlist; now: () => number; every: Every };

export const sweepIntervalMs = 60_000;
export const minimumCredentialKeyLength = 32;

export const realEvery: Every = (intervalMs, run) => {
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
};

export function startRouter(options: RouterOptions & { hostname?: string; port?: number }) {
  if (!options.signingSecret) throw new Error("the router needs Slack's signing secret");
  if (options.credentialKey.length < minimumCredentialKeyLength) throw new Error(`the router needs a credential key of at least ${minimumCredentialKeyLength} characters`);
  for (const name of ["clientId", "clientSecret", "redirectUri"] as const) if (!options.slackApp[name].trim()) throw new Error(`the router needs the Slack app's ${name}`);
  if (options.slackApp.userScopes.length === 0 || options.slackApp.userScopes.some((scope) => !scope.trim())) throw new Error("the router needs the Slack app's user scopes");
  if (!options.allow.team || options.allow.users.length === 0) throw new Error("the router needs an allowlist with a workspace and at least one person");
  const routes = createRoutes(options.now);
  const events = createSlackEvents({ signingSecret: options.signingSecret, now: options.now, routes });
  const pairing = createPairing({ slackApp: options.slackApp, allow: options.allow, credentialKey: options.credentialKey, now: options.now, nextGeneration: routes.nextGeneration });
  const hubs = createHubConnections({ credentialKey: options.credentialKey, allow: options.allow, now: options.now, routes, pairing });
  const server = Bun.serve<HubSocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    maxRequestBodySize: 1024 * 1024,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/slack/events" && request.method === "POST") return events.fetch(request);
      if (pathname === "/slack/oauth/callback" && request.method === "GET") return pairing.callback(request);
      if (pathname === "/hub" && !hubs.hasRoomForAnother()) return new Response(null, { status: 503 });
      if (pathname === "/hub" && server.upgrade(request, { data: hubs.socketData() })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: { ...hubs.handlers, maxPayloadLength: 64 * 1024, backpressureLimit: 4 * 1024 * 1024, closeOnBackpressureLimit: true },
  });
  const stopSweeping = options.every(sweepIntervalMs, () => {
    routes.sweep();
    hubs.sweep();
    pairing.sweep();
    events.sweep();
  });
  return {
    url: server.url,
    stop() {
      stopSweeping();
      server.stop(true);
    },
  };
}

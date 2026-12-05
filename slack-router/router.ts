import { createCounts } from "./counts.ts";
import { createSlackEvents } from "./events.ts";
import { createHubConnections, type HubSocketData } from "./hub-connection.ts";
import { createRoutes } from "./routes.ts";

export type Every = (intervalMs: number, run: () => void) => () => void;
export type RouterOptions = { signingSecret: string; credentialKey: string; now: () => number; every: Every; log: (line: string) => unknown };

export const sweepIntervalMs = 60_000;
export const minimumCredentialKeyLength = 32;

export const realEvery: Every = (intervalMs, run) => {
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
};

export function startRouter(options: RouterOptions & { hostname?: string; port?: number }) {
  if (!options.signingSecret) throw new Error("the router needs Slack's signing secret");
  if (options.credentialKey.length < minimumCredentialKeyLength) throw new Error(`the router needs a credential key of at least ${minimumCredentialKeyLength} characters`);
  const counts = createCounts(options.now, options.log);
  const routes = createRoutes(options.now, counts);
  const events = createSlackEvents({ signingSecret: options.signingSecret, now: options.now, counts, routes });
  const hubs = createHubConnections({ credentialKey: options.credentialKey, now: options.now, routes });
  const server = Bun.serve<HubSocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    maxRequestBodySize: 1024 * 1024,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/slack/events" && request.method === "POST") return events.fetch(request);
      if (pathname === "/hub" && !hubs.hasRoomForAnother()) return new Response(null, { status: 503 });
      if (pathname === "/hub" && server.upgrade(request, { data: hubs.socketData() })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: { ...hubs.handlers, maxPayloadLength: 64 * 1024, backpressureLimit: 4 * 1024 * 1024, closeOnBackpressureLimit: true },
  });
  const stopSweeping = options.every(sweepIntervalMs, () => {
    routes.sweep();
    hubs.sweep();
    events.sweep();
    counts.writeFinishedHours();
  });
  return {
    url: server.url,
    stop() {
      stopSweeping();
      server.stop(true);
    },
  };
}

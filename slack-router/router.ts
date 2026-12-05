import { createCounts } from "./counts.ts";
import { createSlackEvents } from "./events.ts";
import { createHubConnections, type HubSocketData } from "./hub-connection.ts";
import { createRoutes } from "./routes.ts";

export type Every = (intervalMs: number, run: () => void) => () => void;
export type RouterOptions = { signingSecret: string; credentialKey: string; now: () => number; every: Every; log: (line: string) => void };

export const sweepIntervalMs = 60_000;

export const realEvery: Every = (intervalMs, run) => {
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
};

export function startRouter(options: RouterOptions & { hostname?: string; port?: number }) {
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
      if (pathname === "/hub" && server.upgrade(request, { data: hubs.socketData() })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: { ...hubs.handlers, maxPayloadLength: 64 * 1024 },
  });
  const stopSweeping = options.every(sweepIntervalMs, () => {
    routes.sweep();
    hubs.sweep();
    events.sweep();
    counts.flushFinishedHour();
  });
  return {
    url: server.url,
    stop() {
      stopSweeping();
      server.stop(true);
    },
  };
}

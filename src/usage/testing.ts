import { afterAll, afterEach, beforeAll } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { captureHost, installStatePath, type InstallState } from "./install.ts";

export type Captured = { to: string; api_key: string; batch: Array<{ event: string; timestamp: string; properties: Record<string, unknown> }> };

/** A local capture server: send reaches it in place of the Hedge project, and each request names where it was sent. */
export function captureServer() {
  const received: Captured[] = [];
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => (received.push({ to: request.headers.get("x-sent-to") ?? new URL(request.url).pathname, ...((await request.json()) as Omit<Captured, "to">) }), new Response("{}")) });
  });
  afterAll(() => server.stop(true));
  afterEach(() => void (received.length = 0));
  const send = ((url: string, init: RequestInit) => fetch(url.replace(captureHost, `http://127.0.0.1:${server.port}`), { ...init, headers: { ...(init.headers as Record<string, string>), "x-sent-to": url } })) as typeof fetch;
  return { received, send, address: () => `http://127.0.0.1:${server.port}` };
}

export const installState = (home: string): InstallState | undefined => (existsSync(installStatePath(home)) ? JSON.parse(readFileSync(installStatePath(home), "utf8")) : undefined);

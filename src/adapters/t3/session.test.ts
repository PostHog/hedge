import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { shellToken, startT3Stub, type T3Stub } from "../../integrations/t3/testing.ts";
import { connect, localT3Server, t3ServerOn } from "./session.ts";

const real = globalThis.WebSocket;
let stub: T3Stub | undefined;
afterEach(async () => {
  globalThis.WebSocket = real;
  await stub?.stop();
  stub = undefined;
});

test("closes the socket when the handshake fails", async () => {
  const sockets: Array<{ closed: number }> = [];
  class FailingSocket {
    closed = 0;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onerror?.());
    }
    close() {
      this.closed++;
    }
  }
  globalThis.WebSocket = FailingSocket as unknown as typeof WebSocket;
  expect(connect("http://127.0.0.1:1", "token")).rejects.toThrow("T3 Code did not answer at http://127.0.0.1:1");
  await Promise.resolve();
  expect(sockets.map((socket) => socket.closed)).toEqual([1]);
});

test.if(process.platform === "linux")("works inside a session that the running T3 server issues, and revokes the session before it returns", async () => {
  const shell = { projects: [], threads: [] };
  stub = await startT3Stub({ shell });
  const answer = await localT3Server.session(stub.home, (rpc) => rpc.get("/api/orchestration/shell"));
  expect(answer).toEqual(shell);
  expect(await stub.cliCalls()).toEqual(["auth session issue --json --ttl 5m --label hedge --subject hedge", "auth session revoke shell-session"]);
});

test.if(process.platform === "linux")("on a Mac, works in a session that this home's T3 server issued, past a T3 home and dev server the session sets, and the token stops working once Hedge revokes it; Linux keeps them", async () => {
  const shell = { projects: [], threads: [] };
  stub = await startT3Stub({ shell, sessionsPerHome: true });
  const shellNow = () => fetch(`${stub!.origin}/api/orchestration/shell`, { headers: { authorization: `Bearer ${shellToken}`, "x-t3-orchestration-protocol": "2" } });
  const before = { home: process.env.T3CODE_HOME, dev: process.env.VITE_DEV_SERVER_URL };
  process.env.T3CODE_HOME = "/elsewhere/.t3";
  process.env.VITE_DEV_SERVER_URL = "http://127.0.0.1:5733";
  try {
    const during: number[] = [];
    const answer = await t3ServerOn("darwin").session(stub.home, async (rpc) => (during.push((await shellNow()).status), rpc.get("/api/orchestration/shell")));
    expect({ answer, during, after: (await shellNow()).status }).toEqual({ answer: shell, during: [200], after: 401 });
    await expect(t3ServerOn("linux").session(stub.home, (rpc) => rpc.get("/api/orchestration/shell"))).rejects.toThrow("T3 Code answered /api/orchestration/shell with 401");
    expect(readFileSync(join(stub.home, "issued-in"), "utf8")).toBe(`/\n${process.cwd()}\n`);
  } finally {
    for (const [name, value] of [["T3CODE_HOME", before.home], ["VITE_DEV_SERVER_URL", before.dev]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("rejects calls at once after T3 closes the connection, rather than waiting for the timeout", async () => {
  const server = Bun.serve({ port: 0, fetch: (request, upgrade) => (upgrade.upgrade(request) ? undefined : new Response("no", { status: 400 })), websocket: { message: (socket) => socket.close() } });
  try {
    const t3 = await connect(`http://127.0.0.1:${server.port}`, "token");
    await expect(t3.request("server.updateSettings", {}, false)).rejects.toThrow("T3 Code closed the connection");
    await expect(t3.request("server.getConfig", {}, false)).rejects.toThrow("T3 Code closed the connection");
  } finally {
    await server.stop(true);
  }
}, 2000);

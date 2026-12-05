import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const cliOfOneHome = [
  "[ $# -eq 0 ] && { echo t3-stub-running; read -r _; exit 0; }",
  'here=$(cd "$(dirname "$0")" && pwd)',
  'folder=$(pwd); found=""',
  'while :; do [ -d "$folder/.t3" ] && { found="$folder/.t3"; break; }; [ "$folder" = / ] && break; folder=$(dirname "$folder"); done',
  'home=${found:-${T3CODE_HOME:-$here/.t3}}',
  'ours=no; [ "$home" = "$here/.t3" ] && [ -z "${VITE_DEV_SERVER_URL:-}" ] && ours=yes',
  'case "$*" in',
  `  "auth session issue"*) if [ $ours = yes ]; then rm -f "$here/revoked"; token=${shellToken}; else token=another-home-token; fi; printf '{"sessionId":"shell-session","token":"%s"}\\n' "$token" ;;`,
  '  "auth session revoke shell-session") [ $ours = no ] || : > "$here/revoked" ;;',
  "esac",
  "",
].join("\n");

test.if(process.platform === "linux")("on a Mac, works in a session that this home's T3 server issued, past a worktree's .t3 and a T3 home and dev server the session sets, and the token works only between issue and revoke; Linux keeps each override", async () => {
  const shell = { projects: [], threads: [] };
  stub = await startT3Stub({ shell, sessionsPerHome: true });
  writeFileSync(join(stub.home, "t3-server.js"), cliOfOneHome);
  writeFileSync(join(stub.home, "revoked"), "");
  const shellNow = async () => (await fetch(`${stub!.origin}/api/orchestration/shell`, { headers: { authorization: `Bearer ${shellToken}`, "x-t3-orchestration-protocol": "2" } })).status;
  const worktree = mkdtempSync(join(tmpdir(), "worktree-"));
  mkdirSync(join(worktree, ".t3"));
  const plain = mkdtempSync(join(tmpdir(), "plain-"));
  const before = { cwd: process.cwd(), home: process.env.T3CODE_HOME, dev: process.env.VITE_DEV_SERVER_URL };
  const sessionWith = async (platform: NodeJS.Platform, folder: string, env: { T3CODE_HOME?: string; VITE_DEV_SERVER_URL?: string }) => {
    process.chdir(folder);
    for (const name of ["T3CODE_HOME", "VITE_DEV_SERVER_URL"] as const) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    const during: number[] = [];
    const answer = await t3ServerOn(platform).session(stub!.home, async (rpc) => (during.push(await shellNow()), rpc.get("/api/orchestration/shell"))).catch((error: Error) => error.message);
    return { answer, during, after: await shellNow() };
  };
  try {
    const unused = await shellNow();
    const mac = await sessionWith("darwin", worktree, { T3CODE_HOME: "/elsewhere/.t3", VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" });
    const linux = await sessionWith("linux", plain, {});
    const linuxHome = await sessionWith("linux", plain, { T3CODE_HOME: "/elsewhere/.t3" });
    const linuxDev = await sessionWith("linux", plain, { VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" });
    const refused = { answer: "T3 Code answered /api/orchestration/shell with 401", during: [401], after: 401 };
    expect({ unused, mac, linux, linuxHome, linuxDev }).toEqual({ unused: 401, mac: { answer: shell, during: [200], after: 401 }, linux: { answer: shell, during: [200], after: 401 }, linuxHome: refused, linuxDev: refused });
  } finally {
    process.chdir(before.cwd);
    for (const [name, value] of [["T3CODE_HOME", before.home], ["VITE_DEV_SERVER_URL", before.dev]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(worktree, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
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

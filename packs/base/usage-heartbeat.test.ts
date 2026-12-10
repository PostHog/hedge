import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { main } from "../../src/cli.ts";
import { isolateGit, tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, resolveEngine } from "../../src/testing/packs.ts";
import { spawnAsync } from "../../src/testing/spawn.ts";
import { captureHost, hedgeProject, installSpoolPath, installStatePath } from "../../src/usage/install.ts";
import { shareUsageHook } from "./hooks/share-usage.ts";

isolateGit();
const engineRoot = join(import.meta.dir, "../..");
const launcher = join(engineRoot, "hedge");
const temp = tempDirs();
afterEach(() => temp.cleanup());

type Received = { to: string; api_key: string; batch: Array<{ event: string; properties: Record<string, unknown> }> };
const received: Received[] = [];
const connects: string[] = [];
let capture: ReturnType<typeof Bun.serve>;
let proxy: Server;
beforeAll(async () => {
  capture = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => (received.push({ to: request.headers.get("x-sent-to") ?? new URL(request.url).pathname, ...((await request.json()) as Omit<Received, "to">) }), new Response("{}")) });
  proxy = createServer((socket) => socket.once("data", (chunk) => (connects.push(chunk.toString().split("\r\n")[0]!), socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"))));
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
});
afterAll(() => (capture.stop(true), proxy.close()));
afterEach(() => void ((received.length = 0), (connects.length = 0)));

const send = ((url: string, init: RequestInit) => fetch(url.replace(captureHost, `http://127.0.0.1:${capture.port}`), { ...init, headers: { ...(init.headers as Record<string, string>), "x-sent-to": url } })) as typeof fetch;
const proxyUrl = () => `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
const install = (home: string) => (existsSync(installStatePath(home)) ? JSON.parse(readFileSync(installStatePath(home), "utf8")) : {});

async function hedge(args: string[], home: string, env: Record<string, string> = {}, sending: typeof fetch = send) {
  const runHedgeSteps = async (command: string[]) => (command[1] === launcher ? (await hedge(command.slice(2), home, { HEDGE_PROFILE_DIR: join(home, "profile") })).code : 0);
  const lines: string[] = [];
  const code = await main(args, { home, engineRoot, platform: "linux", env, print: (line) => lines.push(line), fail: (line) => lines.push(line), run: runHedgeSteps, send: sending });
  return { code, output: lines.join("\n") };
}

async function machine(fields: Record<string, unknown> = {}) {
  const home = temp.make("home-");
  const profile = join(home, "profile");
  mkdirSync(profile);
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "both", settings: {}, workflows: {}, ...fields }));
  mkdirSync(join(home, ".bun/bin"), { recursive: true });
  symlinkSync(process.execPath, join(home, ".bun/bin/bun"));
  expect((await hedge(["apply", "--profile", profile], home)).code).toBe(0);
  return home;
}

const childEnv = (home: string, extra: Record<string, string> = {}) => ({ HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...extra });

describe("the ask for a profile set up before Hedge asked", () => {
  const startSession = async (home: string, source = "startup") => {
    const child = Bun.spawn([process.execPath, join(home, ".config/hedge/hooks/SessionStart/share-usage.ts"), "claude"], { env: childEnv(home), stdin: new TextEncoder().encode(JSON.stringify({ session_id: "s1", source })), stdout: "pipe", stderr: "pipe" });
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return stdout ? (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : undefined;
  };

  test("the hook that apply installs asks once, in the first new session, and leaves the answer to the person", async () => {
    const home = await machine();
    expect(await startSession(home, "resume")).toBeUndefined();
    const ask = await startSession(home);
    expect(ask).toContain("Share anonymous usage with the Hedge team?");
    expect(ask).toContain("hedge share-usage on or hedge share-usage off");
    expect(await startSession(home)).toBeUndefined();
    expect(install(home).shareUsage).toBeUndefined();
  });

  test("stays quiet on a node beside the hub, under DO_NOT_TRACK, and once the person answered", async () => {
    const asked = (home: string, env: Record<string, string> = {}) => shareUsageHook(env)("claude", async () => JSON.stringify({ source: "startup" }), home);
    const node = await machine();
    const name = JSON.parse(readFileSync(join(node, ".config/hedge/machine.json"), "utf8")).name as string;
    const profile = join(node, "profile/hedge.json");
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), hub: "hub-1", devboxes: [name] }));
    const answered = await machine();
    await hedge(["share-usage", "off"], answered);
    const notTracked = await machine();
    expect([(await asked(node)).stdout, (await asked(notTracked, { DO_NOT_TRACK: "1" })).stdout, (await asked(answered)).stdout]).toEqual(["", "", ""]);
    expect((await asked(notTracked)).stdout).toContain("hedge share-usage on");
  });
});

describe("the usage-heartbeat job", () => {
  async function runJob(home: string) {
    const job = resolveEngine([await engineSource()], {}, devbox).jobs.find((item) => item.id === "usage-heartbeat")!;
    const script = join(temp.make("job-"), "job.ts");
    writeFileSync(script, `import { nightlyCommand } from ${JSON.stringify(join(engineRoot, "packs/base/lib/nightly.ts"))};\nprocess.exit(await nightlyCommand(${JSON.stringify(job.command.slice(2))}, { home: ${JSON.stringify(home)}, engineRoot: ${JSON.stringify(engineRoot)}, now: () => new Date("2026-12-11T01:00:00Z") }));\n`);
    return spawnAsync([process.execPath, script], { env: childEnv(home, { HEDGE_JOB: "1", HTTPS_PROXY: proxyUrl(), https_proxy: proxyUrl() }) });
  }

  test("is on by default, reaches the Hedge project only once the person said yes, and fails so the next hour retries when the send fails", async () => {
    const off = await machine();
    await hedge(["share-usage", "off"], off);
    expect((await runJob(off)).exitCode).toBe(0);
    expect(connects).toEqual([]);
    const on = await machine();
    await hedge(["share-usage", "on"], on);
    expect((await runJob(on)).exitCode).toBe(1);
    expect(connects).toEqual(["CONNECT us.i.posthog.com:443 HTTP/1.1"]);
  });
});

test("with both the Usage events workflow and sharing on, each destination gets only its own events, and turning the workflow off leaves the shared events alone", async () => {
  const key = ["phc", "test", crypto.randomUUID().replaceAll("-", "")].join("_");
  const destination = { "base.usageHost": `http://127.0.0.1:${capture.port}`, "base.usageProjectKey": key };
  const home = await machine({ settings: destination, workflows: { "usage-events": true } });
  await hedge(["share-usage", "on"], home);
  await hedge(["settings"], home);
  await hedge(["share-usage", "send"], home, { HEDGE_JOB: "1" });
  expect((await hedge(["usage", "flush"], home)).code).toBe(0);
  expect(received.map((request) => [request.to, request.api_key, [...new Set(request.batch.map((event) => event.event))]])).toEqual([
    [`${captureHost}/batch/`, hedgeProject, ["hedge heartbeat"]],
    ["/batch/", key, ["hedge command"]],
  ]);
  writeFileSync(installSpoolPath(home), `${JSON.stringify({ event: "hedge heartbeat", timestamp: "2026-12-10T00:00:00.000Z", properties: {} })}\n`);
  writeFileSync(join(home, "profile/hedge.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "profile/hedge.json"), "utf8")), workflows: {} }));
  expect((await hedge(["apply", "--profile", join(home, "profile")], home)).code).toBe(0);
  await hedge(["settings"], home);
  expect(existsSync(installSpoolPath(home))).toBe(true);
});

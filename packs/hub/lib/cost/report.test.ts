import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startT3Stub } from "../../../../src/integrations/t3/testing.ts";
import { tempDirs } from "../../../../src/testing/git.ts";
import type { ShellSnapshot } from "../../../base/lib/t3/index.ts";
import { costSessionHook } from "../../hooks/cost-session.ts";
import { proxyUrl } from "../cli-proxy-balance.ts";
import { roleHome } from "../run-testing.ts";
import type { Result } from "../process.ts";
import { costCommand } from "./collect.ts";
import shellFixture from "./t3-shell.fixture.json";
import queueFixture from "./usage-queue.fixture.json";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const managementKey = "e3".repeat(32);
const [claudeIndex, codexIndex] = [["0a1b2c3d", "4e5f6a7b"].join(""), ["9c8d7e6f", "5a4b3c2d"].join("")];
const [conductor, lane, loner] = shellFixture.threads.map((thread) => thread.id) as [string, string, string];
const lanePr = "https://github.com/example/product/pull/110";
const at = (time: string) => Date.parse(`2026-12-04T${time}Z`);
const claudeReset = at("00:30:00") / 1000;
type Usage = { time: string; session: string; parent?: string; model: string; used?: number; resetsAt?: string; input?: number; cacheRead?: number; cacheWrite?: number; output?: number };
const fullTime = (time: string) => (time.includes("T") ? time : `2026-12-04T${time}Z`);

function record(usage: Usage) {
  const claude = usage.model.startsWith("claude");
  const base = structuredClone(queueFixture[claude ? 0 : 1]!) as Record<string, any>;
  base.timestamp = fullTime(usage.time);
  base.session_id = usage.session;
  base.model = usage.model;
  base.auth_index = claude ? claudeIndex : codexIndex;
  if (usage.parent) base.parent_session_id = usage.parent; else delete base.parent_session_id;
  base.token_breakdown = { ...base.token_breakdown, unclassified_tokens: 0, input: { uncached_tokens: usage.input ?? 100, cache_read_tokens: usage.cacheRead ?? 0, cache_write_tokens: usage.cacheWrite ?? 0 }, output: { total_tokens: usage.output ?? 100 } };
  const headers = base.response_headers as Record<string, string[]>;
  const reset = usage.resetsAt ? [String(Date.parse(usage.resetsAt) / 1000)] : undefined;
  if (claude) Object.assign(headers, { "Anthropic-Ratelimit-Unified-7d-Utilization": [String((usage.used ?? 0) / 100)], "Anthropic-Ratelimit-Unified-7d-Reset": reset ?? [String(claudeReset)] });
  else {
    if (reset) headers["X-Codex-Secondary-Reset-At"] = reset;
    headers["X-Codex-Secondary-Used-Percent"] = [String(usage.used ?? 0)];
  }
  if (usage.used === undefined) for (const name of Object.keys(headers)) delete headers[name];
  return base;
}

function proxy() {
  const queue: unknown[] = [];
  let hangNext = false;
  let release = () => {};
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${managementKey}`) return new Response("no", { status: 401 });
    const url = new URL(String(input));
    if ((init?.method ?? "GET") !== "GET" || url.origin !== new URL(proxyUrl).origin || url.pathname !== "/v0/management/usage-queue") return new Response("no", { status: 404 });
    if (hangNext) {
      hangNext = false;
      return new Promise<Response>((resolve) => { release = () => resolve(Response.json([])); });
    }
    return Response.json(queue.splice(0, Number(new URL(String(input)).searchParams.get("count"))));
  };
  return { queue, fetch, hang: () => { hangNext = true; }, release: () => release() };
}

function hub() {
  const home = roleHome(temp.make("hedge-cost-hub-"), "hub");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  return home;
}

function checkout(origin: string) {
  const dir = temp.make("hedge-cost-checkout-");
  Bun.spawnSync(["git", "-C", dir, "init", "-q", "-b", "cost-branch"]);
  Bun.spawnSync(["git", "-C", dir, "config", "remote.origin.url", origin]);
  return dir;
}

const sessionRow = (home: string, provider: string, time: string, payload: object, env: Record<string, string>) =>
  costSessionHook(env, () => at(time))(provider, async () => JSON.stringify(payload), home);

type Peer = string | number | ((command: string) => Promise<Result>);

function peerHome() {
  const home = temp.make("hedge-cost-peer-");
  mkdirSync(join(home, ".local/share/hedge/engine"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge/engine/hedge"), `exec bun '${join(import.meta.dir, "peer-testing.ts")}' "$@"\n`);
  return home;
}

async function peerAnswer(home: string, command: string, now: number): Promise<Result> {
  const child = Bun.spawn(["sh", "-c", command], { env: { PATH: process.env.PATH, HOME: home, HEDGE_TEST_NOW: String(now) }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function cost(home: string, args: string[], now: number, peers: Record<string, Peer> = {}, onPrint = (_text: string) => {}) {
  const out: string[] = [];
  const log: string[] = [];
  const warnings: string[] = [];
  const ask = async (peer: Peer | undefined, command: string) => (typeof peer === "function" ? peer(command) : typeof peer === "string" ? peerAnswer(peer, command, now) : { code: peer ?? 255, stdout: "", stderr: "" });
  const reach = () => ({ aliases: Object.keys(peers), ask: (alias: string, command: string) => ask(peers[alias], command) });
  const code = await costCommand(args, { home, env: { PATH: process.env.PATH }, fetch: activeProxy.fetch, now: () => now, peers: reach, print: (text) => { onPrint(text); out.push(text); }, warn: (line) => warnings.push(line), log: (line) => log.push(line) });
  return { code, out: out.join(""), log, warnings };
}

let activeProxy = proxy();

async function collect(home: string, time: string, usages: Usage[] = []) {
  activeProxy.queue.push(...usages.map(record));
  return cost(home, ["collect"], at(time));
}

async function withT3(homes: string[], shell: ShellSnapshot) {
  const stub = await startT3Stub({ shell });
  for (const home of homes) {
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    copyFileSync(join(stub.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
  }
  return stub;
}

const weight = { opus: (u: Usage) => (u.input ?? 100) * 4 + (u.cacheRead ?? 0) * 0.2 + (u.cacheWrite ?? 0) * 5 + (u.output ?? 100) * 20, sonnet: () => 100 * 2 + 100 * 10, haiku: () => 100 * 0.1 + 100 * 0.5 };
const round = (value: number) => Math.round(value * 10_000) / 10_000;
const tokens = (...usages: Usage[]) => ({
  input: usages.reduce((sum, u) => sum + (u.input ?? 100), 0), cacheRead: usages.reduce((sum, u) => sum + (u.cacheRead ?? 0), 0),
  cacheWrite: usages.reduce((sum, u) => sum + (u.cacheWrite ?? 0), 0), output: usages.reduce((sum, u) => sum + (u.output ?? 100), 0), unclassified: 0,
});

async function dayOfWork() {
  activeProxy = proxy();
  const home = hub();
  const peer = peerHome();
  const product = checkout("https://github.com/example/product.git");
  const onLane = { T3CODE_THREAD_ID: lane };
  await sessionRow(home, "claude", "00:00:30", { hook_event_name: "SessionStart", session_id: "claude-a", cwd: product, source: "startup" }, onLane);
  await sessionRow(home, "claude", "00:00:40", { hook_event_name: "PostToolUse", session_id: "claude-a", cwd: product, tool_name: "Skill", tool_input: { skill: "tdd" } }, onLane);
  await sessionRow(home, "claude", "00:05:00", { hook_event_name: "UserPromptSubmit", session_id: "claude-a", cwd: product, prompt: "go on" }, onLane);
  await sessionRow(peer, "codex", "00:10:00", { hook_event_name: "SessionStart", session_id: "codex-b", source: "startup" }, { T3CODE_THREAD_ID: conductor });
  await sessionRow(peer, "claude", "00:12:00", { hook_event_name: "SessionStart", session_id: "claude-c" }, { T3CODE_THREAD_ID: loner });
  const usages = {
    lead: { time: "00:01:00", session: "claude-a", model: "claude-opus-5-6", used: 12, cacheRead: 1000, cacheWrite: 100 },
    helper: { time: "00:02:00", session: "claude-x", parent: "claude-a", model: "claude-sonnet-5-5", used: 11 },
    stray: { time: "00:06:00", session: "claude-u", model: "claude-opus-5-6", used: 13 },
    quiet: { time: "00:07:00", session: "claude-a", model: "claude-haiku-5-5" },
    codexFirst: { time: "00:11:00", session: "codex-b", model: "gpt-6.2-sol", used: 20 },
    loner: { time: "00:13:00", session: "claude-c", model: "claude-opus-5-6", used: 13 },
    codexLater: { time: "00:25:00", session: "codex-b", model: "gpt-6.2-sol", used: 25 },
    afterReset: { time: "00:38:00", session: "claude-a", model: "claude-opus-5-6" },
  } satisfies Record<string, Usage>;
  await collect(home, "00:00:00", [{ time: "2026-12-03T23:59:00Z", session: "claude-a", model: "claude-opus-5-6", used: 10 }]);
  await collect(home, "00:05:00", [usages.lead, usages.helper]);
  await collect(home, "00:10:00", [usages.stray, usages.quiet]);
  await collect(home, "00:15:00", [usages.codexFirst, usages.loner]);
  for (const time of ["00:30:00", "00:35:00", "00:40:00"]) await collect(home, time, time === "00:30:00" ? [usages.codexLater] : time === "00:40:00" ? [usages.afterReset] : []);
  await collect(home, "00:45:00");
  activeProxy.hang();
  const hanging = collect(home, "00:47:00");
  const finish = async () => { activeProxy.release(); await hanging; };
  return { home, peer, usages, finish };
}

const dailyPath = (home: string, day = "2026-12-04") => join(home, `.local/state/hedge/cost/daily/${day}.json`);
const requestsPath = (home: string, day = "2026-12-04") => join(home, `.local/state/hedge/cost/requests/${day}.jsonl`);
const fixtureShell = () => structuredClone(shellFixture) as unknown as ShellSnapshot;

test("hedge cost report joins the proxy's requests with the session rows of the hub and its peers, splits each subscription's rise by weighted tokens, and saves the day", async () => {
  const { home, peer, usages, finish } = await dayOfWork();
  const shell = fixtureShell();
  shell.threads[2]!.lineage = { parentThreadId: 42 as never, relationshipToParent: "subagent" };
  const stub = await withT3([home, peer], shell);
  try {
    const { code, out } = await cost(home, ["report", "--day", "2026-12-04", "--json"], at("00:50:00"), { "devbox-1": peer, "devbox-idle": peerHome(), "devbox-off": 255 });
    expect(code).toBe(0);
    const daily = JSON.parse(out);
    expect(JSON.parse(readFileSync(dailyPath(home), "utf8"))).toEqual(daily);
    expect(daily.unpriced).toEqual([]);
    const claudeWeights = [weight.opus(usages.lead), weight.sonnet(), weight.opus(usages.stray), weight.haiku(), weight.opus(usages.loner)];
    const share = (part: number) => round((3 * part) / claudeWeights.reduce((sum, value) => sum + value, 0));
    expect(daily.subscriptions).toEqual([
      { subscription: claudeIndex.slice(0, 8), provider: "claude", rise: 3, allocated: 3, unallocated: 0 },
      { subscription: codexIndex.slice(0, 8), provider: "codex", rise: 5, allocated: 0, unallocated: 5, noBaseline: true },
    ]);
    expect(daily.drainGaps).toEqual([{ from: at("00:15:00"), to: at("00:30:00") }]);
    expect(daily.unfinishedDrains).toEqual([at("00:47:00")]);
    expect(daily.unreached).toEqual([{ machine: "devbox-off", reason: "exit 255" }]);
    expect(daily.threads).toEqual([
      {
        thread: lane, parent: conductor, prs: [{ url: lanePr, state: "open" }], repo: "example/product",
        tokens: tokens(usages.lead, usages.helper, usages.quiet, usages.afterReset), pp: share(weight.opus(usages.lead) + weight.sonnet() + weight.haiku()),
        skills: {
          tdd: { tokens: tokens(usages.lead, usages.helper), pp: share(weight.opus(usages.lead) + weight.sonnet()) },
          "(none)": { tokens: tokens(usages.quiet, usages.afterReset), pp: share(weight.haiku()) },
        },
      },
      expect.objectContaining({ thread: loner, prs: [], pp: share(weight.opus(usages.loner)), tokens: tokens(usages.loner) }),
      expect.objectContaining({ thread: conductor, pp: 0, tokens: tokens(usages.codexFirst, usages.codexLater) }),
    ]);
    expect(daily.threads[1]).not.toHaveProperty("parent");
    expect(daily.unattributed).toEqual({ tokens: tokens(usages.stray), pp: share(weight.opus(usages.stray)), requests: 1, sessions: 1 });
    expect(daily.coverage).toMatchObject({ requests: 8, joined: 7 });
  } finally {
    await finish();
    await stub.stop();
  }
});

async function quotaHub(threads: Array<[provider: string, session: string, thread: string]>, schedule: Record<string, Usage[]>, collects: string[]) {
  activeProxy = proxy();
  const home = hub();
  for (const [provider, session, thread] of threads) await sessionRow(home, provider, "00:00:30", { hook_event_name: "SessionStart", session_id: session }, { T3CODE_THREAD_ID: thread });
  for (const time of collects.map(fullTime).toSorted()) {
    activeProxy.queue.push(...(schedule[time] ?? []).map(record));
    await cost(home, ["collect"], Date.parse(time));
  }
  return home;
}

const everyFiveMinutes = (from: string, count: number) => Array.from({ length: count }, (_, index) => new Date(Date.parse(fullTime(from)) + index * 300_000).toISOString().replace(".000", ""));
const opus = "claude-opus-5-6";
const oldWeekEnds = "2026-12-04T00:20:00Z";
const newWeekEnds = "2026-12-11T00:20:00Z";
const reportOf = async (home: string) => JSON.parse((await cost(home, ["report", "--json"], at("00:45:00"))).out);
const ppByThread = (daily: { threads: Array<{ thread: string; pp: number }> }) => Object.fromEntries(daily.threads.map((row) => [row.thread, row.pp]));

test("hedge cost report starts a week that resets during the day at 0", async () => {
  const home = await quotaHub([["claude", "claude-new", "thread-new"]], {
    "2026-12-03T20:05:00Z": [{ time: "2026-12-03T20:00:00Z", session: "claude-old", model: opus, used: 50, resetsAt: oldWeekEnds }],
    "2026-12-04T00:30:00Z": [{ time: "00:30:00", session: "claude-new", model: opus, used: 2, resetsAt: newWeekEnds }],
    "2026-12-04T00:35:00Z": [{ time: "00:35:00", session: "claude-new", model: opus, used: 3, resetsAt: newWeekEnds }],
  }, ["2026-12-03T20:05:00Z", ...everyFiveMinutes("00:00:00", 9)]);
  const daily = await reportOf(home);
  expect(daily.subscriptions).toEqual([{ subscription: claudeIndex.slice(0, 8), provider: "claude", rise: 3, allocated: 3, unallocated: 0 }]);
  expect(ppByThread(daily)).toEqual({ "thread-new": 3 });
});

test("hedge cost report gives a request without quota headers a share only between two samples of one week", async () => {
  const home = await quotaHub([["claude", "claude-outside", "thread-outside"], ["claude", "claude-tie", "thread-tie"], ["claude", "claude-between", "thread-between"], ["claude", "claude-new", "thread-new"]], {
    "2026-12-04T00:25:00Z": [{ time: "00:25:00", session: "claude-outside", model: opus }],
    "2026-12-04T00:30:00Z": [{ time: "00:30:00", session: "claude-tie", model: opus }, { time: "00:30:00", session: "claude-new", model: opus, used: 1, resetsAt: newWeekEnds }],
    "2026-12-04T00:35:00Z": [{ time: "00:35:00", session: "claude-between", model: opus }],
    "2026-12-04T00:40:00Z": [{ time: "00:40:00", session: "claude-new", model: opus, used: 3, resetsAt: newWeekEnds }],
  }, everyFiveMinutes("00:00:00", 9));
  const daily = await reportOf(home);
  expect(ppByThread(daily)).toEqual({ "thread-new": 2, "thread-between": 1, "thread-outside": 0, "thread-tie": 0 });
  expect(daily.subscriptions).toEqual([{ subscription: claudeIndex.slice(0, 8), provider: "claude", rise: 3, allocated: 3, unallocated: 0 }]);
});

test("hedge cost report leaves a step across the night's drain gap unallocated", async () => {
  const home = await quotaHub([["codex", "codex-today", "thread-codex"]], {
    "2026-12-03T23:05:00Z": [{ time: "2026-12-03T23:00:00Z", session: "codex-old", model: "gpt-6.2-sol", used: 10 }],
    "2026-12-04T00:10:00Z": [{ time: "00:05:00", session: "codex-today", model: "gpt-6.2-sol", used: 15 }],
  }, ["2026-12-03T23:05:00Z", ...everyFiveMinutes("2026-12-03T23:40:00Z", 13)]);
  const daily = await reportOf(home);
  expect(daily.subscriptions).toEqual([{ subscription: codexIndex.slice(0, 8), provider: "codex", rise: 5, allocated: 0, unallocated: 5 }]);
  expect(daily.drainGaps).toEqual([]);
});

test("hedge cost report prices the review model gpt-6.1-sol at its own list price", async () => {
  const home = await quotaHub([["codex", "codex-review", "thread-review"]], {
    "2026-12-04T00:30:00Z": [{ time: "00:30:00", session: "codex-review", model: "gpt-6.1-sol", used: 2, resetsAt: newWeekEnds }],
  }, everyFiveMinutes("00:00:00", 9));
  expect((await reportOf(home)).unpriced).toEqual([]);
});

test("hedge cost report prices gpt-6.3-astra at its own list price and weights it above gpt-6.2-sol", async () => {
  const home = await quotaHub([["codex", "codex-init", "thread-init"], ["codex", "codex-astra", "thread-astra"], ["codex", "codex-sol", "thread-sol"]], {
    "2026-12-04T00:25:00Z": [{ time: "00:25:00", session: "codex-init", model: "gpt-6.2-sol", used: 1, resetsAt: newWeekEnds }],
    "2026-12-04T00:35:00Z": [{ time: "00:35:00", session: "codex-sol", model: "gpt-6.2-sol" }],
    "2026-12-04T00:40:00Z": [{ time: "00:40:00", session: "codex-astra", model: "gpt-6.3-astra", used: 6, resetsAt: newWeekEnds }],
  }, everyFiveMinutes("00:00:00", 9));
  const daily = await reportOf(home);
  expect(daily.unpriced).toEqual([]);
  expect(ppByThread(daily)).toEqual({ "thread-init": 1, "thread-astra": 4, "thread-sol": 1 });
});

test("hedge cost report counts a skill of any name, constructor included", async () => {
  const home = await quotaHub([["claude", "claude-new", "thread-new"]], {
    "2026-12-04T00:30:00Z": [{ time: "00:30:00", session: "claude-new", model: opus, used: 2, resetsAt: newWeekEnds }],
  }, everyFiveMinutes("00:00:00", 9));
  await sessionRow(home, "claude", "00:00:40", { hook_event_name: "PostToolUse", session_id: "claude-new", tool_name: "Skill", tool_input: { skill: "constructor" } }, { T3CODE_THREAD_ID: "thread-new" });
  expect((await reportOf(home)).threads[0].skills).toEqual({ constructor: expect.objectContaining({ pp: 2 }) });
});

test("hedge cost report keeps the saved report when a rebuild cannot reach a machine that spent", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home, peer], fixtureShell());
  try {
    const now = at("00:50:00");
    await cost(home, ["report"], now, { "devbox-1": peer });
    const complete = readFileSync(dailyPath(home), "utf8");
    const json = await cost(home, ["report", "--json"], now, { "devbox-1": 255 });
    expect(json.out).toBe(`${JSON.stringify(JSON.parse(complete))}\n`);
    expect(json.warnings).toEqual(["Kept the saved report: this run gives fewer tokens to 2 of the saved report's threads."]);
    expect(readFileSync(dailyPath(home), "utf8")).toBe(complete);
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report keeps the saved report when a T3 whose links the saved one holds does not answer", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home, peer], fixtureShell());
  try {
    await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    const complete = readFileSync(dailyPath(home), "utf8");
    rmSync(join(peer, ".t3/userdata/server-runtime.json"));
    expect((await cost(home, ["report", "--last", "1"], Date.parse("2026-12-05T01:00:00Z"), { "devbox-1": peer })).out).toBe("2026-12-04: Kept the saved report: T3 on devbox-1 did not answer, so this run lacks the parent and pull requests of 1 of the saved report's threads.\n");
    expect(readFileSync(dailyPath(home), "utf8")).toBe(complete);
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report saves a rebuild when only a machine that spent nothing is unreached", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home, peer], fixtureShell());
  try {
    const now = at("00:50:00");
    await cost(home, ["report"], now, { "devbox-1": peer });
    expect((await cost(home, ["report"], now, { "devbox-1": peer, "devbox-new": 255 })).out).toContain("Not reached: devbox-new (exit 255).");
    expect(JSON.parse(readFileSync(dailyPath(home), "utf8")).unreached).toEqual([{ machine: "devbox-new", reason: "exit 255" }]);
    expect(readdirSync(join(home, ".local/state/hedge/cost/daily"))).toEqual(["2026-12-04.json"]);
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report keeps the saved report when a rebuild gives a saved thread fewer tokens, even when late requests keep the joined count", async () => {
  const { home, peer, finish } = await dayOfWork();
  try {
    await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    const complete = readFileSync(dailyPath(home), "utf8");
    await finish();
    await collect(home, "00:49:00", ["00:48:10", "00:48:20", "00:48:30"].map((time) => ({ time, session: "claude-a", model: opus })));
    expect((await cost(home, ["report"], at("00:50:00"))).out).toStartWith("Kept the saved report: this run gives fewer tokens to 2 of the saved report's threads.\n\nCost on 2026-12-04 (UTC)");
    expect(readFileSync(dailyPath(home), "utf8")).toBe(complete);
  } finally {
    await finish();
  }
});

test("hedge cost report saves a rebuild when T3 answers with none of the named threads", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home, peer], fixtureShell());
  try {
    await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    await finish();
    await collect(home, "00:49:00", [{ time: "00:48:00", session: "claude-a", model: opus }]);
    const forgetful = fixtureShell();
    forgetful.threads = [];
    const forgot = await withT3([peer], forgetful);
    try {
      expect((await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer })).out).not.toContain("Kept the saved report");
      const rebuilt = JSON.parse(readFileSync(dailyPath(home), "utf8"));
      expect(rebuilt.coverage).toMatchObject({ requests: 9, joined: 8 });
    } finally {
      await forgot.stop();
    }
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report prints the day as text", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home], fixtureShell());
  try {
    const { out } = await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    expect(out).toContain(`Cost on 2026-12-04 (UTC), saved to ${dailyPath(home)}.`);
    expect(out).toContain(`example/product  ${lane}  ${lanePr}  parent ${conductor}\n    skills: tdd `);
    expect(out).toContain("Join coverage: 88% of 8 requests");
    expect(out).toContain(`${codexIndex.slice(0, 8)} (codex): rose 5 pp, 0.00 pp allocated, 5.00 pp not. The day before gave no value, so the rise starts at the day's first value.`);
    expect(out).toContain("Drain gaps of 10 minutes or more: 00:15 to 00:30.\nDrains that started and never ended: 00:47.");
    expect(out).toContain("Not reached: devbox-1 (T3 did not answer, so its threads have no parent or pull requests).");
    expect(out).toContain("A heuristic");
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report --last rebuilds the days before today from the request rows it read before it asked the devboxes", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home, peer], fixtureShell());
  try {
    const nextDay = Date.parse("2026-12-06T00:30:00Z");
    const pruneWhileAsking = async (command: string) => {
      rmSync(requestsPath(home));
      return peerAnswer(peer, command, nextDay);
    };
    expect((await cost(home, ["report", "--last", "2"], nextDay, { "devbox-1": pruneWhileAsking })).out).toBe("2026-12-04: 3 threads, join coverage 88%.\n2026-12-05: no request rows, so its report stays as it was.\n");
    expect(JSON.parse(readFileSync(dailyPath(home), "utf8")).coverage).toMatchObject({ requests: 8, joined: 7 });
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report rebuilds a saved day for 2 days after it ends, and keeps it after that", async () => {
  const { home, peer, finish } = await dayOfWork();
  try {
    await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    await finish();
    await collect(home, "00:49:00", [{ time: "00:48:00", session: "claude-a", model: opus, used: 12 }]);
    const late = await cost(home, ["report", "--day", "2026-12-04", "--json"], Date.parse("2026-12-06T23:00:00Z"), { "devbox-1": peer });
    expect(JSON.parse(late.out).coverage).toMatchObject({ requests: 9, joined: 8 });
    const saved = readFileSync(dailyPath(home), "utf8");
    await collect(home, "00:49:30", [{ time: "00:49:10", session: "claude-a", model: opus, used: 12 }]);
    const old = await cost(home, ["report", "--day", "2026-12-04", "--json"], Date.parse("2026-12-07T01:00:00Z"), { "devbox-1": peer });
    expect(old.warnings).toEqual(["Kept the saved report: the day ended more than 2 days ago."]);
    expect(readFileSync(dailyPath(home), "utf8")).toBe(saved);
  } finally {
    await finish();
  }
});

test("hedge cost report prints a saved day once its request rows are gone, without reading the drain log", async () => {
  const { home, peer, finish } = await dayOfWork();
  try {
    await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    await finish();
    const saved = readFileSync(dailyPath(home), "utf8");
    rmSync(requestsPath(home));
    rmSync(join(home, ".local/state/hedge/cost/drains.jsonl"));
    mkdirSync(join(home, ".local/state/hedge/cost/drains.jsonl"));
    expect((await cost(home, ["report", "--day", "2026-12-04", "--json"], at("00:55:00"))).out).toBe(`${JSON.stringify(JSON.parse(saved))}\n`);
  } finally {
    await finish();
  }
});

test("hedge cost report refuses a day with neither request rows nor a saved report", async () => {
  await expect(cost(hub(), ["report", "--day", "2026-12-01"], at("00:50:00"))).rejects.toThrow("No request rows for 2026-12-01.");
});

test("hedge cost report prints only after it lets go of its lock, so a stalled reader holds up no other report", async () => {
  const { home, peer, finish } = await dayOfWork();
  try {
    const lock = join(home, ".local/state/hedge/cost-report.lock");
    const lockedWhilePrinting: boolean[] = [];
    const onPrint = () => { lockedWhilePrinting.push(Bun.spawnSync(["flock", "-n", lock, "true"]).exitCode !== 0); };
    for (const args of [["report"], ["report", "--json"], ["report", "--last", "2"]]) await cost(home, args, at("00:50:00"), { "devbox-1": peer }, onPrint);
    expect(lockedWhilePrinting.length).toBeGreaterThanOrEqual(4);
    expect(lockedWhilePrinting.filter(Boolean)).toEqual([]);
  } finally {
    await finish();
  }
});

const fullPipeRun = `
import fcntl, json, os, subprocess, sys, time
command = sys.argv[1:]
read, write = os.pipe()
fcntl.fcntl(write, 1031, 4096)
os.set_blocking(write, False)
filler = 0
try:
    while True:
        filler += os.write(write, b"-" * 4096)
except BlockingIOError:
    pass
os.set_blocking(write, True)
first = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=write, stderr=subprocess.DEVNULL)
os.close(write)
while first.poll() is None and "pipe_write" not in open(f"/proc/{first.pid}/wchan").read():
    time.sleep(0.005)
tries, second = 0, None
while tries < 300:
    tries += 1
    second = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True)
    if second.returncode == 0:
        break
blocked = first.poll() is None
received = b""
while chunk := os.read(read, 1 << 16):
    received += chunk
print(json.dumps({"secondCode": second.returncode, "second": second.stdout.decode(), "firstWasBlocked": blocked, "firstCode": first.wait(), "first": received[filler:].decode()}))
`;

test.skipIf(process.platform !== "linux" || !Bun.which("python3"))("a second hedge cost report finishes while the first waits on a full stdout pipe", async () => {
  const { home, finish } = await dayOfWork();
  try {
    const report = ["bun", join(import.meta.dir, "peer-testing.ts"), "cost", "report", "--day", "2026-12-04"];
    const child = Bun.spawn(["python3", "-I", "-c", fullPipeRun, ...report], { env: { PATH: process.env.PATH, HOME: home, HEDGE_TEST_NOW: String(at("00:50:00")) }, stdout: "pipe", stderr: "pipe" });
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    const run = JSON.parse(stdout) as { secondCode: number; second: string; firstWasBlocked: boolean; firstCode: number; first: string };
    expect([run.secondCode, run.firstWasBlocked, run.firstCode]).toEqual([0, true, 0]);
    expect(run.second).toContain("Cost on 2026-12-04 (UTC)");
    expect(run.first).toBe(run.second);
  } finally {
    await finish();
  }
});

test("a second hedge cost report ends at once while one runs", async () => {
  const { home, peer, finish } = await dayOfWork();
  try {
    const now = at("00:50:00");
    let asked = () => {};
    let release = () => {};
    const askedOnce = new Promise<void>((resolve) => { asked = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slowPeer = async (command: string) => { asked(); await held; return peerAnswer(peer, command, now); };
    const first = cost(home, ["report"], now, { "devbox-1": slowPeer });
    await askedOnce;
    const second = await cost(home, ["report"], now, { "devbox-1": peer });
    expect([second.code, second.out, second.warnings]).toEqual([1, "", ["hedge cost report is already running, so this run ends."]]);
    release();
    expect((await first).out).toContain("Cost on 2026-12-04 (UTC)");
  } finally {
    await finish();
  }
});

test("hedge cost report refuses unknown arguments", async () => {
  const home = hub();
  for (const args of [["--day", "2026-13-01"], ["--day"], ["--last", "0"], ["--last", "14"], ["--last", "2", "--json"], ["--day", "2026-12-04", "--last", "1"], ["--since", "2026-12-04"]]) {
    await expect(cost(home, ["report", ...args], at("00:50:00"))).rejects.toThrow("Usage: hedge cost report");
  }
});

test("hedge cost report runs only on the hub", async () => {
  await expect(cost(roleHome(temp.make("hedge-cost-node-"), "node"), ["report"], at("00:50:00"))).rejects.toThrow("runs only on the hub");
});

const lonerPr = "https://github.com/example/product/pull/120";
const helper = "mcp:00000000-0000-4000-8000-000000000009";
const unknownThread = "thread-t3-does-not-know";

async function twoDays() {
  const { home, peer, usages, finish } = await dayOfWork();
  const shell = fixtureShell();
  const stub = await withT3([home, peer], shell);
  await cost(home, ["report", "--day", "2026-12-04"], at("00:50:00"), { "devbox-1": peer });
  await finish();
  shell.threads[2]!.pullRequests = [{ ...structuredClone(shell.threads[1]!.pullRequests![0]!), url: lonerPr, number: 120 }];
  shell.threads.push({ ...structuredClone(shell.threads[1]!), id: helper, pullRequests: [], lineage: { parentThreadId: lane, rootThreadId: conductor, relationshipToParent: "subagent" } });
  await sessionRow(home, "claude", "00:00:00", { hook_event_name: "SessionStart", session_id: "claude-z" }, { T3CODE_THREAD_ID: unknownThread });
  await sessionRow(home, "claude", "00:00:00", { hook_event_name: "SessionStart", session_id: "claude-h" }, { T3CODE_THREAD_ID: helper });
  activeProxy = proxy();
  activeProxy.queue.push(...[{ ...usages.loner, time: "2026-12-05T00:01:00Z", used: 15 }, { ...usages.loner, session: "claude-z", time: "2026-12-05T00:02:00Z", used: 16 }, { ...usages.loner, session: "claude-h", time: "2026-12-05T00:03:00Z", used: 17 }].map(record));
  await cost(home, ["collect"], Date.parse("2026-12-05T00:05:00Z"));
  await cost(home, ["report", "--day", "2026-12-05"], Date.parse("2026-12-05T00:10:00Z"), { "devbox-1": peer });
  const days = ["2026-12-04", "2026-12-05"].map((day) => JSON.parse(readFileSync(dailyPath(home, day), "utf8")));
  const spendOf = (thread: string, from = 0) => days.slice(from).flatMap((daily) => daily.threads.filter((row: { thread: string }) => row.thread === thread));
  return { home, peer, shell, stub, spendOf };
}

const summed = (rows: Array<{ pp: number; tokens: Record<string, number> }>, threads = 1) => ({
  pp: round(rows.reduce((total, row) => total + row.pp, 0)),
  tokens: Object.fromEntries(Object.keys(rows[0]!.tokens).map((name) => [name, rows.reduce((total, row) => total + row.tokens[name]!, 0)])),
  threads,
});

test("hedge cost prs gives a thread's cost to its one pull request, else to its nearest ancestor's, and keeps threads with several or none apart", async () => {
  const { home, stub, spendOf } = await twoDays();
  try {
    const { code, out } = await cost(home, ["prs", "--json"], 0);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      since: "2026-12-04",
      prs: [{ url: lonerPr, state: "open", ...summed(spendOf(loner)) }, { url: lanePr, state: "open", ...summed([...spendOf(lane), ...spendOf(helper)], 2) }].sort((a, b) => b.pp - a.pp),
      several: summed(spendOf(conductor)),
      none: summed(spendOf(unknownThread)),
      incomplete: [],
      unreadable: [],
      lostParents: 0,
    });
    expect((await cost(home, ["prs"], 0)).out).toContain(`threads  ${lanePr} (open)\n`);
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs --since sums only the days from that day on", async () => {
  const { home, stub, spendOf } = await twoDays();
  try {
    expect(JSON.parse((await cost(home, ["prs", "--since", "2026-12-05", "--json"], 0)).out).prs).toEqual([{ url: lonerPr, state: "open", ...summed(spendOf(loner, 1)) }, { url: lanePr, state: "open", ...summed(spendOf(helper, 1)) }]);
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs takes each thread's links from the day built last, even a day before --since", async () => {
  const { home, peer, shell, stub } = await twoDays();
  try {
    shell.threads[2]!.pullRequests = [];
    await cost(home, ["report", "--day", "2026-12-04"], Date.parse("2026-12-05T00:20:00Z"), { "devbox-1": peer });
    expect(JSON.parse((await cost(home, ["prs", "--json"], 0)).out).prs.map((row: { url: string }) => row.url)).toEqual([lanePr]);
    expect(JSON.parse((await cost(home, ["prs", "--since", "2026-12-05", "--json"], 0)).out).prs.map((row: { url: string }) => row.url)).toEqual([lanePr]);
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs names the days whose report missed a machine or its T3", async () => {
  const { home, peer, stub } = await twoDays();
  try {
    await cost(home, ["report", "--day", "2026-12-05"], Date.parse("2026-12-05T00:20:00Z"), { "devbox-1": peer, "devbox-off": 255 });
    expect(JSON.parse((await cost(home, ["prs", "--json"], 0)).out).incomplete).toEqual(["2026-12-05"]);
    expect((await cost(home, ["prs"], 0)).out).toContain("Days whose report missed a machine or its T3, so some threads may lack their pull request: 2026-12-05.\n");
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs names the days whose older report gave links it used and missed a machine", async () => {
  const { home, peer, stub } = await twoDays();
  try {
    await cost(home, ["report", "--day", "2026-12-04"], Date.parse("2026-12-05T00:20:00Z"), { "devbox-1": peer, "devbox-off": 255 });
    expect(JSON.parse((await cost(home, ["prs", "--since", "2026-12-05", "--json"], 0)).out).incomplete).toEqual(["2026-12-04"]);
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs counts threads whose parent no report holds", async () => {
  const { home, peer, shell, stub } = await twoDays();
  try {
    shell.threads.push({ ...structuredClone(shell.threads[1]!), id: unknownThread, pullRequests: [], lineage: { parentThreadId: "thread-gone", rootThreadId: "thread-gone", relationshipToParent: "subagent" } });
    await cost(home, ["report", "--day", "2026-12-05"], Date.parse("2026-12-05T00:20:00Z"), { "devbox-1": peer });
    expect(JSON.parse((await cost(home, ["prs", "--json"], 0)).out).lostParents).toBe(1);
    expect((await cost(home, ["prs"], 0)).out).toContain("Threads whose parent no report holds, so they may lack their pull request: 1.\n");
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs names a daily report it cannot read and sums the rest", async () => {
  const { home, stub, spendOf } = await twoDays();
  try {
    const sound = JSON.parse(readFileSync(dailyPath(home, "2026-12-05"), "utf8"));
    writeFileSync(dailyPath(home, "2026-12-01"), JSON.stringify({ ...sound, day: "2026-12-01", lineage: { child: {} } }));
    writeFileSync(dailyPath(home, "2026-12-02"), JSON.stringify({ ...sound, day: "2026-12-02", threads: [{ thread: loner, pp: 1 }] }));
    writeFileSync(dailyPath(home, "2026-12-03"), '{"day": "2026-12-03", "thre');
    const answer = JSON.parse((await cost(home, ["prs", "--since", "2026-12-05", "--json"], 0)).out);
    expect(answer.unreadable).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(answer.prs).toEqual([{ url: lonerPr, state: "open", ...summed(spendOf(loner, 1)) }, { url: lanePr, state: "open", ...summed(spendOf(helper, 1)) }]);
    expect((await cost(home, ["prs"], 0)).out).toContain("Daily reports it could not read, so their threads and links are left out: 2026-12-01, 2026-12-02, 2026-12-03.\n");
  } finally {
    await stub.stop();
  }
});

test("hedge cost prs refuses unknown arguments and dates that do not exist, and runs only on the hub", async () => {
  const home = hub();
  for (const args of [["--since"], ["--since", "yesterday"], ["--since", "2026-02-31"], ["--day", "2026-12-04"]]) await expect(cost(home, ["prs", ...args], 0)).rejects.toThrow("Usage: hedge cost prs");
  await expect(cost(roleHome(temp.make("hedge-cost-node-"), "node"), ["prs"], 0)).rejects.toThrow("runs only on the hub");
});

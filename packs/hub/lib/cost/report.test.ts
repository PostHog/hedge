import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { remoteLauncher } from "../../../../src/hub/ssh.ts";
import { startT3Stub } from "../../../../src/integrations/t3/testing.ts";
import { tempDirs } from "../../../../src/testing/git.ts";
import type { ShellSnapshot } from "../../../base/lib/t3/index.ts";
import { costSessionHook } from "../../hooks/cost-session.ts";
import { roleHome } from "../run-testing.ts";
import type { Result } from "../coder.ts";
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
type Usage = { time: string; session: string; parent?: string; model: string; used?: number; input?: number; cacheRead?: number; cacheWrite?: number; output?: number };

function record(usage: Usage) {
  const claude = usage.model.startsWith("claude");
  const base = structuredClone(queueFixture[claude ? 0 : 1]!) as Record<string, any>;
  base.timestamp = usage.time.includes("T") ? usage.time : `2026-12-04T${usage.time}Z`;
  base.session_id = usage.session;
  base.model = usage.model;
  base.auth_index = claude ? claudeIndex : codexIndex;
  if (usage.parent) base.parent_session_id = usage.parent; else delete base.parent_session_id;
  base.token_breakdown = { ...base.token_breakdown, unclassified_tokens: 0, input: { uncached_tokens: usage.input ?? 100, cache_read_tokens: usage.cacheRead ?? 0, cache_write_tokens: usage.cacheWrite ?? 0 }, output: { total_tokens: usage.output ?? 100 } };
  const headers = base.response_headers as Record<string, string[]>;
  if (claude) Object.assign(headers, { "Anthropic-Ratelimit-Unified-7d-Utilization": [String((usage.used ?? 0) / 100)], "Anthropic-Ratelimit-Unified-7d-Reset": [String(claudeReset)] });
  else headers["X-Codex-Secondary-Used-Percent"] = [String(usage.used ?? 0)];
  if (usage.used === undefined) for (const name of Object.keys(headers)) delete headers[name];
  return base;
}

function proxy() {
  const queue: unknown[] = [];
  let hangNext = false;
  let release = () => {};
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${managementKey}`) return new Response("no", { status: 401 });
    if (hangNext) return new Promise<Response>((resolve) => { release = () => resolve(Response.json([])); });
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

async function peerAnswer(home: string, command: string, now: number): Promise<Result> {
  const prefix = `sh ${remoteLauncher} cost sessions --since '`;
  const since = command.startsWith(prefix) && command.endsWith("'") ? command.slice(prefix.length, -1) : "";
  if (!since) return { code: 127, stdout: "", stderr: "" };
  const { code, out } = await cost(home, ["sessions", "--since", since], now);
  return { code, stdout: out, stderr: "" };
}

async function cost(home: string, args: string[], now: number, peers: Record<string, Peer> = {}) {
  const out: string[] = [];
  const log: string[] = [];
  const ask = async (peer: Peer | undefined, command: string) => (typeof peer === "function" ? peer(command) : typeof peer === "string" ? peerAnswer(peer, command, now) : { code: peer ?? 255, stdout: "", stderr: "" });
  const reach = () => ({ aliases: Object.keys(peers), ask: (alias: string, command: string) => ask(peers[alias], command) });
  const code = await costCommand(args, { home, env: { PATH: process.env.PATH }, fetch: activeProxy.fetch, now: () => now, peers: reach, print: (text) => out.push(text), warn: () => {}, log: (line) => log.push(line) });
  return { code, out: out.join(""), log };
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
  const peer = temp.make("hedge-cost-peer-");
  const product = checkout("https://github.com/example/product.git");
  const onLane = { T3CODE_THREAD_ID: lane };
  await sessionRow(home, "claude", "00:00:30", { hook_event_name: "SessionStart", session_id: "claude-a", cwd: product, source: "startup" }, onLane);
  await sessionRow(home, "claude", "00:00:40", { hook_event_name: "PostToolUse", session_id: "claude-a", cwd: product, tool_name: "Skill", tool_input: { skill: "tdd" } }, onLane);
  await sessionRow(home, "claude", "00:05:00", { hook_event_name: "UserPromptSubmit", session_id: "claude-a", cwd: product, prompt: "go on" }, onLane);
  await sessionRow(peer, "codex", "00:10:00", { hook_event_name: "SessionStart", session_id: "codex-b", source: "startup" }, { T3CODE_THREAD_ID: conductor });
  await sessionRow(peer, "claude", "00:12:00", { hook_event_name: "SessionStart", session_id: "claude-c" }, { T3CODE_THREAD_ID: loner });
  const usages = {
    lead: { time: "00:01:00", session: "claude-a", model: "claude-opus-5-5", used: 12, cacheRead: 1000, cacheWrite: 100 },
    helper: { time: "00:02:00", session: "claude-x", parent: "claude-a", model: "claude-sonnet-5-5", used: 11 },
    stray: { time: "00:06:00", session: "claude-u", model: "claude-opus-5-5", used: 13 },
    quiet: { time: "00:07:00", session: "claude-a", model: "claude-haiku-5-5" },
    codexFirst: { time: "00:11:00", session: "codex-b", model: "gpt-6.2-sol", used: 20 },
    loner: { time: "00:13:00", session: "claude-c", model: "claude-opus-5-5", used: 13 },
    codexLater: { time: "00:25:00", session: "codex-b", model: "gpt-6.2-sol", used: 25 },
    afterReset: { time: "00:38:00", session: "claude-a", model: "claude-opus-5-5" },
  } satisfies Record<string, Usage>;
  await collect(home, "00:00:00", [{ time: "2026-12-03T23:59:00Z", session: "claude-a", model: "claude-opus-5-5", used: 10 }]);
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

test("hedge cost report joins the proxy's requests with the session rows of the hub and its peers, splits each subscription's rise by weighted tokens, and saves the day", async () => {
  const { home, peer, usages, finish } = await dayOfWork();
  const shell = structuredClone(shellFixture) as unknown as ShellSnapshot;
  shell.threads[2]!.lineage = { parentThreadId: 42 as never, relationshipToParent: "subagent" };
  const stub = await withT3([home, peer], shell);
  try {
    const now = at("00:50:00");
    const { code, out } = await cost(home, ["report", "--day", "2026-12-04", "--json"], now, { "devbox-1": peer, "devbox-off": 255 });
    expect(code).toBe(0);
    const daily = JSON.parse(out);
    expect(JSON.parse(readFileSync(join(home, ".local/state/hedge/cost/daily/2026-12-04.json"), "utf8"))).toEqual(daily);
    const claudeWeights = [weight.opus(usages.lead), weight.sonnet(), weight.opus(usages.stray), weight.haiku(), weight.opus(usages.loner)];
    const share = (part: number) => round((3 * part) / claudeWeights.reduce((sum, value) => sum + value, 0));
    expect(daily.subscriptions).toEqual([
      { subscription: claudeIndex.slice(0, 8), provider: "claude", rise: 3, allocated: 3, unallocated: 0 },
      { subscription: codexIndex.slice(0, 8), provider: "codex", rise: 5, allocated: 0, unallocated: 5 },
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
    const saved = join(home, ".local/state/hedge/cost/daily/2026-12-04.json");
    const nextDay = Date.parse("2026-12-05T01:00:00Z");
    expect((await cost(home, ["report", "--day", "2026-12-04"], at("00:55:00"), { "devbox-1": 255 })).out).toContain("Not reached: devbox-1 (exit 255).");
    expect((await cost(home, ["report", "--last", "1"], nextDay, { "devbox-1": peer })).out).toBe("2026-12-04: 3 threads, join coverage 88%.\n");
    const complete = readFileSync(saved, "utf8");
    expect((await cost(home, ["report", "--last", "1"], nextDay + 60_000, { "devbox-1": 255 })).out).toBe("2026-12-04: Kept the saved report: this run did not reach devbox-1, and the saved one did.\n");
    expect((await cost(home, ["report", "--day", "2026-12-04"], nextDay + 60_000, { "devbox-1": 255 })).out).toStartWith("Kept the saved report: this run did not reach devbox-1, and the saved one did.\n\nCost on 2026-12-04 (UTC)");
    expect(readFileSync(saved, "utf8")).toBe(complete);
    expect(readdirSync(join(home, ".local/state/hedge/cost/daily"))).toEqual(["2026-12-04.json"]);
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost report prints the day as text, rebuilds the days before today with --last, and keeps a saved day once its request rows are gone", async () => {
  const { home, peer, finish } = await dayOfWork();
  const stub = await withT3([home], structuredClone(shellFixture) as unknown as ShellSnapshot);
  try {
    const { out } = await cost(home, ["report"], at("00:50:00"), { "devbox-1": peer });
    const saved = join(home, ".local/state/hedge/cost/daily/2026-12-04.json");
    expect(out).toContain(`Cost on 2026-12-04 (UTC), saved to ${saved}.`);
    expect(out).toContain(`example/product  ${lane}  ${lanePr}\n    skills: tdd `);
    expect(out).toContain("Join coverage: 88% of 8 requests");
    expect(out).toContain(`${codexIndex.slice(0, 8)} (codex): rose 5 pp, 0.00 pp allocated, 5.00 pp not.`);
    expect(out).toContain("Drain gaps of 10 minutes or more: 00:15 to 00:30.\nDrains that started and never ended: 00:47.");
    expect(out).toContain("Not reached: devbox-1 (T3 did not answer, so its threads have no parent or pull requests).");
    expect(out).toContain("A heuristic");
    const nextDay = Date.parse("2026-12-06T00:30:00Z");
    expect((await cost(home, ["report", "--last", "2"], nextDay, { "devbox-1": peer })).out).toBe("2026-12-04: 3 threads, join coverage 88%.\n2026-12-05: no request rows, so its report stays as it was.\n");
    const rebuilt = readFileSync(saved, "utf8");
    const pruneWhileAsking = async (command: string) => {
      rmSync(join(home, ".local/state/hedge/cost/requests/2026-12-04.jsonl"));
      return peerAnswer(peer, command, nextDay);
    };
    expect((await cost(home, ["report", "--day", "2026-12-04", "--json"], nextDay, { "devbox-1": pruneWhileAsking })).out).toBe(`${JSON.stringify(JSON.parse(rebuilt))}\n`);
    expect((await cost(home, ["report", "--day", "2026-12-04", "--json"], nextDay, { "devbox-1": 255 })).out).toBe(`${JSON.stringify(JSON.parse(rebuilt))}\n`);
    expect(readFileSync(saved, "utf8")).toBe(rebuilt);
    await expect(cost(home, ["report", "--day", "2026-12-01"], nextDay)).rejects.toThrow("No request rows for 2026-12-01.");
    for (const args of [["--day", "2026-13-01"], ["--day"], ["--last", "0"], ["--last", "2", "--json"], ["--day", "2026-12-04", "--last", "1"], ["--since", "2026-12-04"]]) {
      await expect(cost(home, ["report", ...args], nextDay)).rejects.toThrow("Usage: hedge cost report");
    }
    await expect(cost(roleHome(temp.make("hedge-cost-node-"), "node"), ["report"], nextDay)).rejects.toThrow("runs only on the hub");
  } finally {
    await finish();
    await stub.stop();
  }
});

test("hedge cost prs sums the daily thread rows per pull request with the newest thread to pull request map", async () => {
  const { home, peer, usages, finish } = await dayOfWork();
  const shell = structuredClone(shellFixture) as unknown as ShellSnapshot;
  const stub = await withT3([home, peer], shell);
  try {
    await cost(home, ["report", "--day", "2026-12-04"], at("00:50:00"), { "devbox-1": peer });
    await finish();
    const lonerPr = "https://github.com/example/product/pull/120";
    shell.threads[2]!.pullRequests = [{ ...structuredClone(shell.threads[1]!.pullRequests![0]!), url: lonerPr, number: 120 }];
    const helper = "mcp:00000000-0000-4000-8000-000000000009";
    shell.threads.push({ ...structuredClone(shell.threads[1]!), id: helper, pullRequests: [], lineage: { parentThreadId: lane, rootThreadId: conductor, relationshipToParent: "subagent" } });
    await sessionRow(home, "claude", "00:00:00", { hook_event_name: "SessionStart", session_id: "claude-z" }, { T3CODE_THREAD_ID: "thread-t3-does-not-know" });
    await sessionRow(home, "claude", "00:00:00", { hook_event_name: "SessionStart", session_id: "claude-h" }, { T3CODE_THREAD_ID: helper });
    activeProxy = proxy();
    activeProxy.queue.push(...[{ ...usages.loner, time: "2026-12-05T00:01:00Z", used: 15 }, { ...usages.loner, session: "claude-z", time: "2026-12-05T00:02:00Z", used: 16 }, { ...usages.loner, session: "claude-h", time: "2026-12-05T00:03:00Z", used: 17 }].map(record));
    await cost(home, ["collect"], Date.parse("2026-12-05T00:05:00Z"));
    await cost(home, ["report", "--day", "2026-12-05"], Date.parse("2026-12-05T00:10:00Z"), { "devbox-1": peer });
    const days = ["2026-12-04", "2026-12-05"].map((day) => JSON.parse(readFileSync(join(home, `.local/state/hedge/cost/daily/${day}.json`), "utf8")));
    const spendOf = (thread: string) => days.flatMap((daily) => daily.threads.filter((row: { thread: string }) => row.thread === thread));
    const sum = (rows: Array<{ pp: number; tokens: Record<string, number> }>) => ({
      pp: round(rows.reduce((total, row) => total + row.pp, 0)),
      tokens: Object.fromEntries(Object.keys(rows[0]!.tokens).map((name) => [name, rows.reduce((total, row) => total + row.tokens[name]!, 0)])),
      threads: 1,
    });
    const { code, out } = await cost(home, ["prs", "--json"], 0);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      since: "2026-12-04",
      prs: [{ url: lonerPr, state: "open", ...sum(spendOf(loner)) }, { url: lanePr, state: "open", ...sum([...spendOf(lane), ...spendOf(helper)]), threads: 2 }].sort((a, b) => b.pp - a.pp),
      several: sum(spendOf(conductor)),
      none: sum(spendOf("thread-t3-does-not-know")),
    });
    expect(JSON.parse((await cost(home, ["prs", "--since", "2026-12-05", "--json"], 0)).out).prs).toEqual([{ url: lonerPr, state: "open", ...sum(spendOf(loner).slice(1)) }, { url: lanePr, state: "open", ...sum(spendOf(helper)) }]);
    expect((await cost(home, ["prs"], 0)).out).toContain(`threads  ${lanePr} (open)\n`);
    shell.threads[2]!.pullRequests = [];
    await cost(home, ["report", "--day", "2026-12-04"], Date.parse("2026-12-05T00:20:00Z"), { "devbox-1": peer });
    expect(JSON.parse((await cost(home, ["prs", "--json"], 0)).out).prs.map((row: { url: string }) => row.url)).toEqual([lanePr]);
    for (const args of [["--since"], ["--since", "yesterday"], ["--since", "2026-02-31"], ["--day", "2026-12-04"]]) await expect(cost(home, ["prs", ...args], 0)).rejects.toThrow("Usage: hedge cost prs");
  } finally {
    await stub.stop();
  }
});

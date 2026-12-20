import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { balance, balanceCommand, priorities, quotaStatus, type Credential } from "./cli-proxy-balance.ts";
import { cliProxy } from "./cli-proxy.ts";
import { proxyMachine } from "./cli-proxy-testing.ts";
import { roleHome } from "./run-testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const now = Date.parse("2026-11-05T12:00:00Z");
const day = 86_400_000;
const managementKey = "e3".repeat(32);
const credential = (name: string, fields: Partial<Credential> = {}): Credential => ({ name, authIndex: name, provider: "claude", priority: 0, quotaCooldown: false, blocked: false, ...fields });
const weekly = (utilization: number, resetsInDays: number) => ({ sevenDay: { utilization, resetsAt: now + resetsInDays * day }, scoped: [] });

test("the subscription whose weekly quota resets first gets the highest priority; a full or unreadable one gets 0", () => {
  const ranked = priorities([
    credential("late.json", { usage: weekly(10, 6) }),
    credential("soon.json", { usage: weekly(90, 1) }),
    credential("full.json", { usage: weekly(100, 2) }),
    credential("unread.json"),
    credential("mid.json", { usage: weekly(40, 3) }),
  ]);
  expect(Object.fromEntries(ranked)).toEqual({ "soon.json": 3, "mid.json": 2, "late.json": 1, "full.json": 0, "unread.json": 0 });
});

test("a full five-hour or model window makes a subscription exhausted, and a missing weekly window makes it unknown", () => {
  expect(quotaStatus(credential("a", { usage: { ...weekly(10, 1), fiveHour: { utilization: 100 } } }))).toBe("exhausted");
  expect(quotaStatus(credential("a", { usage: { ...weekly(10, 1), scoped: [{ utilization: 100 }] } }))).toBe("exhausted");
  expect(quotaStatus(credential("a", { usage: { scoped: [] } }))).toBe("unknown");
  expect(quotaStatus(credential("a", { usage: weekly(-1, 1) }))).toBe("unknown");
  expect(quotaStatus(credential("a", { usage: weekly(99, 1) }))).toBe("available");
});


type Call = { method: string; path: string; body?: unknown; auth: string };

const codexUsageUrl = "https://chatgpt.com/backend-api/wham/usage";
const seconds = (days: number) => Math.round((now + days * day) / 1000);
const codexLimit = (fiveHour: number, weeklyUsed: number, fields: Record<string, unknown> = {}) => ({
  allowed: true, limit_reached: false,
  primary_window: { used_percent: fiveHour, limit_window_seconds: 18_000, reset_at: seconds(0.1) },
  secondary_window: { used_percent: weeklyUsed, limit_window_seconds: 604_800, reset_at: seconds(3) },
  ...fields,
});

function managementApi(state: { strategy?: string; forcePrefix?: boolean; usage?: Record<string, unknown>; codexUsage?: Record<string, unknown>; profiles?: Record<string, unknown>; files?: Record<string, unknown>[] } = {}) {
  const calls: Call[] = [];
  const iso = (days: number) => new Date(now + days * day).toISOString();
  const usage: Record<string, unknown> = state.usage ?? {
    "1": { seven_day: { utilization: 20, resets_at: iso(5) }, five_hour: { utilization: 5, resets_at: iso(0.1) } },
    "2": { seven_day: { utilization: 70, resets_at: iso(1) }, seven_day_opus: { utilization: 30, resets_at: iso(1) } },
    "3": { seven_day: { utilization: 100, resets_at: iso(2) } },
  };
  const codexUsage: Record<string, unknown> = state.codexUsage ?? { "5": { rate_limit: codexLimit(30, 10) } };
  let strategy = state.strategy ?? "round-robin";
  let forcePrefix = state.forcePrefix ?? true;
  const profiles: Record<string, unknown> = state.profiles ?? {};
  const resumedAtPriority = new Map<string, number>();
  const files: Record<string, unknown>[] = structuredClone(state.files ?? [
    { name: "a.json", provider: "claude", auth_index: "1", priority: 2 },
    { name: "b.json", provider: "claude", auth_index: "2", priority: 1, unavailable: true, cooldowns: [{ reason: "quota" }] },
    { name: "c.json", provider: "claude", auth_index: "3", priority: 0 },
    { name: "off.json", provider: "claude", auth_index: "4", disabled: true },
    { name: "codex.json", provider: "codex", auth_index: "5", priority: 7 },
  ]);
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v0/management/", "");
    calls.push({ method, path, ...(body === undefined ? {} : { body }), auth: new Headers(init?.headers).get("authorization") ?? "" });
    if (url.origin !== "http://127.0.0.1:8317") throw new TypeError("refused");
    if (method === "GET" && path === "routing/strategy") return Response.json({ strategy });
    if (method === "PUT" && path === "routing/strategy" && body?.value === "fill-first") {
      strategy = body.value;
      return Response.json({ status: "ok" });
    }
    if (method === "GET" && path === "auth-files") return Response.json({ files });
    if (method === "GET" && path === "force-model-prefix") return Response.json({ "force-model-prefix": forcePrefix });
    if (method === "PUT" && path === "force-model-prefix" && typeof body?.value === "boolean") {
      forcePrefix = body.value;
      return Response.json({ status: "ok" });
    }
    if (method === "GET" && path === "auth-files/models") {
      const listed = files.find((file) => file.name === url.searchParams.get("name"));
      const base = listed?.provider === "codex" ? ["gpt-6.2-sol"] : ["claude-opus-5-5"];
      const prefix = typeof listed?.prefix === "string" && listed.prefix ? `${listed.prefix}/` : "";
      return Response.json({ models: listed && !listed.disabled ? base.map((id) => ({ id: `${prefix}${id}` })) : [] });
    }
    if (method === "POST" && path === "api-call") {
      expect(body.header.Authorization).toBe("Bearer $TOKEN$");
      const account = body.header["Chatgpt-Account-Id"];
      const answers: Record<string, Record<string, unknown>> = { [codexUsageUrl]: codexUsage, "https://api.anthropic.com/api/oauth/usage": usage, "https://api.anthropic.com/api/oauth/profile": profiles };
      const found = answers[body.url]?.[body.url === codexUsageUrl && account ? `${body.auth_index}@${account}` : body.auth_index];
      return Response.json(found ? { status_code: 200, body: JSON.stringify(found) } : { status_code: 401, body: "" });
    }
    const file = files.find((file) => file.name === body?.name && !file.vanished);
    if (method === "PATCH" && path.startsWith("auth-files/") && !file) return Response.json({ error: "auth file not found" }, { status: 404 });
    if (method === "PATCH" && path === "auth-files/status" && file && typeof body.disabled === "boolean") {
      file.disabled = body.disabled;
      if (!body.disabled) resumedAtPriority.set(body.name, Number(file.priority ?? 0));
      return Response.json({ status: "ok", disabled: file.disabled });
    }
    if (method === "PATCH" && path === "auth-files/fields" && file && Number.isInteger(body.priority)) {
      file.priority = body.priority;
      return Response.json({ status: "ok" });
    }
    if (method === "PATCH" && path === "auth-files/fields" && file && typeof body.prefix === "string") {
      file.prefix = body.prefix;
      return Response.json({ status: "ok" });
    }
    if (method === "POST" && path === "reset-quota" && files.some((file) => file.auth_index === body?.auth_index)) {
      return Response.json({ status: "ok" });
    }
    if (method === "POST" && path === "quota-ledger/samples" && Array.isArray(body?.samples)) {
      return Response.json({ status: "ok" });
    }
    return new Response("Unsupported management request", { status: 400 });
  };
  const subscriptions = () => fetch("http://127.0.0.1:8317/v0/management/auth-files").then((response) => response.json()) as Promise<{ files: Record<string, unknown>[] }>;
  const storedPrefixes = () => subscriptions().then(({ files: rows }) => Object.fromEntries(rows.map((row) => [row.name, row.prefix ?? ""])));
  const storedPriorities = () => subscriptions().then(({ files: rows }) => Object.fromEntries(rows.map((row) => [row.name, row.priority])));
  return { fetch, calls, subscriptions, storedPriorities, storedPrefixes, resumedAtPriority, forcePrefix: () => forcePrefix };
}

test("balance sets fill-first routing, ranks Claude and Codex subscriptions by reset, and clears a cooldown that live usage disproves", async () => {
  const { fetch, calls } = managementApi();
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  const writes = calls.filter((call) => call.method !== "GET" && call.path !== "api-call");
  expect(writes).toEqual([
    { method: "PUT", path: "routing/strategy", body: { value: "fill-first" }, auth: `Bearer ${managementKey}` },
    { method: "PATCH", path: "auth-files/fields", body: { name: "a.json", priority: 1 }, auth: `Bearer ${managementKey}` },
    { method: "PATCH", path: "auth-files/fields", body: { name: "b.json", priority: 2 }, auth: `Bearer ${managementKey}` },
    { method: "PATCH", path: "auth-files/fields", body: { name: "codex.json", priority: 1 }, auth: `Bearer ${managementKey}` },
    { method: "POST", path: "reset-quota", body: { auth_index: "2" }, auth: `Bearer ${managementKey}` },
  ]);
  expect(calls.some((call) => (call.body as { auth_index?: string } | undefined)?.auth_index === "4")).toBe(false);
  expect(lines).toContain("routing strategy round-robin -> fill-first");
  expect(lines).toContain("Claude subscription 2: priority 1 -> 2, 7d 70% resets in 1d 0h, 5h unknown");
  expect(lines).toContain("Claude subscription 1: priority 2 -> 1, 7d 20% resets in 5d 0h, 5h 5% resets in 2h");
  expect(lines).toContain("Codex subscription 5: priority 7 -> 1, 7d 10% resets in 3d 0h, 5h 30% resets in 2h");
  expect(lines).toContain("Claude subscription 2: cleared quota cooldown after live usage confirmed capacity");
});

test("balance reserves team-plan Claude and Codex subscriptions for security/ models and returns one that left its team plan", async () => {
  const files = [
    { name: "max.json", provider: "claude", auth_index: "1", priority: 2 },
    { name: "claude-team.json", provider: "claude", auth_index: "2", priority: 1 },
    { name: "left-team.json", provider: "claude", auth_index: "3", priority: 0, prefix: "security" },
    { name: "unread.json", provider: "claude", auth_index: "4", priority: 0, prefix: "security" },
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 1 },
    { name: "codex-pro.json", provider: "codex", auth_index: "6", priority: 2 },
    { name: "codex-business.json", provider: "codex", auth_index: "7", priority: 0 },
    { name: "codex-new-team.json", provider: "codex", auth_index: "8", priority: 0 },
  ];
  const profiles = { "1": { organization: { organization_type: "claude_max" } }, "2": { organization: { organization_type: "claude_team" } }, "3": { organization: { organization_type: "claude_max" } } };
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { plan_type: "pro", rate_limit: codexLimit(10, 10) }, "7": { plan_type: "self_serve_business_usage_based", rate_limit: codexLimit(10, 10) }, "8": { plan_type: "team", rate_limit: null } };
  const api = managementApi({ strategy: "fill-first", forcePrefix: false, files, profiles, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({
    "max.json": "", "claude-team.json": "security", "left-team.json": "", "unread.json": "security",
    "codex-team.json": "security", "codex-pro.json": "", "codex-business.json": "security", "codex-new-team.json": "security",
  });
  expect(api.forcePrefix()).toBe(true);
  expect(lines).toContain("Claude subscription 2: reserved for security/ models, since it is on a team plan");
  expect(lines).toContain("Claude subscription 3: back in the shared pool, since it left its team plan");
  expect(lines).toContain("force-model-prefix -> true, so only security/ models reach the security pool");

  const again = managementApi({ strategy: "fill-first", files: (await api.subscriptions()).files, profiles, codexUsage });
  const quiet: string[] = [];
  await balance({ fetch: again.fetch, managementKey, now, dryRun: false, log: (line) => quiet.push(line) });
  expect(again.calls.filter((call) => (call.body as { prefix?: string } | undefined)?.prefix !== undefined || (call.path === "force-model-prefix" && call.method === "PUT"))).toEqual([]);
  expect(quiet).toContain("Codex subscription 5 (security pool): priority 1, 7d 10% resets in 3d 0h, 5h 10% resets in 2h");
});

test("a team plan stays in the shared pool while its provider has no personal subscription that works, so plain models keep a subscription", async () => {
  const files = [
    { name: "claude-team.json", provider: "claude", auth_index: "1", priority: 0, prefix: "security" },
    { name: "claude-max.json", provider: "claude", auth_index: "2", priority: 0, status: "error", unavailable: true, status_message: "invalid_grant: refresh token revoked" },
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0, prefix: "security" },
    { name: "codex-team-2.json", provider: "codex", auth_index: "6", priority: 0 },
  ];
  const profiles = { "1": { organization: { organization_type: "claude_team" } }, "2": { organization: { organization_type: "claude_max" } } };
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { plan_type: "team", rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, profiles, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "claude-team.json": "", "claude-max.json": "", "codex-team.json": "", "codex-team-2.json": "" });
  expect(lines).toContain("Claude subscription 1: back in the shared pool, since no personal Claude subscription works to serve the other models");
  expect(lines).toContain("Codex subscription 5: back in the shared pool, since no personal Codex subscription works to serve the other models");
});

test("a team plan keeps its pool while the plan of a signed-in subscription of its provider is unknown", async () => {
  const files = [
    { name: "claude-team.json", provider: "claude", auth_index: "1", priority: 0, prefix: "security" },
    { name: "claude-max.json", provider: "claude", auth_index: "2", priority: 0 },
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0, prefix: "security" },
    { name: "codex-plus.json", provider: "codex", auth_index: "6", priority: 0 },
  ];
  const profiles = { "1": { organization: { organization_type: "claude_team" } } };
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, profiles, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "claude-team.json": "security", "claude-max.json": "", "codex-team.json": "security", "codex-plus.json": "" });
  expect(lines.filter((line) => line.includes("shared pool"))).toEqual([]);
});

test("a team plan in the shared pool stays there while the plan of a signed-in subscription of its provider is unknown", async () => {
  const files = [
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0 },
    { name: "codex-plus.json", provider: "codex", auth_index: "6", priority: 0 },
  ];
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "codex-team.json": "", "codex-plus.json": "" });
  expect(lines.filter((line) => line.includes("reserved for security/"))).toEqual([]);
});

test("a personal subscription that the proxy skips until its billing is fixed does not keep a team plan reserved", async () => {
  const unpaid = { status: "error", unavailable: true, status_message: JSON.stringify({ error: { type: "payment_required", message: "plan lapsed" } }) };
  const files = [
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0, prefix: "security" },
    { name: "codex-plus.json", provider: "codex", auth_index: "6", priority: 0, ...unpaid },
  ];
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { plan_type: "plus", rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "codex-team.json": "", "codex-plus.json": "" });
  expect(lines).toContain("Codex subscription 5: back in the shared pool, since no personal Codex subscription works to serve the other models");
});

test("a subscription that only waits out a transient error keeps holding a team plan's pool while its plan is unknown", async () => {
  const waiting = { status: "error", unavailable: true, status_message: JSON.stringify({ error: { type: "transient_error", message: "upstream 503" } }) };
  const files = [
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0, prefix: "security" },
    { name: "codex-plus.json", provider: "codex", auth_index: "6", priority: 0, ...waiting },
  ];
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "codex-team.json": "security", "codex-plus.json": "" });
  expect(lines.filter((line) => line.includes("shared pool"))).toEqual([]);
});

test("a revoked subscription with an unknown plan does not hold a team plan in the security pool", async () => {
  const revoked = { status: "error", unavailable: true, status_message: JSON.stringify({ error: { type: "authentication_error", message: "unauthorized" } }) };
  const files = [
    { name: "codex-team.json", provider: "codex", auth_index: "5", priority: 0, prefix: "security" },
    { name: "codex-revoked.json", provider: "codex", auth_index: "6", priority: 0, ...revoked },
  ];
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) } };
  const api = managementApi({ strategy: "fill-first", files, codexUsage });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(await api.storedPrefixes()).toEqual({ "codex-team.json": "", "codex-revoked.json": "" });
  expect(lines).toContain("Codex subscription 5: back in the shared pool, since no personal Codex subscription works to serve the other models");
});

test("a paused subscription keeps its pool, because the proxy lists no models for it, and one failed pool change does not stop the run", async () => {
  const files = [
    { name: "paused-team.json", provider: "claude", auth_index: "1", priority: 0, disabled: true },
    { name: "paused-left.json", provider: "claude", auth_index: "2", priority: 0, disabled: true, prefix: "security" },
    { name: "gone.json", provider: "codex", auth_index: "5", priority: 1, vanished: true },
    { name: "codex-team.json", provider: "codex", auth_index: "6", priority: 2 },
    { name: "codex-plus.json", provider: "codex", auth_index: "7", priority: 1 },
  ];
  const profiles = { "1": { organization: { organization_type: "claude_team" } }, "2": { organization: { organization_type: "claude_max" } } };
  const codexUsage = { "5": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "6": { plan_type: "team", rate_limit: codexLimit(10, 10) }, "7": { plan_type: "plus", rate_limit: codexLimit(10, 10) } };
  const full = { seven_day: { utilization: 100, resets_at: new Date(now + day).toISOString() } };
  const pausedPath = join(temp.make("hedge-paused-"), "cli-proxy-paused.json");
  writeFileSync(pausedPath, JSON.stringify(["paused-left.json", "paused-team.json"]));
  const api = managementApi({ strategy: "fill-first", files, profiles, codexUsage, usage: { "1": full, "2": full } });
  const lines: string[] = [];
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, pausedPath, log: (line) => lines.push(line) });
  expect((await api.subscriptions()).files.filter((file) => file.disabled).map((file) => file.name)).toEqual(["paused-team.json", "paused-left.json"]);
  expect(await api.storedPrefixes()).toEqual({ "paused-team.json": "", "paused-left.json": "security", "gone.json": "", "codex-team.json": "security", "codex-plus.json": "" });
  expect(lines).toContain("Codex subscription 5: could not change its pool: The CLI proxy management API auth-files/fields returned 404.");
});

test("a dry run reads usage and logs the ranking, but writes nothing", async () => {
  const { fetch, calls } = managementApi();
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: true, log: (line) => lines.push(line) });
  expect(calls.filter((call) => call.method !== "GET" && call.path !== "api-call")).toEqual([]);
  expect(lines).toContain("Claude subscription 3: priority 0, 7d 100% resets in 2d 0h, 5h unknown");
});

test("a balanced pool with fill-first routing changes nothing and logs nothing", async () => {
  const files = [{ name: "a.json", provider: "claude", auth_index: "1", priority: 1 }, { name: "b.json", provider: "claude", auth_index: "2", priority: 2 }];
  const { fetch, calls } = managementApi({ strategy: "fill-first", files });
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(calls.filter((call) => call.method !== "GET" && call.path !== "api-call")).toEqual([]);
  expect(lines).toEqual([]);
});

test("hedge cli-proxy-balance runs only on the hub, reads the management key from its private file, and refuses unknown options", async () => {
  const { fetch, calls } = managementApi({ strategy: "fill-first" });
  const lines: string[] = [];
  const deps = (home: string) => ({ home, fetch, now: () => now, ledger: false, log: (line: string) => lines.push(line) });
  await expect(balanceCommand([], deps(roleHome(temp.make("hedge-balance-"), "devbox")))).rejects.toThrow("hedge cli-proxy-balance runs only on the hub");
  const home = roleHome(temp.make("hedge-balance-"), "hub");
  await expect(balanceCommand([], deps(home))).rejects.toThrow("Run hedge cli-proxy install");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  await expect(balanceCommand(["--fast"], deps(home))).rejects.toThrow("Usage: hedge cli-proxy-balance [--dry-run]");
  expect(await balanceCommand(["--dry-run"], deps(home))).toBe(0);
  expect(calls.every((call) => call.auth === `Bearer ${managementKey}`)).toBe(true);
  expect(lines.join("\n")).not.toContain(managementKey);
});

test("balance ranks Codex subscriptions separately from Claude with paid plans above free, and logs monthly windows", async () => {
  const files = [
    { name: "free.json", provider: "codex", auth_index: "5", priority: 0 },
    { name: "team.json", provider: "codex", auth_index: "6", priority: 0 },
    { name: "promax.json", provider: "codex", auth_index: "7", priority: 0 },
    { name: "paid-monthly.json", provider: "codex", auth_index: "8", priority: 0 },
    { name: "spent.json", provider: "codex", auth_index: "9", priority: 2 },
  ];
  const codexUsage = {
    "5": { plan_type: "free", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 25, limit_window_seconds: 2_592_000, reset_at: seconds(1) }, secondary_window: null } },
    "6": { plan_type: "team", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: seconds(0.2) }, secondary_window: { used_percent: 0, limit_window_seconds: 604_800, reset_at: seconds(7) } } },
    "7": { plan_type: "promax", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 2, limit_window_seconds: 604_800, reset_at: seconds(6) }, secondary_window: null } },
    "8": { plan_type: "team", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 30, limit_window_seconds: 2_592_000, reset_at: seconds(3) }, secondary_window: null } },
    "9": { plan_type: "pro", rate_limit: codexLimit(100, 100, { allowed: false, limit_reached: true }) },
  };
  const dry = managementApi({ strategy: "fill-first", files, codexUsage });
  const dryLines: string[] = [];
  await balance({ fetch: dry.fetch, managementKey, now, dryRun: true, log: (line) => dryLines.push(line) });
  expect(dryLines).toEqual([
    "Codex subscription 6: reserved for security/ models, since it is on a team plan",
    "Codex subscription 8: reserved for security/ models, since it is on a team plan",
    "Codex subscription 5: priority 0 -> 1, 30d 25% resets in 1d 0h, 5h unknown",
    "Codex subscription 6 (security pool): priority 0 -> 2, 7d 0% resets in 7d 0h, 5h 10% resets in 5h",
    "Codex subscription 7: priority 0 -> 3, 7d 2% resets in 6d 0h, 5h unknown",
    "Codex subscription 8 (security pool): priority 0 -> 4, 30d 30% resets in 3d 0h, 5h unknown",
    "Codex subscription 9: priority 2 -> 0, 7d 100% resets in 3d 0h, 5h 100% resets in 2h",
  ]);
  expect(dry.calls.filter((call) => call.path === "auth-files/fields")).toEqual([]);

  const live = managementApi({ strategy: "fill-first", files, codexUsage });
  await balance({ fetch: live.fetch, managementKey, now, dryRun: false, log: () => {} });
  expect(await live.storedPriorities()).toEqual({
    "free.json": 1,
    "team.json": 2,
    "promax.json": 3,
    "paid-monthly.json": 4,
    "spent.json": 0,
  });
});

test("Claude subscriptions keep weekly-only reset ordering even when a five-hour reset is known without a weekly reset", async () => {
  const iso = (days: number) => new Date(now + days * day).toISOString();
  const files = [
    { name: "no-weekly-reset.json", provider: "claude", auth_index: "1", priority: 0 },
    { name: "known-weekly-reset.json", provider: "claude", auth_index: "2", priority: 0 },
  ];
  const usage = {
    "1": { seven_day: { utilization: 10, resets_at: null }, five_hour: { utilization: 5, resets_at: iso(0.1) } },
    "2": { seven_day: { utilization: 20, resets_at: iso(5) } },
  };
  const { fetch, storedPriorities } = managementApi({ strategy: "fill-first", files, usage });
  await balance({ fetch, managementKey, now, dryRun: false, log: () => {} });
  expect(await storedPriorities()).toEqual({
    "no-weekly-reset.json": 1,
    "known-weekly-reset.json": 2,
  });
});

test("Codex subscriptions with only five-hour windows rank by earliest five-hour reset", async () => {
  const files = [
    { name: "a-late.json", provider: "codex", auth_index: "5", priority: 0 },
    { name: "b-soon.json", provider: "codex", auth_index: "6", priority: 0 },
  ];
  const codexUsage = {
    "5": { plan_type: "team", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: seconds(0.2) }, secondary_window: null } },
    "6": { plan_type: "team", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: seconds(0.05) }, secondary_window: null } },
  };
  const { fetch, storedPriorities } = managementApi({ strategy: "fill-first", files, codexUsage });
  await balance({ fetch, managementKey, now, dryRun: false, log: () => {} });
  expect(await storedPriorities()).toEqual({
    "a-late.json": 1,
    "b-soon.json": 2,
  });
});

test("a Codex subscription that hit its limit stays in its cooldown, and one whose live usage shows capacity has its cooldown cleared", async () => {
  const files = [
    { name: "spent.json", provider: "codex", auth_index: "5", priority: 0, unavailable: true, cooldowns: [{ reason: "quota" }] },
    { name: "free.json", provider: "codex", auth_index: "6", priority: 0, unavailable: true, cooldowns: [{ reason: "quota" }] },
  ];
  const codexUsage = { "5": { rate_limit: codexLimit(100, 40, { allowed: false, limit_reached: true }) }, "6": { rate_limit: codexLimit(20, 40) } };
  const { fetch, calls } = managementApi({ strategy: "fill-first", files, codexUsage });
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(calls.filter((call) => call.path === "reset-quota").map((call) => call.body)).toEqual([{ auth_index: "6" }]);
  expect(lines).toContain("Codex subscription 6: cleared quota cooldown after live usage confirmed capacity");
});

test("from the raw usage answer, a Codex cooldown clears only while every limit has room and every window reads", async () => {
  const weeklyOnly = { allowed: true, limit_reached: false, primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: seconds(3) }, secondary_window: null };
  const cases: Array<[string, unknown, boolean]> = [
    ["weekly only", { rate_limit: weeklyOnly }, true],
    ["main limit reached below 100%", { rate_limit: codexLimit(40, 40, { limit_reached: true }) }, false],
    ["main limit not allowed", { rate_limit: codexLimit(40, 40, { allowed: false }) }, false],
    ["extra limit full", { rate_limit: codexLimit(10, 10), additional_rate_limits: [{ rate_limit: codexLimit(100, 10) }] }, false],
    ["extra limit reached", { rate_limit: codexLimit(10, 10), additional_rate_limits: [{ rate_limit: codexLimit(10, 10, { limit_reached: true }) }] }, false],
    ["extra window malformed", { rate_limit: codexLimit(10, 10), additional_rate_limits: [{ rate_limit: codexLimit(10, 10, { secondary_window: { used_percent: "ten" } }) }] }, false],
    ["no windows", { rate_limit: { allowed: true, limit_reached: false } }, false],
  ];
  for (const [label, answer, clears] of cases) {
    const files = [{ name: "c.json", provider: "codex", auth_index: "5", priority: 0, unavailable: true, cooldowns: [{ reason: "quota" }] }];
    const { fetch, calls } = managementApi({ strategy: "fill-first", files, codexUsage: { "5": answer } });
    await balance({ fetch, managementKey, now, dryRun: false, log: () => {} });
    expect([label, calls.some((call) => call.path === "reset-quota")]).toEqual([label, clears]);
  }
});

test("the Codex usage call names the subscription's ChatGPT account, so a login with several accounts reads its own", async () => {
  const files = [
    { name: "work.json", provider: "codex", auth_index: "5", priority: 0, unavailable: true, cooldowns: [{ reason: "quota" }], id_token: { chatgpt_account_id: "acct-work" } },
    { name: "odd.json", provider: "codex", auth_index: "6", priority: 0, id_token: { chatgpt_account_id: "bad\r\nX-Injected: 1" } },
  ];
  const codexUsage = { "5": { rate_limit: codexLimit(100, 100, { limit_reached: true }) }, "5@acct-work": { rate_limit: codexLimit(10, 10) }, "6": { rate_limit: codexLimit(10, 10) } };
  const { fetch, calls } = managementApi({ strategy: "fill-first", files, codexUsage });
  await balance({ fetch, managementKey, now, dryRun: false, log: () => {} });
  const headers = calls.filter((call) => call.path === "api-call").map((call) => (call.body as { header: Record<string, string> }).header);
  expect(headers).toEqual([{ Authorization: "Bearer $TOKEN$", "Chatgpt-Account-Id": "acct-work" }, { Authorization: "Bearer $TOKEN$" }]);
  expect(calls.filter((call) => call.path === "reset-quota").map((call) => call.body)).toEqual([{ auth_index: "5" }]);
});

test("unreadable Codex usage is demoted to priority 0, logged as unreadable, and clears no cooldown", async () => {
  const files = [{ name: "odd.json", provider: "codex", auth_index: "5", priority: 3, unavailable: true, cooldowns: [{ reason: "quota" }] }];
  const { fetch, calls, storedPriorities } = managementApi({ strategy: "fill-first", files, codexUsage: { "5": { rate_limit: { allowed: true } } } });
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  expect(lines).toEqual(["Codex subscription 5: priority 3 -> 0, usage unreadable"]);
  expect(await storedPriorities()).toEqual({ "odd.json": 0 });
  expect(calls.filter((call) => call.path === "reset-quota")).toEqual([]);
});

test("balance tells an expired login apart from usage it could not read, ranks the rest, and exits 0 even when the Codex catalog cannot refresh, without printing the proxy's message", async () => {
  const files = [
    { name: "a.json", provider: "claude", auth_index: "1", priority: 1 },
    { name: "expired.json", provider: "claude", auth_index: "2", priority: 0, status: "error", status_message: '{"error":"invalid_grant","error_description":"refresh token for alice expired"}' },
    { name: "odd.json", provider: "claude", auth_index: "3", priority: 0, status: "error", status_message: "upstream hiccup for alice" },
    { name: "back.json", provider: "claude", auth_index: "4", priority: 0, status: "active", status_message: '{"error":"invalid_grant"}' },
  ];
  const { fetch } = managementApi({ strategy: "fill-first", files, usage: { "1": { seven_day: { utilization: 20, resets_at: new Date(now + day).toISOString() } } } });
  const lines: string[] = [];
  const home = roleHome(temp.make("hedge-balance-"), "hub");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  expect(await balanceCommand([], { home, fetch, now: () => now, ledger: false, log: (line) => lines.push(line) })).toBe(0);
  expect(lines.filter((line) => line.startsWith("Codex catalog:")).at(-1)).toBe("Codex catalog: every source failed, so the proxy serves its built-in catalog");
  expect(lines.filter((line) => !line.startsWith("Claude subscription 1:") && !line.startsWith("Codex catalog:") && !line.startsWith("Model registry:"))).toEqual([
    "Claude subscription 2: priority 0, usage unreadable: its login expired. Sign it in again on the hub; hedge cli-proxy doctor names the command",
    "Claude subscription 3: priority 0, usage unreadable",
    "Claude subscription 4: priority 0, usage unreadable",
  ]);
  expect(lines.join("\n")).not.toContain("alice");
});

test("balance reports each blocked credential of either provider on every run, and a quota cooldown is not a block", async () => {
  const files = [
    { name: "a.json", provider: "claude", auth_index: "1", priority: 1 },
    { name: "revoked.json", provider: "claude", auth_index: "2", priority: 2, unavailable: true, status_message: JSON.stringify({ error: { type: "authentication_error", message: "token revoked" } }) },
    { name: "codex.json", provider: "codex", auth_index: "5", priority: 0, unavailable: true, cooldowns: [{ reason: "unauthorized" }] },
    { name: "waiting.json", provider: "codex", auth_index: "6", priority: 0, unavailable: true, cooldowns: [{ reason: "quota" }] },
    { name: "flaky.json", provider: "codex", auth_index: "7", priority: 0, unavailable: true, cooldowns: [{ reason: "transient_error" }, { reason: "quota" }] },
    { name: "unpaid.json", provider: "claude", auth_index: "8", priority: 0, unavailable: true, cooldowns: [{ reason: "payment_required" }] },
    { name: "named.json", provider: "claude", auth_index: "9", priority: 0, unavailable: true, status_message: JSON.stringify({ error: { type: "token_for_alice_was_revoked" } }) },
  ];
  const codexUsage = { "5": { rate_limit: codexLimit(10, 10) }, "6": { rate_limit: codexLimit(100, 10, { limit_reached: true }) }, "7": { rate_limit: codexLimit(10, 10) } };
  const { fetch } = managementApi({ strategy: "fill-first", files, codexUsage });
  const runs: string[][] = [[], []];
  for (const lines of runs) await balance({ fetch, managementKey, now, dryRun: false, log: (line) => lines.push(line) });
  for (const lines of runs) {
    expect(lines.filter((line) => line.includes("blocked"))).toEqual([
      "Claude subscription 2: blocked (authentication_error). The proxy skips it until you sign it in again on the hub.",
      "Codex subscription 5: blocked (unauthorized). The proxy skips it until you sign it in again on the hub.",
      "Codex subscription 7: blocked (transient_error). The proxy skips it until the block clears.",
      "Claude subscription 8: blocked (payment_required). The proxy skips it until its plan's billing is fixed.",
      "Claude subscription 9: blocked (unavailable). The proxy skips it until the block clears.",
    ]);
  }
  expect(runs[0]!.join("\n")).not.toContain("token revoked");
  expect(runs[0]!.join("\n")).not.toContain("alice");
});

test("the balancer's journal lines name each subscription by its short id, as hedge cli-proxy doctor does, and never by its auth file, which holds the account's email", async () => {
  const files = [
    { name: "claude-user@example.com.json", provider: "claude", auth_index: "aaaabbbbcccc", priority: 2 },
    { name: "claude-other@example.com.json", provider: "claude", auth_index: "ddddeeeeffff", priority: 1, unavailable: true, cooldowns: [{ reason: "quota" }] },
    { name: "claude-third@example.com.json", provider: "claude", auth_index: "1111222233334444", priority: 0, unavailable: true, cooldowns: [{ reason: "unauthorized" }] },
    { name: "codex-user@example.com-team.json", provider: "codex", auth_index: "not an index!", priority: 0 },
  ];
  const iso = (days: number) => new Date(now + days * day).toISOString();
  const usage = { aaaabbbbcccc: { seven_day: { utilization: 20, resets_at: iso(5) } }, ddddeeeeffff: { seven_day: { utilization: 70, resets_at: iso(1) } } };
  const { fetch } = managementApi({ files, usage, codexUsage: {} });
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: false, ledger: true, log: (line) => lines.push(line) });
  const hashed = new Bun.CryptoHasher("sha256").update("codex-user@example.com-team.json").digest("hex").slice(0, 8);
  expect(lines).toEqual([
    "routing strategy round-robin -> fill-first",
    "Claude subscription aaaabbbb: priority 2 -> 1, 7d 20% resets in 5d 0h, 5h unknown",
    "Claude subscription ddddeeee: priority 1 -> 2, 7d 70% resets in 1d 0h, 5h unknown",
    "Claude subscription 11112222: priority 0, usage unreadable",
    `Codex subscription ${hashed}: priority 0, usage unreadable`,
    "Claude subscription 11112222: blocked (unauthorized). The proxy skips it until you sign it in again on the hub.",
    "Claude subscription ddddeeee: cleared quota cooldown after live usage confirmed capacity",
  ]);
  for (const leak of ["@", "example.com", "user", "other", "third", ".json"]) expect(lines.join("\n")).not.toContain(leak);
});

test("while the panel is on, each balance records every named window of each subscription in the quota ledger, and a dry run or an off panel records none", async () => {
  const on = managementApi({ strategy: "fill-first" });
  await balance({ fetch: on.fetch, managementKey, now, dryRun: false, ledger: true, log: () => {} });
  const at = (days: number) => now + days * day;
  expect(on.calls.filter((call) => call.path === "quota-ledger/samples")).toEqual([{ method: "POST", path: "quota-ledger/samples", auth: `Bearer ${managementKey}`, body: { samples: [
    { at: now, auth: "a.json", provider: "claude", window: "five-hour", remaining: 95, resets_at: at(0.1) },
    { at: now, auth: "a.json", provider: "claude", window: "seven-day", remaining: 80, resets_at: at(5) },
    { at: now, auth: "b.json", provider: "claude", window: "seven-day", remaining: 30, resets_at: at(1) },
    { at: now, auth: "b.json", provider: "claude", window: "seven-day-opus", remaining: 70, resets_at: at(1) },
    { at: now, auth: "c.json", provider: "claude", window: "seven-day", remaining: 0, resets_at: at(2) },
    { at: now, auth: "codex.json", provider: "codex", window: "five-hour", remaining: 70, resets_at: seconds(0.1) * 1000 },
    { at: now, auth: "codex.json", provider: "codex", window: "weekly", remaining: 90, resets_at: seconds(3) * 1000 },
  ] } }]);
  for (const options of [{ dryRun: true, ledger: true }, { dryRun: false, ledger: false }]) {
    const quiet = managementApi({ strategy: "fill-first" });
    await balance({ fetch: quiet.fetch, managementKey, now, log: () => {}, ...options });
    expect([options, quiet.calls.some((call) => call.path === "quota-ledger/samples")]).toEqual([options, false]);
  }
});

test("a ledger that refuses its samples is logged, and the balance still finishes", async () => {
  const { fetch, calls } = managementApi({ strategy: "fill-first" });
  const refusing = async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith("quota-ledger/samples") ? (await fetch(input, init), new Response("missing", { status: 404 })) : fetch(input, init));
  const lines: string[] = [];
  await balance({ fetch: refusing, managementKey, now, dryRun: false, ledger: true, log: (line) => lines.push(line) });
  expect(lines).toContain("quota history not recorded: The CLI proxy management API quota-ledger/samples returned 404.");
  expect(calls.filter((call) => call.path === "reset-quota").map((call) => call.body)).toEqual([{ auth_index: "2" }]);
});

test("a subscription that bills extra usage turns off while a window is full and on again only when the balancer turned it off", async () => {
  const pausedPath = join(temp.make(), "paused.json");
  const iso = (days: number) => new Date(now + days * day).toISOString();
  const seat = { name: "team.json", provider: "claude", auth_index: "1", priority: 0 };
  const handOff = { name: "off.json", provider: "claude", auth_index: "2", priority: 0, disabled: true };
  const usage = (fiveHour: number, extra = true) => ({ five_hour: { utilization: fiveHour, resets_at: iso(0.1) }, seven_day: { utilization: 60, resets_at: iso(5) }, extra_usage: { is_enabled: extra } });
  const statusWrites = (calls: Call[]) => calls.filter((call) => call.path === "auth-files/status").map((call) => call.body);

  const full = managementApi({ strategy: "fill-first", files: [seat, handOff], usage: { "1": usage(100), "2": usage(10) } });
  await balance({ fetch: full.fetch, managementKey, now, dryRun: false, pausedPath, log: () => {} });
  expect(statusWrites(full.calls)).toEqual([{ name: "team.json", disabled: true }]);
  expect(JSON.parse(readFileSync(pausedPath, "utf8"))).toEqual(["team.json"]);

  const unread = managementApi({ strategy: "fill-first", files: [{ ...seat, disabled: true }, handOff], usage: {} });
  await balance({ fetch: unread.fetch, managementKey, now, dryRun: false, pausedPath, log: () => {} });
  expect(statusWrites(unread.calls)).toEqual([]);

  const free = managementApi({ strategy: "fill-first", files: [{ ...seat, disabled: true }, handOff], usage: { "1": usage(10), "2": usage(10) } });
  await balance({ fetch: free.fetch, managementKey, now, dryRun: false, pausedPath, log: () => {} });
  expect(statusWrites(free.calls)).toEqual([{ name: "team.json", disabled: false }]);
  expect(free.calls.find((call) => call.path === "auth-files/fields")?.body).toEqual({ name: "team.json", priority: 1 });
  expect(JSON.parse(readFileSync(pausedPath, "utf8"))).toEqual([]);

  const plain = managementApi({ strategy: "fill-first", files: [seat], usage: { "1": usage(100, false) } });
  await balance({ fetch: plain.fetch, managementKey, now, dryRun: false, pausedPath, log: () => {} });
  expect(statusWrites(plain.calls)).toEqual([]);
});

test("the hub keeps its exempt Claude subscription enabled at quota and resumes it if the balancer already paused it", async () => {
  const home = roleHome(temp.make("hedge-balance-"), "hub");
  const proxy = join(home, ".local/share/hedge-cli-proxy");
  const state = join(home, ".local/state/hedge");
  mkdirSync(proxy, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(proxy, "management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  const exemptionPath = join(proxy, "allow-extra-usage.json");
  writeFileSync(exemptionPath, JSON.stringify(["exempt-auth-index", "manual-auth-index"]));
  const pausedPath = join(state, "cli-proxy-paused.json");
  writeFileSync(pausedPath, JSON.stringify(["exempt.json"]));

  const exempt = { name: "exempt.json", provider: "claude", auth_index: "exempt-auth-index", priority: 2 };
  const guarded = { name: "guarded.json", provider: "claude", auth_index: "exempt-auth-index-other", priority: 0 };
  const manual = { name: "manual.json", provider: "claude", auth_index: "manual-auth-index", priority: 0, disabled: true };
  const full = { seven_day: { utilization: 100, resets_at: new Date(now + day).toISOString() }, extra_usage: { is_enabled: true } };
  const usage = { [exempt.auth_index]: full, [guarded.auth_index]: full, [manual.auth_index]: full };
  const api = managementApi({ strategy: "fill-first", files: [{ ...exempt, disabled: true }, guarded, manual], usage });
  const run = () => balanceCommand([], { home, fetch: api.fetch, now: () => now, ledger: false, env: {}, log: () => {} });
  const expected = { files: [{ ...exempt, disabled: false, priority: 0 }, { ...guarded, disabled: true }, manual] };
  expect(await run()).toBe(0);
  expect(await api.subscriptions()).toEqual(expected);
  expect(api.resumedAtPriority.get(exempt.name)).toBe(0);
  expect(JSON.parse(readFileSync(pausedPath, "utf8"))).toEqual([guarded.name]);

  expect(await run()).toBe(0);
  expect(await api.subscriptions()).toEqual(expected);
});

test("a malformed exemption file logs why the default billing guard is used", async () => {
  const home = roleHome(temp.make("hedge-balance-"), "hub");
  const proxy = join(home, ".local/share/hedge-cli-proxy");
  mkdirSync(proxy, { recursive: true });
  writeFileSync(join(proxy, "management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  writeFileSync(join(proxy, "allow-extra-usage.json"), "invalid JSON");
  const files = [{ name: "at-quota.json", provider: "claude", auth_index: "1", priority: 0 }];
  const usage = { "1": { seven_day: { utilization: 100 }, extra_usage: { is_enabled: true } } };
  const { fetch, subscriptions } = managementApi({ strategy: "fill-first", files, usage });
  const lines: string[] = [];
  expect(await balanceCommand([], { home, fetch, now: () => now, ledger: false, env: {}, log: (line) => lines.push(line) })).toBe(0);
  expect(await subscriptions()).toEqual({ files: [{ ...files[0], disabled: true }] });
  expect(lines).toContain("Cannot read allow-extra-usage.json as a JSON array of Auth Index values. Using the default billing guard.");
});

test("a rejected pause does not give the balancer ownership of a later manual disable", async () => {
  const pausedPath = join(temp.make(), "paused.json");
  const seat = { name: "at-quota.json", provider: "claude", auth_index: "1", priority: 0 };
  const usage = { "1": { seven_day: { utilization: 100 }, extra_usage: { is_enabled: true } } };
  const api = managementApi({ strategy: "fill-first", files: [seat], usage });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("auth-files/status")) return new Response("rejected", { status: 503 });
    return api.fetch(input, init);
  };
  await expect(balance({ fetch, managementKey, now, dryRun: false, pausedPath, log: () => {} })).rejects.toThrow("auth-files/status returned 503");

  await api.fetch("http://127.0.0.1:8317/v0/management/auth-files/status", { method: "PATCH", body: JSON.stringify({ name: seat.name, disabled: true }) });
  await balance({ fetch: api.fetch, managementKey, now, dryRun: false, pausedPath, allowExtraUsage: new Set(["1"]), log: () => {} });
  expect(await api.subscriptions()).toEqual({ files: [{ ...seat, disabled: true }] });
});

test("a pause stays owned by the balancer when a later status update fails", async () => {
  const pausedPath = join(temp.make(), "paused.json");
  const files = [
    { name: "at-quota.json", provider: "claude", auth_index: "1", priority: 0 },
    { name: "previously-paused.json", provider: "claude", auth_index: "2", priority: 0, disabled: true },
  ];
  writeFileSync(pausedPath, JSON.stringify(["previously-paused.json"]));
  const usage = { "1": { seven_day: { utilization: 100 }, extra_usage: { is_enabled: true } } };
  const api = managementApi({ strategy: "fill-first", files, usage });
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("auth-files/status") && JSON.parse(String(init?.body)).disabled === false) return new Response("retry later", { status: 503 });
    return api.fetch(input, init);
  };
  await expect(balance({ fetch, managementKey, now, dryRun: false, pausedPath, allowExtraUsage: new Set(["2"]), log: () => {} })).rejects.toThrow("auth-files/status returned 503");
  expect(await api.subscriptions()).toEqual({ files: files.map((file) => ({ ...file, disabled: true })) });
  expect(JSON.parse(readFileSync(pausedPath, "utf8"))).toEqual(["at-quota.json", "previously-paused.json"]);
});

test("hedge cli-proxy usage prints each subscription's windows, resets, and priority, changes nothing on the proxy, and writes no file of its own", async () => {
  const { fetch, calls } = managementApi();
  const home = roleHome(temp.make("hedge-usage-"), "hub");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  const before = snapshot(home);
  const printed: string[] = [];
  const { machine } = proxyMachine(temp.make, { home, fetch, now: () => now, env: {}, print: (line) => printed.push(line) });
  expect(await cliProxy("usage", machine)).toBe(0);
  expect(printed).toEqual([
    "Your subscriptions on the own-account proxy. An arrow shows the change the next balance run makes; this command changes nothing on the proxy.",
    "routing strategy round-robin -> fill-first",
    "Claude subscription 1: priority 2 -> 1, 7d 20% resets in 5d 0h, 5h 5% resets in 2h",
    "Claude subscription 2: priority 1 -> 2, 7d 70% resets in 1d 0h, 5h unknown",
    "Claude subscription 3: priority 0, 7d 100% resets in 2d 0h, 5h unknown",
    "Codex subscription 5: priority 7 -> 1, 7d 10% resets in 3d 0h, 5h 30% resets in 2h",
  ]);
  expect(calls.filter((call) => call.method !== "GET" && call.path !== "api-call")).toEqual([]);
  expect(calls.filter((call) => call.path === "api-call").every((call) => (call.body as { method: string }).method === "GET")).toBe(true);
  expect(snapshot(home)).toEqual(before);
});

test("hedge cli-proxy usage shows the windows of a subscription that the next balance run pauses", async () => {
  const files = [{ name: "full.json", provider: "claude", auth_index: "1", priority: 1 }];
  const usage = { "1": { seven_day: { utilization: 100, resets_at: new Date(now + day).toISOString() }, extra_usage: { is_enabled: true } } };
  const { fetch, calls } = managementApi({ strategy: "fill-first", files, usage });
  const home = roleHome(temp.make("hedge-usage-"), "hub");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  const before = snapshot(home);
  const printed: string[] = [];
  const { machine } = proxyMachine(temp.make, { home, fetch, now: () => now, env: {}, print: (line) => printed.push(line) });
  expect(await cliProxy("usage", machine)).toBe(0);
  expect(printed).toContain("Claude subscription 1: priority 1 -> paused, 7d 100% resets in 1d 0h, 5h unknown");
  expect(printed).not.toContain("The proxy holds no enabled Claude or Codex subscription.");
  expect(calls.filter((call) => call.method !== "GET" && call.path !== "api-call")).toEqual([]);
  expect(snapshot(home)).toEqual(before);
});

test("a live run that pauses the last enabled subscription says the pool holds none, and a paused one keeps showing its priority", async () => {
  const pausedPath = join(temp.make(), "paused.json");
  const files = [{ name: "full.json", provider: "claude", auth_index: "1", priority: 1 }];
  const usage = { "1": { seven_day: { utilization: 100, resets_at: new Date(now + day).toISOString() }, extra_usage: { is_enabled: true } } };
  const live = managementApi({ strategy: "fill-first", files, usage });
  const lines: string[] = [];
  await balance({ fetch: live.fetch, managementKey, now, dryRun: false, pausedPath, log: (line) => lines.push(line) });
  expect(lines).toContain("The proxy holds no enabled Claude or Codex subscription.");
  expect(lines).toContain("Claude subscription 1: priority 1 -> paused, 7d 100% resets in 1d 0h, 5h unknown");
  const read: string[] = [];
  await balance({ fetch: live.fetch, managementKey, now, dryRun: true, pausedPath, log: (line) => read.push(line) });
  expect(read).toContain("Claude subscription 1: priority 1, paused, 7d 100% resets in 1d 0h, 5h unknown");
});

test("a dry run marks a paused subscription that the next run resumes with an arrow", async () => {
  const pausedPath = join(temp.make(), "paused.json");
  writeFileSync(pausedPath, JSON.stringify(["back.json"]));
  const files = [{ name: "back.json", provider: "claude", auth_index: "1", priority: 7, disabled: true }];
  const usage = { "1": { seven_day: { utilization: 20, resets_at: new Date(now + day).toISOString() }, extra_usage: { is_enabled: true } } };
  const { fetch } = managementApi({ strategy: "fill-first", files, usage });
  const lines: string[] = [];
  await balance({ fetch, managementKey, now, dryRun: true, pausedPath, log: (line) => lines.push(line) });
  expect(lines).toContain("Claude subscription 1: priority 7, paused -> priority 1, 7d 20% resets in 1d 0h, 5h unknown");
});

test("hedge cli-proxy usage runs only on the hub", async () => {
  const { machine } = proxyMachine(temp.make, { env: {} }, {}, { role: "devbox" });
  await expect(cliProxy("usage", machine)).rejects.toThrow("hedge cli-proxy usage runs only on the hub");
});

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, `${statSync(path).mtimeMs} ${readFileSync(path, "utf8")}`];
  }));
}

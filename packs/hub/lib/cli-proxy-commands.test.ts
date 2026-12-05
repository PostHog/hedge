import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "../../../src/lock.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import { hedgeMachine, runHedge } from "../../orchestration/lib/testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

async function balancingDevbox() {
  const home = temp.make("hedge-cli-proxy-cli-");
  const profile = await hedgeMachine(home, { "hub.alias": "my-hub" });
  const hedge = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...hedge, packs: ["hub"], workflows: { "own-account-balancing": true } }));
  return home;
}

test("through hedge, the hub-only modes and the balancer refuse on a devbox, and the checks without a key wait for the person and change nothing", async () => {
  const home = await balancingDevbox();
  const install = await runHedge(["cli-proxy", "install"], { HOME: home });
  expect([install.code, install.stderr]).toEqual([1, "hedge cli-proxy: hedge cli-proxy install runs only on the hub. This machine's role is linux. Run hedge hub here on the hub, or run this there.\n"]);
  const balance = await runHedge(["cli-proxy-balance"], { HOME: home });
  expect([balance.code, balance.stderr]).toEqual([1, "hedge cli-proxy-balance: hedge cli-proxy-balance runs only on the hub. This machine's role is linux. Run hedge hub here on the hub, or run this there.\n"]);
  const readout = await runHedge(["cli-proxy", "usage"], { HOME: home });
  expect([readout.code, readout.stderr]).toEqual([1, "hedge cli-proxy: hedge cli-proxy usage runs only on the hub. This machine's role is linux. Run hedge hub here on the hub, or run this there.\n"]);
  const usage = await runHedge(["cli-proxy", "connect", "extra"], { HOME: home });
  expect(usage.code).toBe(2);
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }, apiKeyHelper: 'cat "$HOME/.config/hedge/cli-proxy.key"' }));
  const check = await runHedge(["cli-proxy", "check"], { HOME: home });
  expect(check.code).toBe(4);
  expect(check.stdout).toContain("hedge apply keeps Claude Code on its own sign-in until the proxy serves it.");
  expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).apiKeyHelper).toBe('cat "$HOME/.config/hedge/cli-proxy.key"');
  const codex = await runHedge(["cli-proxy", "check", "codex"], { HOME: home });
  expect([codex.code, codex.stdout]).toEqual([4, expect.stringContaining("hedge apply keeps Codex on its own sign-in until the proxy serves it.")]);
  for (const args of [["check", "claude"], ["route"]]) expect((await runHedge(["cli-proxy", ...args], { HOME: home })).code).toBe(2);
});

test("through hedge, the key helper writes nothing to standard output and stops with its reason on standard error while there is no key it may read", async () => {
  const home = await balancingDevbox();
  const missing = await runHedge(["cli-proxy", "key"], { HOME: home });
  expect(missing).toMatchObject({ code: 1, stdout: "", stderr: `hedge cli-proxy: This machine has no proxy key at ${join(home, ".config/hedge/cli-proxy.key")}. On the hub, hedge cli-proxy doctor prints the connect command.\n` });
  const key = "e3".repeat(32);
  const elsewhere = temp.make("hedge-key-elsewhere-");
  writeFileSync(join(elsewhere, "key"), `${key}\n`);
  symlinkSync(join(elsewhere, "key"), join(home, ".config/hedge/cli-proxy.key"));
  const linked = await runHedge(["cli-proxy", "key"], { HOME: home });
  expect([linked.code, linked.stdout]).toEqual([1, ""]);
  expect(linked.stderr).toContain("cli-proxy.key");
  expect(linked.stderr).not.toContain(key);
  expect((await runHedge(["cli-proxy", "key", "extra"], { HOME: home })).code).toBe(2);
});

test("through hedge, the key helper answers at once while another Hedge run holds a pack source's lock, and never prints the key it could not hand over", async () => {
  const home = await balancingDevbox();
  const profilePath = join(home, "profile/hedge.json");
  const team = { name: "team", repo: "https://example.com/team-packs.git", ref: "main" };
  writeFileSync(profilePath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, "utf8")), sources: [team], packs: ["hub", "team-tools"] }));
  const cache = join(home, ".local/share/hedge/sources");
  mkdirSync(join(cache, "team/.git"), { recursive: true });
  const held = tryLock(join(cache, "team.lock"))!;
  try {
    const missing = await runHedge(["cli-proxy", "key"], { HOME: home });
    expect(missing).toMatchObject({ code: 1, stdout: "", stderr: `hedge cli-proxy: This machine has no proxy key at ${join(home, ".config/hedge/cli-proxy.key")}. On the hub, hedge cli-proxy doctor prints the connect command.\n` });
    const key = "d4".repeat(32);
    writeFileSync(join(home, ".config/hedge/cli-proxy.key"), `${key}\n`, { mode: 0o600 });
    const unserved = await runHedge(["cli-proxy", "key"], { HOME: home });
    expect([unserved.code, unserved.stdout]).toEqual([1, ""]);
    expect(unserved.stderr).toStartWith("hedge cli-proxy: The proxy at http://127.0.0.1:8317 ");
    expect(unserved.stderr).not.toContain(key);
  } finally {
    held.release();
  }
});

test("through hedge, the key helper records no usage event, while every other cli-proxy command records one", async () => {
  const home = await balancingDevbox();
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "base.usageHost": "https://usage.example.com", "base.usageProjectKey": "phc_test" }));
  const spool = join(home, ".local/state/hedge/usage.jsonl");
  const commands = () => (existsSync(spool) ? readFileSync(spool, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { event: string; properties: { command?: unknown } })).map((line) => `${line.event}: ${line.properties.command}`) : []);
  await runHedge(["cli-proxy", "key", "codex"], { HOME: home });
  expect(commands()).toEqual([]);
  await runHedge(["cli-proxy", "plan"], { HOME: home });
  expect(commands()).toEqual(["hedge command: cli-proxy"]);
});

test("through hedge, the hub's proxy keeps its panel off until the Proxy panel workflow is on, and that workflow needs Own-account balancing", async () => {
  const home = await balancingDevbox();
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")), role: "hub" }));
  const profilePath = join(home, "profile/hedge.json");
  const turn = (workflows: Record<string, boolean>) => writeFileSync(profilePath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, "utf8")), workflows }));
  const plan = async () => (await runHedge(["cli-proxy", "plan"], { HOME: home })).stdout;
  expect(await plan()).toContain("  Keep the management panel off. Turn on the Proxy panel workflow to serve it.\n");
  turn({ "own-account-balancing": true, "proxy-panel": true });
  expect(await plan()).toContain("  Serve the management panel 1.27.3-fleet.3 at http://127.0.0.1:8317/management.html, loopback only, with 35 days of quota history from the quota-ledger plugin 0.1.0.\n");
  turn({ "proxy-panel": true });
  expect(await plan()).not.toContain("Serve the management panel");
});

test("through hedge, plan and install on a hub without the proxy binary yet name the install instead of stopping at the missing file", async () => {
  const home = await balancingDevbox();
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")), role: "hub" }));
  const plan = await runHedge(["cli-proxy", "plan"], { HOME: home });
  expect([plan.code, plan.stderr, plan.stdout]).toEqual([0, "", expect.stringContaining(`  Install CLIProxyAPI 8.1.11 at ${join(home, ".local/share/hedge-cli-proxy/cli-proxy-api")}.\n`)]);
});

function fakeProxy(dir: string, offline = false) {
  const log = join(dir, "proxy-calls.log");
  const preload = join(dir, "fake-proxy.ts");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
const usage = { seven_day: { utilization: 20, resets_at: "2099-01-01T00:00:00Z" } };
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "http://127.0.0.1:8317") {
    if (!${offline}) return real(input, init);
    appendFileSync(${JSON.stringify(log)}, \`OUTBOUND \${url.origin}\\n\`);
    throw new Error("offline");
  }
  const path = url.pathname.replace("/v0/management/", "");
  const forwarded = path === "api-call" ? \` \${JSON.parse(String(init?.body)).method}\` : "";
  appendFileSync(${JSON.stringify(log)}, \`\${init?.method ?? "GET"} \${url.pathname}\${forwarded}\\n\`);
  if (path === "routing/strategy") return Response.json({ strategy: "fill-first" });
  if (path === "auth-files") return Response.json({ files: [{ name: "a.json", provider: "claude", auth_index: "1", priority: 1 }] });
  if (path === "api-call") {
    const forward = JSON.parse(String(init?.body));
    if (!forward.url || !forward.auth_index) return new Response("bad request", { status: 400 });
    return Response.json({ status_code: 200, body: JSON.stringify(usage) });
  }
  if (path === "quota-ledger/samples") return Response.json({ accepted: 1 });
  return new Response("missing", { status: 404 });
}) as typeof fetch;
`);
  return { env: { BUN_OPTIONS: `--preload ${preload}`, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}

test("through hedge, cli-proxy-balance posts quota history to the ledger only while the Proxy panel workflow is on", async () => {
  const home = await balancingDevbox();
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")), role: "hub" }));
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${"d2".repeat(32)}\n`);
  const profilePath = join(home, "profile/hedge.json");
  const turn = (workflows: Record<string, boolean>) => writeFileSync(profilePath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, "utf8")), workflows }));
  for (const [panel, posted] of [[false, false], [true, true]] as const) {
    turn({ "own-account-balancing": true, ...(panel ? { "proxy-panel": true } : {}) });
    const proxy = fakeProxy(temp.make("hedge-fake-proxy-"));
    const run = await runHedge(["cli-proxy-balance"], { HOME: home, ...proxy.env });
    expect([panel, run.code, run.stderr]).toEqual([panel, 0, ""]);
    expect([panel, proxy.calls()]).toEqual([panel, expect.stringContaining("GET /v0/management/auth-files\n")]);
    expect([panel, proxy.calls().includes("POST /v0/management/quota-ledger/samples\n")]).toEqual([panel, posted]);
  }
});

test("through hedge, cli-proxy usage on the hub prints each subscription and only reads the proxy, also while the Proxy panel workflow is on", async () => {
  const home = await balancingDevbox();
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")), role: "hub" }));
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${"d2".repeat(32)}\n`);
  const profilePath = join(home, "profile/hedge.json");
  writeFileSync(profilePath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, "utf8")), workflows: { "own-account-balancing": true, "proxy-panel": true } }));
  const proxy = fakeProxy(temp.make("hedge-fake-proxy-"), true);
  const before = listing(join(home, ".local/share/hedge-cli-proxy"));
  const run = await runHedge(["cli-proxy", "usage"], { HOME: home, ...proxy.env });
  expect([run.code, run.stderr]).toEqual([0, ""]);
  expect(run.stdout).toContain("this command changes nothing on the proxy.\n");
  expect(run.stdout).toMatch(/Claude subscription 1: priority 1, 7d 20% resets in \d+d \d+h, 5h unknown\n/);
  expect(proxy.calls().split("\n").filter(Boolean).every((line) => line.startsWith("GET ") || line === "POST /v0/management/api-call GET")).toBe(true);
  expect(proxy.calls()).toContain("POST /v0/management/api-call GET\n");
  expect(listing(join(home, ".local/share/hedge-cli-proxy"))).toEqual(before);
});

function listing(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((name) => [name, statSync(join(dir, name)).isFile() ? readFileSync(join(dir, name), "utf8") : ""]);
}

async function macMember() {
  const home = await balancingDevbox();
  const profilePath = join(home, "profile/hedge.json");
  writeFileSync(profilePath, JSON.stringify({ ...JSON.parse(readFileSync(profilePath, "utf8")), hub: "hub-1", devboxes: ["hub-1", "laptop"], systems: { laptop: "darwin" } }));
  const machinePath = join(home, ".config/hedge/machine.json");
  writeFileSync(machinePath, JSON.stringify({ ...JSON.parse(readFileSync(machinePath, "utf8")), role: "mac", os: "darwin", name: "laptop" }));
  const key = "c7".repeat(32);
  writeFileSync(join(home, ".config/hedge/cli-proxy.key"), `${key}\n`, { mode: 0o600 });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }, apiKeyHelper: 'sh "$HOME/.local/bin/hedge" cli-proxy key claude' }));
  const preload = join(home, "as-a-mac.ts");
  writeFileSync(preload, `Object.defineProperty(process, "platform", { value: "darwin" });
const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).origin === "http://127.0.0.1:8317" ? Response.json({ data: [{ id: "claude-sonnet-5-5" }] }) : real(input, init))) as typeof fetch;
`);
  const env = { HOME: home, BUN_OPTIONS: `--preload ${preload}`, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HEDGE_SETTINGS: JSON.stringify({ "hub.proxyAccounts": 2 }) };
  return { home, key, env };
}

test("through hedge on a Mac member, the key helper reads the proxy settings its agent started with, not the loopback exception Hedge adds for its own commands", async () => {
  const { key, env } = await macMember();
  const unset = { NO_PROXY: "", no_proxy: "" };
  const run = (extra: Record<string, string>) => runHedge(["cli-proxy", "key", "claude"], { ...env, ...extra });
  const proxied = await run({ ...unset, HTTP_PROXY: "http://proxy.example.com:3128" });
  expect([proxied.code, proxied.stdout]).toEqual([1, ""]);
  expect(proxied.stderr).toBe("hedge cli-proxy: Claude Code on this Mac uses only the hub's model proxy and stops: HTTP_PROXY in the agent's environment sends the hub's key through another proxy. Add 127.0.0.1 to NO_PROXY and no_proxy.\n");
  expect(await run({ HTTP_PROXY: "http://proxy.example.com:3128", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" })).toMatchObject({ code: 0, stdout: `${key}\n` });
});

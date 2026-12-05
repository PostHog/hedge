import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../../src/testing/git.ts";
import { roleHome } from "../run-testing.ts";
import { costCommand } from "./collect.ts";
import queueFixture from "./usage-queue.fixture.json";

const temp = tempDirs();
const noPeers = () => ({ aliases: [], ask: async () => ({ code: 1, stdout: "", stderr: "" }) });
afterEach(() => temp.cleanup());

const managementKey = "e3".repeat(32);
const now = Date.parse("2026-12-05T00:03:00Z");
type QueueItem = Record<string, unknown>;
const authIndex = (...parts: string[]) => parts.join("");
const firstIndex = authIndex("01234567", "89abcdef");
const secondIndex = authIndex("fedcba98", "76543210");
const fixture: QueueItem[] = queueFixture.map((record, index) => ({ ...record, auth_index: [firstIndex, secondIndex][index] }));

function fakeQueue(records: QueueItem[], { failWith }: { failWith?: number } = {}) {
  const queue = [...records];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${managementKey}`) return new Response("no", { status: 401 });
    if ((init?.method ?? "GET") !== "GET" || url.origin !== "http://127.0.0.1:8317" || url.pathname !== "/v0/management/usage-queue") return new Response("missing", { status: 404 });
    if (failWith) return new Response("broken", { status: failWith });
    const asked = (url.searchParams.get("count") ?? "").trim();
    const count = asked === "" ? 1 : /^[+-]?\d+$/.test(asked) && BigInt(asked) < 2n ** 63n ? Number(asked) : 0;
    if (count <= 0) return Response.json({ error: "count must be a positive integer" }, { status: 400 });
    return Response.json(queue.splice(0, count));
  };
  return { fetch };
}

function hub() {
  const home = roleHome(temp.make("hedge-cost-"), "hub");
  mkdirSync(join(home, ".local/share/hedge-cli-proxy"), { recursive: true });
  writeFileSync(join(home, ".local/share/hedge-cli-proxy/management.env"), `MANAGEMENT_PASSWORD=${managementKey}\n`);
  return home;
}

const costDir = (home: string) => join(home, ".local/state/hedge/cost");
const rowsOf = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));

async function collect(home: string, fetch: typeof globalThis.fetch | ReturnType<typeof fakeQueue>["fetch"], at = now) {
  const lines: string[] = [];
  const code = await costCommand(["collect"], { home, peers: noPeers, env: { PATH: process.env.PATH }, fetch, now: () => at, log: (line) => lines.push(line), print: () => {}, warn: () => {} });
  return { code, lines };
}

test("hedge cost collect drains the proxy's usage queue into one row per request, filed by the request's UTC day", async () => {
  const home = hub();
  const queue = fakeQueue(fixture);
  expect((await collect(home, queue.fetch)).code).toBe(0);
  expect(rowsOf(join(costDir(home), "requests/2026-12-04.jsonl"))).toEqual([{
    at: Date.parse("2026-12-04T23:59:58.100Z"), provider: "claude", session: "11111111-1111-4111-8111-111111111111", parent: "22222222-2222-4222-8222-222222222222",
    subscription: "01234567", model: "claude-opus-5-5", failed: false, compaction: false,
    input: 10, cacheRead: 1000, cacheWrite: 200, output: 300, unclassified: 0, week: { used: 40, resetsAt: 1796857200000 },
  }]);
  expect(rowsOf(join(costDir(home), "requests/2026-12-05.jsonl"))).toEqual([{
    at: Date.parse("2026-12-05T00:00:01.200Z"), provider: "codex", session: "01a24246-5565-7200-912b-000000000003",
    subscription: "fedcba98", model: "gpt-6.2-sol", failed: false, compaction: false,
    input: 400, cacheRead: 2000, cacheWrite: 0, output: 500, unclassified: 0, week: { used: 20, resetsAt: 1796888260000 },
  }]);
  expect(rowsOf(join(costDir(home), "drains.jsonl"))).toEqual([{ at: now, state: "started" }, { at: now, state: "done", count: 2 }]);
});

test("only the allowlisted fields reach disk or the log: no account, key, address, header or failure body", async () => {
  const home = hub();
  const failed = { ...fixture[1]!, failed: true, fail: { status_code: 529, body: "overloaded for account-b" } };
  const { lines } = await collect(home, fakeQueue([fixture[0]!, failed]).fetch);
  const written = readdirSync(join(costDir(home), "requests")).map((name) => readFileSync(join(costDir(home), "requests", name), "utf8")).join("") + lines.join("\n");
  for (const secret of ["account-a", "account-b", firstIndex, "auth-file-a.json", "client-key-a", "127.0.0.1", "claude-cli", "codex_exec", "org-fake", "req_fake", "opaque-fake", "overloaded", "f".repeat(64)]) {
    expect(written).not.toContain(secret);
  }
  expect(rowsOf(join(costDir(home), "requests/2026-12-05.jsonl"))[0].failed).toBe(true);
  expect(lines.join("\n")).not.toContain(managementKey);
});

test("a subscription is named by the short id the balancer logs, the same on every run", async () => {
  const home = hub();
  await collect(home, fakeQueue([fixture[0]!]).fetch);
  await collect(home, fakeQueue([{ ...fixture[0]!, timestamp: "2026-12-04T23:59:59Z" }, { ...fixture[0]!, auth_index: secondIndex, timestamp: "2026-12-04T23:59:59Z" }]).fetch);
  const keys = rowsOf(join(costDir(home), "requests/2026-12-04.jsonl")).map((row) => row.subscription);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
});

test("a Codex record reads the weekly window, primary or secondary, and a record without quota headers has no week", async () => {
  const home = hub();
  const weeklyPrimary = { ...fixture[1]!, response_headers: { "X-Codex-Primary-Used-Percent": ["55"], "X-Codex-Primary-Window-Minutes": ["10080"], "X-Codex-Primary-Reset-At": ["1796888260"], "X-Codex-Secondary-Used-Percent": ["3"], "X-Codex-Secondary-Window-Minutes": ["300"] } };
  const bare = { ...fixture[1]!, response_headers: {} };
  await collect(home, fakeQueue([weeklyPrimary, bare]).fetch);
  const [primary, none] = rowsOf(join(costDir(home), "requests/2026-12-05.jsonl"));
  expect(primary.week).toEqual({ used: 55, resetsAt: 1796888260000 });
  expect(none.week).toBeUndefined();
});

test("tokens the proxy could not classify, such as a total-only Codex record, are kept beside the buckets", async () => {
  const home = hub();
  const totalOnly = { ...fixture[1]!, token_breakdown: { schema_version: 2, quality: "unclassified", total_tokens: 900, unclassified_tokens: 900 } };
  await collect(home, fakeQueue([totalOnly]).fetch);
  const [row] = rowsOf(join(costDir(home), "requests/2026-12-05.jsonl"));
  expect([row.input, row.cacheRead, row.cacheWrite, row.output, row.unclassified]).toEqual([0, 0, 0, 0, 900]);
});

test("a full page drains again until the queue is empty", async () => {
  const home = hub();
  const many = Array.from({ length: 1201 }, (_, index) => ({ ...fixture[0]!, timestamp: new Date(Date.parse("2026-12-04T12:00:00Z") + index).toISOString() }));
  const queue = fakeQueue(many);
  await collect(home, queue.fetch);
  expect(rowsOf(join(costDir(home), "requests/2026-12-04.jsonl"))).toHaveLength(1201);
  expect(rowsOf(join(costDir(home), "drains.jsonl"))).toEqual([{ at: now, state: "started" }, { at: now, state: "done", count: 1201 }]);
});

test("a drain that fails after a full page keeps that page, writes a failed row with its count, and exits 1", async () => {
  const home = hub();
  const many = Array.from({ length: 500 }, () => fixture[0]!);
  let calls = 0;
  const queue = fakeQueue(many);
  const failingSecond: typeof queue.fetch = async (input, init) => (++calls === 2 ? new Response("broken", { status: 500 }) : queue.fetch(input, init));
  const { code, lines } = await collect(home, failingSecond);
  expect(code).toBe(1);
  expect(lines.join("\n")).toContain("returned 500");
  expect(rowsOf(join(costDir(home), "requests/2026-12-04.jsonl"))).toHaveLength(500);
  expect(rowsOf(join(costDir(home), "drains.jsonl"))).toEqual([{ at: now, state: "started" }, { at: now, state: "failed", count: 500 }]);
});

test("a drain that fails at once writes no request rows", async () => {
  const home = hub();
  expect((await collect(home, fakeQueue(fixture, { failWith: 500 }).fetch)).code).toBe(1);
  expect(readdirSync(join(costDir(home), "requests"))).toEqual([]);
  expect(rowsOf(join(costDir(home), "drains.jsonl"))).toEqual([{ at: now, state: "started" }, { at: now, state: "failed", count: 0 }]);
});

test("14 request days stay, today included; older days are removed, also when the proxy key is gone", async () => {
  const home = hub();
  const requests = join(costDir(home), "requests");
  mkdirSync(requests, { recursive: true });
  for (const name of ["2026-11-20.jsonl", "2026-11-21.jsonl", "2026-11-22.jsonl"]) writeFileSync(join(requests, name), "{}\n");
  await collect(home, fakeQueue([]).fetch, Date.parse("2026-12-05T00:03:00Z"));
  expect(readdirSync(requests).sort()).toEqual(["2026-11-22.jsonl"]);
  rmSync(join(home, ".local/share/hedge-cli-proxy/management.env"));
  expect((await collect(home, fakeQueue([]).fetch, Date.parse("2026-12-06T00:03:00Z"))).code).toBe(1);
  expect(readdirSync(requests)).toEqual([]);
});

test("a row cut short by a full disk stays on its own line, so the next run's rows still parse", async () => {
  const home = hub();
  mkdirSync(join(costDir(home), "requests"), { recursive: true });
  writeFileSync(join(costDir(home), "requests/2026-12-04.jsonl"), '{"at":17964');
  await collect(home, fakeQueue([fixture[0]!]).fetch);
  const [cut, row] = readFileSync(join(costDir(home), "requests/2026-12-04.jsonl"), "utf8").trim().split("\n");
  expect(cut).toBe('{"at":17964');
  expect(JSON.parse(row!).session).toBe("11111111-1111-4111-8111-111111111111");
});

test("hedge cost collect runs only on the hub, records a failed drain without the management key, and names its usage", async () => {
  const queue = fakeQueue([]);
  await expect(collect(roleHome(temp.make("hedge-cost-"), "devbox"), queue.fetch)).rejects.toThrow("hedge cost collect runs only on the hub");
  const keyless = roleHome(temp.make("hedge-cost-"), "hub");
  const { code, lines } = await collect(keyless, queue.fetch);
  expect(code).toBe(1);
  expect(lines.join("\n")).toContain("Run hedge cli-proxy install");
  expect(rowsOf(join(costDir(keyless), "drains.jsonl"))).toEqual([{ at: now, state: "started" }, { at: now, state: "failed", count: 0 }]);
  await expect(costCommand(["spend"], { home: hub(), peers: noPeers, env: {}, fetch: queue.fetch, now: () => now, log: () => {}, print: () => {}, warn: () => {} })).rejects.toThrow("Usage: hedge cost collect");
});

async function collectInAnotherProcess(home: string, cwd: string, state: string) {
  const script = join(cwd, "collect.ts");
  writeFileSync(script, `import { costCommand } from ${JSON.stringify(join(import.meta.dir, "collect.ts"))};
const lines: string[] = [];
const code = await costCommand(["collect"], { home: process.argv[2]!, env: { PATH: process.env.PATH, XDG_STATE_HOME: process.argv[3] }, fetch: async () => Response.json([]), now: () => ${now}, log: (line) => lines.push(line), print: () => {}, warn: () => {} });
console.log(JSON.stringify({ code, lines }));
`);
  const child = Bun.spawn(["bun", script, home, state], { cwd, env: { PATH: process.env.PATH, HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exit: code, answer: out.trim() ? JSON.parse(out) : undefined };
}

test("a second hedge cost collect, in another process with a relative XDG_STATE_HOME, ends while the first still drains the queue", async () => {
  const home = hub();
  const cwd = temp.make("hedge-cost-cwd-");
  const relative = `relative-state-${crypto.randomUUID()}`;
  const queue = fakeQueue(fixture);
  let reached = () => {};
  const atQueue = new Promise<void>((done) => { reached = done; });
  let release = () => {};
  const released = new Promise<void>((done) => { release = done; });
  const held: typeof queue.fetch = async (input, init) => { reached(); await released; return queue.fetch(input, init); };
  const run = async (env: Record<string, string | undefined>, fetch: typeof queue.fetch) => {
    const lines: string[] = [];
    const code = await costCommand(["collect"], { home, peers: noPeers, env: { PATH: process.env.PATH, ...env }, fetch, now: () => now, log: (line) => lines.push(line), print: () => {}, warn: () => {} });
    return { code, lines };
  };
  try {
    const first = run({}, held);
    expect(await Promise.race([atQueue.then(() => "at the queue"), first.then((ended) => ended)])).toBe("at the queue");
    expect(await collectInAnotherProcess(home, cwd, relative)).toEqual({ exit: 0, answer: { code: 0, lines: ["hedge cost collect is already running, so this run ends."] } });
    expect(existsSync(join(cwd, relative))).toBe(false);
    release();
    expect((await first).code).toBe(0);
    const requests = join(costDir(home), "requests/2026-12-04.jsonl");
    const drained = readFileSync(requests, "utf8");
    expect((await run({ XDG_STATE_HOME: relative }, fakeQueue([{ ...fixture[0]!, timestamp: "2026-12-04T22:00:00Z" }]).fetch)).code).toBe(0);
    expect(readFileSync(requests, "utf8").length).toBeGreaterThan(drained.length);
    expect(existsSync(relative)).toBe(false);
  } finally {
    release();
    rmSync(relative, { recursive: true, force: true });
  }
});

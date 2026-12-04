import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Fetch } from "../../../mcp-gateway/lib/client.ts";
import { management, readManagementKey, shortId } from "../cli-proxy-balance.ts";
import type { Env } from "../coder.ts";
import { requireHubRole, stateDir, underLock } from "../hub-job.ts";

export type CostDeps = { home: string; env: Env; fetch: Fetch; now(): number; log(line: string): void };
type Week = { used: number; resetsAt: number };
type RequestRow = {
  at: number; provider: string; session: string; parent?: string; subscription: string; model: string; failed: boolean; compaction: boolean;
  input: number; cacheRead: number; cacheWrite: number; output: number; unclassified: number; week?: Week;
};

type Headers = Record<string, string[] | undefined>;
type QueueRecord = {
  timestamp: string; provider: string; session_id?: string; parent_session_id?: string; auth_index?: string; model: string; failed?: boolean; is_compaction?: boolean;
  token_breakdown?: { unclassified_tokens?: number; input?: { uncached_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number }; output?: { total_tokens?: number } };
  response_headers?: Headers;
};

const page = 500;
const keptDays = 14;
const weekMinutes = "10080";
const day = 86_400_000;

const costDir = (home: string, env: Env) => join(stateDir(home, env), "cost");
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const header = (headers: Headers, name: string) => headers[name]?.[0];

function seconds(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : undefined;
}

function week(used: number, resetsAt: number | undefined): Week | undefined {
  return Number.isFinite(used) && resetsAt !== undefined ? { used, resetsAt } : undefined;
}

function claudeWeek(headers: Headers): Week | undefined {
  const utilization = header(headers, "Anthropic-Ratelimit-Unified-7d-Utilization");
  return utilization ? week(Math.round(Number(utilization) * 100), seconds(header(headers, "Anthropic-Ratelimit-Unified-7d-Reset"))) : undefined;
}

function codexWeek(headers: Headers): Week | undefined {
  const window = ["Primary", "Secondary"].find((name) => header(headers, `X-Codex-${name}-Window-Minutes`) === weekMinutes);
  const used = window && header(headers, `X-Codex-${window}-Used-Percent`);
  return used ? week(Number(used), seconds(header(headers, `X-Codex-${window}-Reset-At`))) : undefined;
}

function weekOf(record: QueueRecord): Week | undefined {
  const headers = record.response_headers ?? {};
  return record.provider === "claude" ? claudeWeek(headers) : record.provider === "codex" ? codexWeek(headers) : undefined;
}

function requestRow(record: QueueRecord): RequestRow {
  const input = record.token_breakdown?.input ?? {};
  const observed = weekOf(record);
  return {
    at: Date.parse(record.timestamp), provider: record.provider, session: record.session_id ?? "", ...(record.parent_session_id ? { parent: record.parent_session_id } : {}),
    subscription: shortId({ auth_index: record.auth_index }), model: record.model, failed: record.failed === true, compaction: record.is_compaction === true,
    input: input.uncached_tokens ?? 0, cacheRead: input.cache_read_tokens ?? 0, cacheWrite: input.cache_write_tokens ?? 0, output: record.token_breakdown?.output?.total_tokens ?? 0,
    unclassified: record.token_breakdown?.unclassified_tokens ?? 0,
    ...(observed ? { week: observed } : {}),
  };
}

function endsMidRow(path: string): boolean {
  let file: number;
  try { file = openSync(path, "r"); } catch { return false; }
  try {
    const { size } = fstatSync(file);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally { closeSync(file); }
}

function append(path: string, rows: unknown[]) {
  const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  if (text) appendFileSync(path, endsMidRow(path) ? `\n${text}` : text, { mode: 0o600 });
}

function pruneDays(dir: string, now: number) {
  const oldest = utcDay(now - keptDays * day);
  for (const name of readdirSync(dir).filter((file) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) && file.slice(0, 10) <= oldest)) rmSync(join(dir, name));
}

async function drain(deps: CostDeps, key: string, requests: string, drains: string, at: number): Promise<number> {
  let count = 0;
  try {
    for (;;) {
      const records = (await management(deps.fetch, key, `usage-queue?count=${page}`)) as QueueRecord[];
      for (const [name, rows] of Map.groupBy(records.map(requestRow), (row) => utcDay(row.at))) {
        append(join(requests, `${name}.jsonl`), rows);
        count += rows.length;
      }
      if (records.length < page) break;
    }
  } catch (error) {
    append(drains, [{ at, state: "failed", count }]);
    deps.log(`hedge cost collect: ${(error as Error).message}`);
    return 1;
  }
  append(drains, [{ at, state: "done", count }]);
  return 0;
}

async function collect(deps: CostDeps): Promise<number> {
  requireHubRole(deps.home, "cost collect");
  const dir = costDir(deps.home, deps.env);
  const requests = join(dir, "requests");
  return underLock({ ...deps, self: hostname() }, "cost-collect", "hedge cost collect", async () => {
    const at = deps.now();
    mkdirSync(requests, { recursive: true, mode: 0o700 });
    pruneDays(requests, at);
    const key = await readManagementKey(deps.home);
    const drains = join(dir, "drains.jsonl");
    append(drains, [{ at, state: "started" }]);
    return drain(deps, key, requests, drains, at);
  });
}

export async function costCommand(args: string[], deps: CostDeps): Promise<number> {
  if (args.length !== 1 || args[0] !== "collect") throw new Error("Usage: hedge cost collect");
  return collect(deps);
}

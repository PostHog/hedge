import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { costThread, mapsSessions, recordSession, sessionPlace } from "./cost-log.ts";
import { isRowProvider } from "../../../src/pack/t3-slug.ts";
import { joinExceptions, loopbackBypass } from "../../../src/adapters/provider-config/proxy-route.ts";

type Env = Record<string, string | undefined>;

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type ModelRow = { role: string; work: string; provider: string; model: string; effort: Effort; serviceTier?: string };

const efforts = ["low", "medium", "high", "xhigh", "max"];

export function modelTable(env: Env = Bun.env): ModelRow[] {
  if (!env.HEDGE_MODELS) throw new Error("run this command as hedge <command>, so it gets your model table");
  const rows = JSON.parse(env.HEDGE_MODELS) as unknown;
  if (!Array.isArray(rows) || !rows.every(isRow)) throw new Error("HEDGE_MODELS holds a malformed row");
  return rows;
}

export function modelFor(role: string, env: Env = Bun.env): ModelRow {
  const row = modelTable(env).find((candidate) => candidate.role === role);
  if (!row) throw new Error(`the model table of your AI plan has no ${role} row`);
  return row;
}

function isRow(value: unknown): value is ModelRow {
  const row = value as Partial<ModelRow>;
  return typeof row?.role === "string" && typeof row.model === "string" && typeof row.work === "string"
    && isRowProvider(row.provider) && efforts.includes(row.effort as string) && (row.serviceTier === undefined || typeof row.serviceTier === "string");
}

export function cliRow(row: ModelRow, command: string) {
  if (row.provider === "claude" || row.provider === "codex") return undefined;
  return `${command} with the claude or codex CLI, and the ${row.role} row names provider ${row.provider}. Give that row a Claude or Codex model.`;
}

export function modelSessionEnv(env: Record<string, string | undefined>) {
  const { T3CODE_THREAD_ID: _lane, ...rest } = env;
  const thread = costThread(env);
  return thread ? { ...rest, HEDGE_COST_THREAD_ID: thread } : rest;
}

export function leanClaude(argv: string[], home: string, env: Env, cwd: string): { argv: string[]; env: Env } {
  // Only an absolute config dir counts: an empty or relative one would read settings from the checkout under review.
  const configured = env.CLAUDE_CONFIG_DIR;
  const path = join(configured && isAbsolute(configured) ? configured : join(home, ".claude"), "settings.json");
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { env?: Env; apiKeyHelper?: unknown } : {};
  const [binary = "claude", ...rest] = argv;
  const keyHelper = typeof settings.apiKeyHelper === "string" ? ["--settings", JSON.stringify({ apiKeyHelper: settings.apiKeyHelper })] : [];
  const session = randomUUID();
  try {
    if (mapsSessions(home)) recordSession(home, env, { at: Date.now(), provider: "claude", session, ...sessionPlace(cwd, env) });
  } catch {}
  const own: Env = settings.env ?? {};
  const merged = { ...env, ...own };
  const exceptions = { NO_PROXY: joinExceptions(merged.NO_PROXY, own.no_proxy), no_proxy: joinExceptions(merged.no_proxy, own.NO_PROXY) };
  return { argv: [binary, ...keyHelper, "--session-id", session, ...rest], env: { ...merged, ...loopbackBypass(exceptions), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } };
}

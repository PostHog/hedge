import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { parse } from "smol-toml";
import { costThread, mapsSessions, recordSession, sessionPlace } from "./cost-log.ts";
import { isRowProvider } from "../../../src/pack/t3-slug.ts";
import { codexProvider, codexProviderTable } from "../../../src/adapters/provider-config/proxy-route.ts";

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
  return { argv: [binary, ...keyHelper, "--session-id", session, ...rest], env: { ...env, ...settings.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } };
}

function codexConfig(home: string): { model_provider?: unknown } {
  try { return parse(readFileSync(join(home, ".codex/config.toml"), "utf8")); } catch { return {}; }
}

const configFlags = (key: string, value: unknown): string[] => value !== null && typeof value === "object" && !Array.isArray(value)
  ? Object.entries(value).flatMap(([field, inner]) => configFlags(`${key}.${field}`, inner))
  : ["-c", `${key}=${JSON.stringify(value)}`];

export const codexProxyRoute = (home: string) => codexConfig(home).model_provider === codexProvider
  ? [...configFlags("model_provider", codexProvider), ...configFlags(`model_providers.${codexProvider}`, codexProviderTable)]
  : [];

function codexSession(events: string): string | undefined {
  for (const line of events.split("\n")) {
    try {
      const event = JSON.parse(line) as { type?: unknown; thread_id?: unknown };
      if (event?.type === "thread.started" && typeof event.thread_id === "string" && event.thread_id) return event.thread_id;
    } catch {}
  }
  return undefined;
}

export function recordCodexRun(home: string, env: Env, cwd: string, at: number, events: string) {
  const session = codexSession(events);
  try {
    if (session && mapsSessions(home)) recordSession(home, env, { at, provider: "codex", session, ...sessionPlace(cwd, env) });
  } catch {}
}

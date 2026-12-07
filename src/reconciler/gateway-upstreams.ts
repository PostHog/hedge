import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkParents, inside } from "../files/install.ts";
import type { Action, Finding } from "../pack/types.ts";

const upstreamsPrefix = ".config/hedge/mcp-gateway/upstreams";
const settingsPath = ".local/share/hedge-mcphub/data/mcp_settings.json";
const loopback = "http://127.0.0.1:3317";
const apiTimeoutMs = 15_000;
const gatewayGroup = "hedge";
const hedgeMarkers = new Set(["Added by Hedge", "Added by Fleet"]);
const bridgeFiles = new Set(["/app/data/hedge-bridge.mjs", "/app/data/fleet-bridge.mjs"]);
const builtInUpstreams = new Set(["slack", "gmail", "google-calendar", "google-drive"]);
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Config = Record<string, unknown>;
type GroupEntry = string | ({ name: string } & Record<string, unknown>);
type Group = { id: string; name: string; servers: GroupEntry[] };
type Settings = { bearerKeys?: Array<{ id?: unknown; token?: unknown }> };
export type UpstreamRef =
  | { kind: "oauth"; name: string; url: string }
  | { kind: "local"; name: string; script: string }
  | { kind: "codex-app"; name: string; app: string };

export type GatewayResult = { actions: Action[]; findings: Finding[]; failed?: boolean };

export const isUpstreamDeclaration = (target: string) => dirname(target) === upstreamsPrefix && target.endsWith(".json");
export const isBuiltInUpstream = (name: string) => builtInUpstreams.has(name);

export function parseUpstreamRef(text: string): UpstreamRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !nonEmpty(parsed.name) || !nonEmpty(parsed.title)) return undefined;
  const name = parsed.name.trim();
  if (builtInUpstreams.has(name)) return undefined;
  if (parsed.kind === "oauth" && nonEmpty(parsed.url)) return { kind: "oauth", name, url: parsed.url };
  if (parsed.kind === "local" && nonEmpty(parsed.script)) return { kind: "local", name, script: parsed.script };
  if (parsed.kind === "codex-app" && nonEmpty(parsed.app)) return { kind: "codex-app", name, app: parsed.app };
  return undefined;
}

export function upstreamNameFromText(text: string): string | undefined {
  return parseUpstreamRef(text)?.name;
}

const isRecord = (value: unknown): value is Config => typeof value === "object" && value !== null && !Array.isArray(value);

const isManagedServer = (config: Config) =>
  (typeof config.description === "string" && hedgeMarkers.has(config.description)) ||
  (config.command === "node" && Array.isArray(config.args) && typeof config.args[0] === "string" && bridgeFiles.has(config.args[0]));

const entryName = (entry: GroupEntry) => (typeof entry === "string" ? entry : entry.name);

function matchesLiveConfig(ref: UpstreamRef, config: Config): boolean {
  if (ref.kind === "oauth") return config.type === "streamable-http" && config.url === ref.url;
  if (ref.kind === "local") return config.type === "stdio" && config.command === "node" && Array.isArray(config.args) && typeof config.args[0] === "string" && !bridgeFiles.has(config.args[0]);
  if (!isRecord(config.env) || typeof config.env.HEDGE_APP !== "string") return false;
  try {
    const app = JSON.parse(config.env.HEDGE_APP) as { app?: unknown; name?: unknown };
    return app?.app === ref.app && app?.name === ref.name;
  } catch {
    return false;
  }
}

async function activeDeclaredRefs(home: string, skipTargets?: ReadonlySet<string>): Promise<Map<string, UpstreamRef>> {
  const dir = inside(home, upstreamsPrefix);
  const files = await readdir(dir).catch(() => [] as string[]);
  const found = new Map<string, UpstreamRef>();
  for (const file of files.filter((item) => item.endsWith(".json")).sort()) {
    if (skipTargets?.has(`${upstreamsPrefix}/${file}`)) continue;
    const text = await readFile(join(dir, file), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    const ref = parseUpstreamRef(text);
    if (ref && !found.has(ref.name)) found.set(ref.name, ref);
  }
  return found;
}

async function readManagementToken(home: string): Promise<{ installed: false } | { installed: true; token?: string; error?: string }> {
  try {
    await checkParents(home, settingsPath);
  } catch (error) {
    return { installed: true, error: error instanceof Error ? error.message : String(error) };
  }
  const full = inside(home, settingsPath);
  const info = await lstat(full).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : error));
  if (info === undefined) return { installed: false };
  if (info instanceof Error) return { installed: true, error: info.message };
  if (!info.isFile()) return { installed: true, error: `${settingsPath} must be a regular file` };
  try {
    const settings = JSON.parse(await readFile(full, "utf8")) as Settings;
    const keys = Array.isArray(settings?.bearerKeys) ? settings.bearerKeys : [];
    for (const id of ["hedge-management", "fleet-management"]) {
      const token = keys.find((key) => key?.id === id)?.token;
      if (typeof token === "string" && token.length > 0) return { installed: true, token };
    }
    return { installed: true, error: `${settingsPath} has no Hedge management token` };
  } catch (error) {
    return { installed: true, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function collectDeclaredUpstreams(home: string, targets: Iterable<string>): Promise<{ names: string[]; unreadable: string[] }> {
  const names = new Set<string>();
  const unreadable: string[] = [];
  for (const target of targets) {
    if (!isUpstreamDeclaration(target)) continue;
    const text = await readFile(inside(home, target), "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : error));
    if (text === undefined) continue;
    if (text instanceof Error) {
      unreadable.push(target);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      unreadable.push(target);
      continue;
    }
    const rawName = isRecord(raw) && nonEmpty(raw.name) ? raw.name.trim() : undefined;
    if (rawName && builtInUpstreams.has(rawName)) continue;
    const ref = parseUpstreamRef(text);
    if (ref) names.add(ref.name);
  }
  return { names: [...names].sort(), unreadable: unreadable.sort() };
}

function failureFinding(id: string, say: string): Finding {
  return { id, pack: "engine", say, repair: "apply", todo: true };
}

export async function disableQuarantinedUpstreams(
  home: string,
  names: string[],
  unreadable: string[],
  options: { dryRun: boolean; fetch?: FetchFn; skipTargets?: ReadonlySet<string> },
): Promise<GatewayResult> {
  const unique = [...new Set(names.filter((name) => !builtInUpstreams.has(name)))].sort();
  if (!unique.length && !unreadable.length) return { actions: [], findings: [] };
  const state = await readManagementToken(home);
  if (!state.installed) return { actions: [], findings: [] };
  const result: GatewayResult = { actions: [], findings: [] };
  if (unreadable.length) {
    result.failed = true;
    result.findings.push(failureFinding("mcp-gateway:unreadable", `Hedge could not read held MCP gateway upstream declarations (${unreadable.join(", ")}), so their registered servers may still be active. Disable them in the MCP gateway and run hedge apply.`));
  }
  if (!unique.length) return result;
  if (!state.token) {
    result.failed = true;
    result.findings.push(failureFinding("mcp-gateway:token", `Hedge could not reach the MCP gateway to disable held upstreams (${unique.join(", ")}): ${state.error}. Run hedge apply once the gateway settings are readable.`));
    return result;
  }
  if (options.dryRun) {
    result.findings.push({ id: "mcp-gateway:disable", pack: "engine", say: `MCP gateway would disable held upstreams: ${unique.join(", ")}.`, repair: "apply" });
    return result;
  }
  const active = await activeDeclaredRefs(home, options.skipTargets);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const call = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetchFn(`${loopback}/mcphub/api/${path}`, {
      method,
      headers: { Authorization: `Bearer ${state.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(apiTimeoutMs),
    });
    if (!response.ok) throw new Error(`MCPHub API ${method} ${path.split("/")[0]} failed with HTTP ${response.status}`);
    const payload = (await response.json()) as { data?: T };
    return payload.data as T;
  };
  let listed: Set<string>;
  try {
    const servers = await call<Array<{ name?: unknown }>>("servers");
    if (!Array.isArray(servers)) throw new Error("unexpected MCPHub server list");
    listed = new Set(servers.flatMap((server) => (typeof server?.name === "string" ? [server.name] : [])));
  } catch (error) {
    result.failed = true;
    result.findings.push(failureFinding("mcp-gateway:unreachable", `Hedge could not reach the MCP gateway to disable held upstreams (${unique.join(", ")}): ${error instanceof Error ? error.message : String(error)}. Run hedge apply once the gateway answers.`));
    return result;
  }
  const disabled: string[] = [];
  for (const name of unique) {
    if (!listed.has(name)) continue;
    const path = `servers/${encodeURIComponent(name)}`;
    try {
      const detail = await call<{ config?: unknown }>(path);
      const config = isRecord(detail?.config) ? detail.config : {};
      const keptRef = active.get(name);
      if (keptRef && matchesLiveConfig(keptRef, config)) continue;
      if (config.enabled === false) {
        disabled.push(name);
        continue;
      }
      if (!isManagedServer(config)) {
        result.failed = true;
        result.findings.push(failureFinding(`mcp-gateway:unmanaged:${name}`, `The MCP gateway server ${name} from a held source is not marked as added by Hedge, so Hedge left it enabled. Disable or remove it in the MCP gateway, then run hedge apply.`));
        continue;
      }
      await call(`${path}/toggle`, "POST", { enabled: false });
      const check = await call<{ config?: unknown }>(path);
      const after = isRecord(check?.config) ? check.config : {};
      if (after.enabled !== false) {
        result.failed = true;
        result.findings.push(failureFinding(`mcp-gateway:still-enabled:${name}`, `The MCP gateway kept held upstream ${name} enabled after Hedge asked to disable it. Run hedge apply again.`));
        continue;
      }
      disabled.push(name);
      result.actions.push({ target: `mcp-gateway:${name}`, operation: "replace", reason: `disable held MCP gateway upstream ${name}` });
    } catch (error) {
      result.failed = true;
      result.findings.push(failureFinding(`mcp-gateway:disable:${name}`, `Hedge could not disable held MCP gateway upstream ${name}: ${error instanceof Error ? error.message : String(error)}. Run hedge apply once the gateway answers.`));
    }
  }
  if (disabled.length) {
    const drop = new Set(disabled);
    try {
      const groups = await call<Group[]>("groups");
      const group = Array.isArray(groups) ? groups.find((item) => item.name === gatewayGroup) : undefined;
      if (group && Array.isArray(group.servers)) {
        const next = group.servers.filter((entry) => !drop.has(entryName(entry)));
        if (next.length !== group.servers.length) {
          await call(`groups/${encodeURIComponent(group.id)}`, "PUT", { servers: next });
          const afterGroups = await call<Group[]>("groups");
          const afterGroup = Array.isArray(afterGroups) ? afterGroups.find((item) => item.name === gatewayGroup) : undefined;
          const stillListed = (afterGroup?.servers ?? []).map(entryName).filter((name) => drop.has(name));
          if (stillListed.length) {
            result.failed = true;
            result.findings.push(failureFinding("mcp-gateway:group", `The MCP gateway kept held upstreams (${stillListed.join(", ")}) in the ${gatewayGroup} group after removal. Run hedge apply again.`));
          }
        }
      }
    } catch (error) {
      result.failed = true;
      result.findings.push(failureFinding("mcp-gateway:group", `Hedge disabled held MCP gateway upstreams (${disabled.join(", ")}) but could not update the ${gatewayGroup} group: ${error instanceof Error ? error.message : String(error)}. Run hedge apply again.`));
    }
  }
  return result;
}

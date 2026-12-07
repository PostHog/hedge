import { lstat, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { checkParents, inside } from "../files/install.ts";
import type { Action, Finding } from "../pack/types.ts";

const upstreamsPrefix = ".config/hedge/mcp-gateway/upstreams";
const settingsPath = ".local/share/hedge-mcphub/data/mcp_settings.json";
const loopback = "http://127.0.0.1:3317";
const apiTimeoutMs = 15_000;
const gatewayGroup = "hedge";
const hedgeMarkers = new Set(["Added by Hedge", "Added by Fleet"]);
const bridgeFiles = new Set(["/app/data/hedge-bridge.mjs", "/app/data/fleet-bridge.mjs"]);

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type Config = Record<string, unknown>;
type GroupEntry = string | ({ name: string } & Record<string, unknown>);
type Group = { id: string; name: string; servers: GroupEntry[] };
type Settings = { bearerKeys?: Array<{ id?: unknown; token?: unknown }> };

export type GatewayResult = { actions: Action[]; findings: Finding[]; failed?: boolean };

export const isUpstreamDeclaration = (target: string) => dirname(target) === upstreamsPrefix && target.endsWith(".json");

export function upstreamNameFromText(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const name = (parsed as { name?: unknown }).name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : undefined;
}

const isRecord = (value: unknown): value is Config => typeof value === "object" && value !== null && !Array.isArray(value);

const isManagedServer = (config: Config) =>
  (typeof config.description === "string" && hedgeMarkers.has(config.description)) ||
  (config.command === "node" && Array.isArray(config.args) && typeof config.args[0] === "string" && bridgeFiles.has(config.args[0]));

const entryName = (entry: GroupEntry) => (typeof entry === "string" ? entry : entry.name);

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
    const name = upstreamNameFromText(text);
    if (!name) unreadable.push(target);
    else names.add(name);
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
  options: { dryRun: boolean; fetch?: FetchFn },
): Promise<GatewayResult> {
  const unique = [...new Set(names)].sort();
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
        }
      }
    } catch (error) {
      result.failed = true;
      result.findings.push(failureFinding("mcp-gateway:group", `Hedge disabled held MCP gateway upstreams (${disabled.join(", ")}) but could not update the ${gatewayGroup} group: ${error instanceof Error ? error.message : String(error)}. Run hedge apply again.`));
    }
  }
  return result;
}

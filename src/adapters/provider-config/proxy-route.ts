import type { Plan, Provider } from "../../pack/types.ts";
import { get, keyPath, overlaps, same, samePath, type Document } from "./fields.ts";

export const proxyUrl = "http://127.0.0.1:8317";
export const keyHelper = 'cat "$HOME/.config/hedge/cli-proxy.key"';
/** What a Mac runs to take the proxy key from its hub over SSH, with no forward from its SSH config reaching the hub. */
export const fetchKeyCommand = (hub: string) => `ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes ${hub} '${keyHelper}' | hedge cli-proxy connect`;
export const codexProvider = "hedge-proxy";
export const haikuModel = "claude-haiku-5-5";
export const keyHelperCommand = ["cli-proxy", "key"];
const macHelper = (agent: string) => `sh "$HOME/.local/bin/hedge" ${[...keyHelperCommand, agent].join(" ")}`;
export const macKeyHelpers = { claude: macHelper("claude"), codex: macHelper("codex") };
const providerTable = (helper: string) => ({ name: "Hedge CLI proxy", base_url: `${proxyUrl}/v1`, wire_api: "responses", auth: { command: "/bin/sh", args: ["-c", helper] } });
export const codexProviderTable = providerTable(keyHelper);
export const macCodexProviderTable = providerTable(macKeyHelpers.codex);

const loopbackHosts = ["127.0.0.1", "localhost"];
export const callerExceptions = "HEDGE_CALLER_NO_PROXY";

const entriesOf = (value: string) => value.split(",").map((entry) => entry.trim()).filter(Boolean);
const withLoopback = (value: string) => (value === "*" ? value : [value, ...loopbackHosts.filter((host) => !entriesOf(value).includes(host))].filter(Boolean).join(","));
const textOf = (value: unknown) => String(value ?? "");

export function loopbackBypass(env: Record<string, unknown>) {
  const [upper, lower] = [textOf(env.NO_PROXY), textOf(env.no_proxy)];
  return { NO_PROXY: upper || !lower ? withLoopback(upper) : undefined, no_proxy: lower ? withLoopback(lower) : undefined };
}

type RouteField = { path: string[]; value: unknown; rides?: true };
type Route = { agent: string; fields: RouteField[]; beside(document: Document, leaving: string[][]): string[][] };

const baseUrl = ["env", "ANTHROPIC_BASE_URL"];
const codexTable = ["model_providers", codexProvider];
const claudeCredentials = [["apiKeyHelper"], ["env", "ANTHROPIC_AUTH_TOKEN"], ["env", "ANTHROPIC_API_KEY"]];
const routeField = (provider: Provider, path: string[], value: unknown) => proxyRoute[provider]?.fields.find((item) => samePath(item.path, path) && same(item.value, value));
export const anchorsRoute = (provider: Provider, path: string[], value: unknown) => {
  const field = routeField(provider, path, value);
  return field !== undefined && !field.rides;
};
export const hedgeRoute = (provider: Provider, path: string[], value: unknown, pack: string | undefined) => {
  const field = routeField(provider, path, value);
  return field !== undefined && (!field.rides || pack === "hub");
};
const leaves = (leaving: string[][], path: string[]) => leaving.some((item) => samePath(item, path));

export const proxyRoute: Partial<Record<Provider, Route>> = {
  claude: {
    agent: "Claude Code",
    fields: [{ path: baseUrl, value: proxyUrl }, { path: ["apiKeyHelper"], value: keyHelper }, { path: ["apiKeyHelper"], value: macKeyHelpers.claude }, { path: ["env", "ANTHROPIC_DEFAULT_HAIKU_MODEL"], value: haikuModel, rides: true }],
    beside: (document, leaving) => (leaves(leaving, baseUrl) ? claudeCredentials.filter((path) => get(document, path) !== undefined) : []),
  },
  codex: {
    agent: "Codex",
    fields: [{ path: ["model_provider"], value: codexProvider }, { path: codexTable, value: codexProviderTable }, { path: codexTable, value: macCodexProviderTable }],
    beside: (document, leaving) => (leaves(leaving, codexTable) && get(document, ["model_provider"]) === codexProvider ? [["model_provider"]] : []),
  },
};

type Entry = Plan["config"][number];

export function wholeRoutes(config: Entry[], dropped: Entry[]): Pick<Plan, "config" | "dropped"> {
  const leaving = Object.entries(proxyRoute).flatMap(([provider, route]) => {
    const onRoute = (entry: Entry) => entry.provider === provider && routeField(provider as Provider, keyPath(entry.key), entry.value) !== undefined;
    const anchors = (entry: Entry) => entry.provider === provider && anchorsRoute(provider as Provider, keyPath(entry.key), entry.value);
    const parts = config.filter((entry) => entry.provider === provider && hedgeRoute(provider as Provider, keyPath(entry.key), entry.value, entry.pack));
    const other = config.find((entry) => entry.provider === provider && !onRoute(entry) && route.fields.some((item) => !item.rides && overlaps(item.path, keyPath(entry.key))));
    const held = (entry: Entry) => config.some((kept) => kept.provider === entry.provider && kept.key === entry.key);
    const gone = dropped.find((entry) => anchors(entry) && !held(entry));
    if (!parts.length || (!other && !gone)) return [];
    const reason = other ? `${other.pack === "profile" ? "your profile" : `the ${other.pack} pack`} sets ${provider}:${other.key}, so Hedge's ${route.agent} proxy route leaves as one unit` : `${provider}:${gone!.key} left the plan, so Hedge's ${route.agent} proxy route leaves as one unit`;
    return parts.map((entry) => ({ entry, reason }));
  });
  return { config: config.filter((entry) => !leaving.some((item) => item.entry === entry)), dropped: leaving.map(({ entry, reason }) => ({ pack: entry.pack, item: `config ${entry.provider}:${entry.key}`, reason })) };
}

const hubOnly: Partial<Record<Provider, Array<{ path: string[]; value?: unknown; name: string }>>> = {
  claude: [
    { path: baseUrl, value: proxyUrl, name: `env.ANTHROPIC_BASE_URL = ${proxyUrl}` },
    { path: ["apiKeyHelper"], value: keyHelper, name: `apiKeyHelper = ${keyHelper}` },
    { path: ["apiKeyHelper"], value: macKeyHelpers.claude, name: `apiKeyHelper = ${macKeyHelpers.claude}` },
  ],
  codex: [
    { path: ["model_provider"], value: codexProvider, name: `model_provider = "${codexProvider}"` },
    { path: codexTable, name: `the ${codexProvider} provider table` },
  ],
};

export function hubOnlySetting(provider: Provider, key: string, value: unknown) {
  const reserved = hubOnly[provider];
  if (!reserved) return undefined;
  const path = keyPath(key);
  return reserved.find((item) => {
    if (path.length > item.path.length) return item.value === undefined && samePath(path.slice(0, item.path.length), item.path);
    if (!samePath(item.path.slice(0, path.length), path)) return false;
    const held = get({ value }, ["value", ...item.path.slice(path.length)]);
    return item.value === undefined ? held !== undefined : same(held, item.value);
  })?.name;
}

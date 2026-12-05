import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parse, stringify } from "smol-toml";
import { balanceCommand, codexCatalogPath, loginExpired, modelRegistryPath, management, managementFile, managementPattern, proxyDir, proxyUrl, readManagementKey, shortId } from "./cli-proxy-balance.ts";
import { requireHubRole } from "./hub-job.ts";
import { quote, readRole } from "./machine.ts";
import { changedFiles, ownedFiles, readIfThere, readOwned, removeUnits, requireInstalled, writeFiles, type Managed } from "./managed.ts";
import { refuseLinks, writePrivateFile, type Fetch } from "../../mcp-gateway/lib/client.ts";
import type { Run } from "../../mcp-gateway/lib/hub.ts";
import { isKeptForBoxes } from "../../../src/hub/names.ts";
import { waitsForPerson } from "../../../src/pack/types.ts";
import { callerExceptions, codexProvider, codexProviderTable, keyHelper, macCodexProviderTable, macKeyHelpers } from "../../../src/adapters/provider-config/proxy-route.ts";
import { refreshCodexCatalog } from "./codex-catalog.ts";
import { must, proxyPort } from "./run.ts";

export { codexProvider, codexProviderTable, keyHelper, proxyPort, proxyUrl };
export type ProxyMode = "plan" | "install" | "doctor" | "accounts" | "usage" | "catalog" | "connect" | "disconnect" | "check" | "key" | "remove" | "left";
export type Release = { version: string; url: string; sha256: string };
export type Panel = { page: Release; plugin: Release; historyDays: number };
export type AiPlan = "claude" | "codex" | "both";
export type ProxyMachine = {
  home: string; env?: Record<string, string | undefined>; uid: number; user: string; plan?: AiPlan; accounts?: number; panel?: Panel; devboxes: string[]; macHub?: string; macMembers?: { hub: string; names: string[] }; release: Release; run: Run; fetch: Fetch;
  now(): number; sleep(ms: number): Promise<void>; readStdin(): Promise<string>; randomKey(): string; print(line: string): void;
};

export const keyPath = (home: string) => join(home, ".config/hedge/cli-proxy.key");
const fleetKeyHelper = 'cat "$HOME/.config/fleet/cli-proxy.key"';
const ownHelper = (helper: unknown) => helper === keyHelper || helper === macKeyHelpers.claude || helper === fleetKeyHelper;
export const panelUrl = `${proxyUrl}/management.html`;
const marker = "# Managed by Hedge CLI proxy.";
const what = "CLI proxy";
const service = "hedge-cli-proxy.service";
const keyPattern = /^([0-9a-f]{64})\n?$/;
const nilServerId = "00000000-0000-0000-0000-000000000000";
const serverIdPattern = /^server:\n  server-id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\n?$/im;
const address = `127.0.0.1:${proxyPort}`;
const answerTries = 20;
const claudeCodeVersion = "2.1.322";

function layout(home: string) {
  const dir = proxyDir(home);
  return { dir, binary: join(dir, "cli-proxy-api"), config: join(dir, "config.yaml"), auth: join(dir, "auth"), management: managementFile(home), unit: join(home, ".config/systemd/user", service), key: keyPath(home), restart: join(dir, "restart-pending"),
    page: join(dir, "static/management.html"), plugins: join(dir, "plugins"), shadow: join(dir, "plugins/.shadow"), plugin: join(dir, "plugins/quota-ledger.so"), ledger: join(dir, "quota-ledger/samples.jsonl"), catalog: codexCatalogPath(home), registry: modelRegistryPath(home) };
}
type Layout = ReturnType<typeof layout>;
const loginCommand = (paths: Layout, agent: Agent) => `${paths.binary} -config ${paths.config} -${agent}-login -no-browser`;
const pooled = (plan: AiPlan | undefined): Agent => (plan === "codex" ? "codex" : "claude");
const subscription = { claude: "Claude", codex: "Codex" };
const subscriptions = (count: number, agent: Agent) => `${count} ${subscription[agent]} subscription${count === 1 ? "" : "s"}`;

function panelLines(paths: Layout, panel: Panel | undefined) {
  if (!panel) return { control: ["  disable-control-panel: true"], plugins: [], unit: [] };
  if (!Number.isInteger(panel.historyDays) || panel.historyDays < 1) throw new Error(`hub.proxyHistoryDays must be a whole number of days, 1 or more: ${panel.historyDays}`);
  return {
    control: ["  disable-control-panel: false", "  disable-auto-update-panel: true"],
    plugins: ["plugins:", "  enabled: true", `  dir: "${paths.plugins}"`, "  configs:", "    quota-ledger:", "      enabled: true", `      path: "${paths.ledger}"`, `      retention-days: ${panel.historyDays}`],
    unit: [`Environment=MANAGEMENT_STATIC_PATH=${paths.page}`],
  };
}

function wanted(paths: Layout, key: string, panel: Panel | undefined, serverId: string): Managed[] {
  if (/["%\s\\]/.test(paths.dir)) throw new Error(`Move your home to a path without spaces, quotes, % or backslashes: ${paths.dir}`);
  const shown = panelLines(paths, panel);
  const config = [
    marker, `host: "127.0.0.1"`, `port: ${proxyPort}`, "tls:", "  enable: false", "remote-management:", "  allow-remote: false", `  secret-key: ""`, ...shown.control,
    `auth-dir: "${paths.auth}"`, "api-keys:", `  - "${key}"`, "debug: false", "commercial-mode: true", "logging-to-file: false", "usage-statistics-enabled: true", "redis-usage-queue-retention-seconds: 3600", "request-retry: 3",
    "quota-exceeded:", "  switch-project: true", "  switch-preview-model: true", "routing:", `  strategy: "fill-first"`, "  session-affinity: true", `  session-affinity-ttl: "1h"`,
    "claude-header-defaults:", `  user-agent: "claude-cli/${claudeCodeVersion} (external, cli)"`, "models:", `  codex-catalog: "${paths.catalog}"`, `  catalog: "${paths.registry}"`, ...shown.plugins,
    "server:", `  server-id: ${serverId}`, "",
  ].join("\n");
  const unit = [
    marker, "[Unit]", "Description=Hedge CLI proxy for your own subscriptions", "After=network-online.target", "Wants=network-online.target", "", "[Service]",
    `EnvironmentFile=${paths.management}`, ...shown.unit, `ExecStart=${paths.binary} -config ${paths.config}`, `WorkingDirectory=${paths.dir}`, "UMask=0077", "Restart=on-failure", "RestartSec=5", "NoNewPrivileges=true",
    "", "[Install]", "WantedBy=default.target", "",
  ].join("\n");
  return [{ path: paths.config, content: config }, { path: paths.unit, content: unit }];
}

async function readServerId(home: string, path: string): Promise<string | undefined> {
  const existing = await readOwned(home, path, marker, what);
  const id = existing ? serverIdPattern.exec(existing)?.[1]?.toLowerCase() : undefined;
  return id && id !== nilServerId ? id : undefined;
}

async function readSecret(home: string, path: string, pattern: RegExp): Promise<string | undefined> {
  await refuseLinks(home, path, `${what} path`);
  const text = await readIfThere(path);
  if (text === undefined) return undefined;
  const value = pattern.exec(text)?.[1];
  if (!value) throw new Error(`Keep unmanaged ${what} file: ${path}`);
  return value;
}

async function savedKey(home: string): Promise<string | undefined> {
  await refuseLinks(home, keyPath(home), `${what} path`);
  return keyPattern.exec((await readIfThere(keyPath(home))) ?? "")?.[1];
}

async function binaryReady(machine: ProxyMachine, paths: Layout): Promise<boolean> {
  if (!existsSync(paths.binary)) return false;
  const help = await machine.run([paths.binary, "--help"]);
  return `${help.stdout}${help.stderr}`.includes(`CLIProxyAPI Version: ${machine.release.version}`);
}

const sha256 = async (path: string) => new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");

async function download(machine: ProxyMachine, release: Release, place: (file: string, folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "hedge-cli-proxy-"));
  try {
    const file = join(folder, "download");
    await must(machine.run, ["curl", "-fsSL", release.url, "-o", file]);
    if ((await sha256(file)) !== release.sha256) throw new Error(`Checksum mismatch for ${release.url}.`);
    await place(file, folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function ensureBinary(machine: ProxyMachine, paths: Layout): Promise<void> {
  if (await binaryReady(machine, paths)) return;
  await writePrivateFile(paths.restart, "\n");
  await download(machine, machine.release, async (archive, folder) => {
    await must(machine.run, ["tar", "-xzf", archive, "-C", folder]);
    await must(machine.run, ["install", "-m", "0755", join(folder, "cli-proxy-api"), paths.binary]);
  });
}

const assetReady = async (path: string, release: Release) => existsSync(path) && (await sha256(path)) === release.sha256;

async function ensureAsset(machine: ProxyMachine, release: Release, path: string, restart?: string): Promise<void> {
  if (await assetReady(path, release)) return;
  if (restart) await writePrivateFile(restart, "\n");
  await download(machine, release, async (file) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      await copyFile(file, temp);
      await chmod(temp, 0o600);
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
  });
}

async function ensurePanel(machine: ProxyMachine, paths: Layout, panel: Panel): Promise<void> {
  await ensureAsset(machine, panel.page, paths.page);
  await ensureAsset(machine, panel.plugin, paths.plugin, paths.restart);
}

const quotaShadowFile = /^cliproxy-plugin-quota-ledger(?:-reload-\d+-\d+)?-([0-9a-f]{32})\.so$/;
const quotaShadowTemp = /^\.cliproxy-plugin-pid-\d+-quota-ledger(?:-reload-\d+-\d+)?-[^/]+\.so$/;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

async function statIfThere(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function sha256IfThere(path: string): Promise<string | undefined> {
  try { return await sha256(path); }
  catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function shadowMatchesPin(path: string, file: string, panel: Panel): Promise<boolean | "missing"> {
  const match = quotaShadowFile.exec(file);
  if (!match || match[1] !== panel.plugin.sha256.slice(0, 32)) return false;
  const digest = await sha256IfThere(path);
  return digest === undefined ? "missing" : digest === panel.plugin.sha256;
}

async function vanishedTempShadow(path: string, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(50);
    const stat = await statIfThere(path);
    if (!stat) return true;
    if (!stat.isFile()) return false;
  }
  return false;
}

async function walkPlugins(dir: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if (isMissing(error)) return [];
    throw new Error(`Could not inspect ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walkPlugins(path)));
    else found.push(path);
  }
  return found;
}

async function staleQuotaShadows(paths: Layout, panel: Panel | undefined): Promise<string[]> {
  const dirStat = await statIfThere(paths.shadow);
  if (!dirStat || !dirStat.isDirectory()) return [];
  let entries: string[];
  try { entries = await readdir(paths.shadow); }
  catch (error) {
    if (isMissing(error)) return [];
    throw new Error(`Could not inspect ${paths.shadow}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const found: string[] = [];
  for (const file of entries.sort()) {
    if (!quotaShadowFile.test(file)) continue;
    const path = join(paths.shadow, file);
    const stat = await statIfThere(path);
    if (!stat || !stat.isFile()) continue;
    if (!panel) { found.push(path); continue; }
    const match = await shadowMatchesPin(path, file, panel);
    if (match === false) found.push(path);
  }
  return found;
}

async function pruneQuotaShadows(paths: Layout, panel: Panel | undefined): Promise<boolean> {
  const stale = await staleQuotaShadows(paths, panel);
  for (const path of stale) await rm(path, { force: true });
  if (!panel) await rmdir(paths.shadow).catch(() => undefined);
  return stale.length > 0;
}

// Runs only after the proxy restarted with the control panel off: while the panel is on,
// CLIProxyAPI downloads a missing management.html itself, unpinned and unchecked.
async function closePanel(machine: ProxyMachine, paths: Layout): Promise<void> {
  for (const path of [paths.page, paths.plugin]) await rm(path, { force: true });
  await pruneQuotaShadows(paths, undefined);
  const others = await foreignPlugins(paths, undefined, machine.sleep);
  if (others.length) machine.print(`Kept plugins Hedge did not install: ${others.join(", ")}. Remove them: hedge cli-proxy doctor fails while they are there.`);
}

async function foreignPlugins(paths: Layout, panel: Panel | undefined, sleep: (ms: number) => Promise<void>): Promise<string[]> {
  for (let pass = 0; pass < 2; pass++) {
    const shadowLinked = lstatSync(paths.shadow, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    const found: string[] = [];
    let waited = false;
    for (const path of (await walkPlugins(paths.plugins)).sort()) {
      if (path === paths.plugin || !path.toLowerCase().endsWith(".so")) continue;
      const stat = await statIfThere(path);
      if (!stat || stat.isDirectory()) continue;
      if (!shadowLinked && stat.isFile() && dirname(path) === paths.shadow) {
        const file = basename(path);
        if (panel) {
          const match = await shadowMatchesPin(path, file, panel);
          if (match === true || match === "missing") continue;
          if (pass === 0 && quotaShadowTemp.test(file) && (await vanishedTempShadow(path, sleep))) {
            waited = true;
            continue;
          }
        } else if (quotaShadowFile.test(file)) {
          continue;
        }
      }
      found.push(path);
    }
    if (!waited || found.length) return found;
  }
  return [];
}

async function refuseLinkedLayout(home: string, paths: Layout): Promise<void> {
  for (const path of [paths.auth, paths.binary, paths.config, paths.management, paths.restart, paths.unit, paths.key, paths.page, paths.plugin, paths.shadow, paths.ledger, paths.catalog, paths.registry]) await refuseLinks(home, path, `${what} path`);
}

async function install(machine: ProxyMachine, paths: Layout): Promise<void> {
  await refuseLinkedLayout(machine.home, paths);
  const savedClient = await readSecret(machine.home, paths.key, keyPattern);
  const savedManagement = await readSecret(machine.home, paths.management, managementPattern);
  const key = savedClient ?? machine.randomKey();
  const managementKey = savedManagement ?? machine.randomKey();
  const serverId = (await readServerId(machine.home, paths.config)) ?? randomUUID();
  const changed = await changedFiles(machine.home, wanted(paths, key, machine.panel, serverId), marker, what);
  for (const dir of [paths.dir, paths.auth, dirname(paths.key)]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
  if (changed.length || !savedManagement) await writePrivateFile(paths.restart, "\n");
  await ensureBinary(machine, paths);
  if (machine.panel) {
    await ensurePanel(machine, paths, machine.panel);
    if (await pruneQuotaShadows(paths, machine.panel)) await writePrivateFile(paths.restart, "\n");
  }
  if (!savedClient) await writePrivateFile(paths.key, `${key}\n`);
  if (!savedManagement) await writePrivateFile(paths.management, `MANAGEMENT_PASSWORD=${managementKey}\n`);
  await writeCatalog(machine, paths, false);
  await writeFiles(changed);
  await must(machine.run, ["sudo", "-n", "loginctl", "enable-linger", machine.user]);
  const systemctl = (...args: string[]) => must(machine.run, ["systemctl", "--user", ...args]);
  await systemctl("daemon-reload");
  if ((await readIfThere(paths.restart)) !== undefined) await systemctl("restart", service);
  await rm(paths.restart, { force: true });
  await systemctl("enable", "--now", service);
  if (!machine.panel) await closePanel(machine, paths);
}

async function writeCatalog(machine: ProxyMachine, paths: Layout, force: boolean): Promise<void> {
  await refreshCodexCatalog({ path: paths.catalog, registryPath: paths.registry, fetch: machine.fetch, now: machine.now, log: machine.print, force });
  if (!existsSync(paths.catalog)) machine.print(`CLI proxy: Warning: Hedge could not write ${paths.catalog}, so Codex does not offer the ultrafast tier. hedge cli-proxy-balance tries again every 5 minutes.`);
  if (!existsSync(paths.registry)) machine.print(`CLI proxy: Warning: Hedge could not write ${paths.registry}, so the proxy does not route the models upstream does not list yet. hedge cli-proxy-balance tries again every 5 minutes.`);
}

async function catalog(machine: ProxyMachine, paths: Layout): Promise<number> {
  for (const path of [paths.catalog, paths.registry]) await refuseLinks(machine.home, path, `${what} path`);
  await writeCatalog(machine, paths, true);
  return existsSync(paths.catalog) && existsSync(paths.registry) ? 0 : 1;
}

async function doctor(machine: ProxyMachine, paths: Layout): Promise<void> {
  await refuseLinkedLayout(machine.home, paths);
  const key = await readSecret(machine.home, paths.key, keyPattern);
  if (!key) throw new Error(`${paths.key} holds no proxy key. Run hedge cli-proxy install.`);
  const managementKey = await readManagementKey(machine.home);
  const serverId = (await readServerId(machine.home, paths.config)) ?? randomUUID();
  await requireInstalled(machine.home, wanted(paths, key, machine.panel, serverId), marker, what, "hedge cli-proxy install");
  if (!(await binaryReady(machine, paths))) throw new Error(`CLIProxyAPI ${machine.release.version} is not installed. Run hedge cli-proxy install.`);
  for (const check of ["is-enabled", "is-active"]) await must(machine.run, ["systemctl", "--user", check, "--quiet", service]);
  const listeners = async () => (await must(machine.run, ["ss", "-H", "-ltn", `sport = :${proxyPort}`])).trim().split("\n").filter(Boolean).map((line) => line.split(/\s+/)[3]);
  for (let attempt = 0; attempt < 50 && !(await listeners()).includes(address); attempt++) await machine.sleep(100);
  const bound = await listeners();
  if (!bound.includes(address) || bound.some((local) => local !== address)) throw new Error(`The CLI proxy must listen on loopback only, at ${address}.`);
  const danger = await unsafe(machine, paths);
  if (danger) throw new Error(danger);
  await panelDoctor(machine, paths, managementKey);
  const strategy = ((await management(machine.fetch, managementKey, "routing/strategy")) as { strategy?: string }).strategy;
  if (strategy !== "fill-first") throw new Error(`The proxy routes with ${strategy ?? "no strategy"}, not fill-first. Run hedge cli-proxy-balance to restore it.`);
  const { agent, count, short, expired, enabled } = await pool(machine, paths, managementKey);
  const models = await listModels(machine.fetch, key);
  const pooledAgents: Agent[] = machine.plan === "both" ? ["claude", "codex"] : [agent];
  const reason = typeof models === "string" ? models : pooledAgents.map((provider) => (enabled(provider) ? unserved(models, provider) : undefined)).find(Boolean);
  if (reason) throw new Error(reason);
  const beside = machine.plan === "both" ? ` and ${subscriptions(enabled("codex"), "codex")}` : "";
  const balancer = machine.plan === "codex" || machine.plan === "both" ? "puts the one whose quota resets first on top, with paid Codex plans ahead of free ones" : "puts the one whose weekly quota resets first on top";
  machine.print(`CLI proxy: CLIProxyAPI ${machine.release.version} runs at ${proxyUrl}, loopback only, with ${count} of your own ${subscription[agent]} subscriptions${beside}. Every 5 minutes the balancer ${balancer}.`);
  if (short) machine.print(`CLI proxy: To do: ${short}`);
  for (const file of expired) {
    const provider = file.provider as Agent;
    machine.print(`CLI proxy: Warning: the ${subscription[provider]} subscription ${shortId(file)} cannot refresh its login, so the proxy cannot use it and the balancer cannot read its usage. Sign it in again with: ${loginCommand(paths, provider)}. Or disable it in the management panel.`);
  }
  if (!existsSync(paths.catalog)) machine.print(`CLI proxy: Warning: ${paths.catalog} is missing, so Codex does not offer the ultrafast tier. Run hedge cli-proxy catalog.`);
  if (!existsSync(paths.registry)) machine.print(`CLI proxy: Warning: ${paths.registry} is missing, so the proxy does not route the models upstream does not list yet. Run hedge cli-proxy catalog.`);
  if (machine.panel) machine.print(`Open the management panel at ${panelUrl} on the hub, or on a devbox through its tunnel, and sign in with the MANAGEMENT_PASSWORD in ${paths.management}.`);
  for (const devbox of machine.devboxes.filter((name) => !isKeptForBoxes(name))) machine.print(`Connect ${devbox}: ssh ${devbox} ${quote('sh "$HOME/.local/share/hedge/engine/hedge" cli-proxy connect && sh "$HOME/.local/share/hedge/engine/hedge" apply')} < ~/.config/hedge/cli-proxy.key`);
  for (const mac of machine.macMembers?.names ?? []) machine.print(`Connect ${mac}: on that Mac, run ${fetchKey(machine.macMembers!.hub)}`);
}

async function pool(machine: ProxyMachine, paths: Layout, managementKey: string) {
  const files = ((await management(machine.fetch, managementKey, "auth-files")) as { files?: Array<AuthFile | null> } | null)?.files;
  if (!Array.isArray(files) || !files.every((file): file is AuthFile => typeof file?.provider === "string")) throw new Error("The proxy answers with a list of subscriptions that Hedge cannot read.");
  const expired = files.filter((file) => (file.provider === "claude" || file.provider === "codex") && !file.disabled && loginExpired(file));
  const enabled = (agent: Agent) => files.filter((file) => file.provider === agent && !file.disabled && !expired.includes(file)).length;
  const agent = pooled(machine.plan);
  const count = enabled(agent);
  const floor = machine.accounts ?? 2;
  const lapsed = expired.filter((file) => file.provider === agent).length;
  const meanwhile = count ? "" : ` Until the proxy holds one, ${agent === "claude" ? "Claude Code" : "Codex"} keeps its own sign-in on each machine.`;
  const short = count < floor ? `Add at least ${floor} of your own ${subscription[agent]} subscriptions that work to the proxy; found ${count}${lapsed ? `, and ${lapsed} whose login expired, which you can sign in again` : ""}.${meanwhile} Run on the hub, once for each subscription: ${loginCommand(paths, agent)}` : undefined;
  return { agent, count, floor, short, expired, enabled };
}

async function accounts(machine: ProxyMachine, paths: Layout): Promise<number> {
  await refuseLinkedLayout(machine.home, paths);
  const { agent, count, floor, short } = await pool(machine, paths, await readManagementKey(machine.home));
  machine.print(short ? `CLI proxy: To do: ${short}` : `CLI proxy: ${subscriptions(count, agent)} of yours work, and hub.proxyAccounts asks for ${floor}.`);
  return short ? waitsForPerson : 0;
}

const formatList = (items: string[]) => (items.length <= 2 ? items.join(" and ") : items.join(", "));

async function unsafe(machine: ProxyMachine, paths: Layout): Promise<string | undefined> {
  const linked = [paths.page, paths.plugins, paths.plugin, paths.shadow].filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink());
  if (linked.length) return `${formatList(linked)} ${linked.length === 1 ? "is a link" : "are links"}, which Hedge does not follow or replace. Remove ${linked.length === 1 ? "it" : "them"}, then run hedge cli-proxy install.`;
  let others: string[];
  let leftovers: string[] = [];
  try {
    others = await foreignPlugins(paths, machine.panel, machine.sleep);
    if (!machine.panel) leftovers = await staleQuotaShadows(paths, undefined);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (others.length) return `Remove the plugins Hedge did not install: ${others.join(", ")}. While the Proxy panel is on, anyone with the management key can install plugins from CLIProxyAPI's plugin store, and the proxy runs them on the hub.`;
  if (!machine.panel) {
    const left = [...[paths.page, paths.plugin].filter((path) => lstatSync(path, { throwIfNoEntry: false })), ...leftovers];
    return left.length ? `The Proxy panel is off, but ${formatList(left)} ${left.length === 1 ? "is" : "are"} still there, so the proxy may still serve or run ${left.length === 1 ? "it" : "them"}. Run hedge cli-proxy install.` : undefined;
  }
  for (const [path, release, name] of [[paths.page, machine.panel.page, "management panel"], [paths.plugin, machine.panel.plugin, "quota-ledger plugin"]] as const) {
    if (!existsSync(path)) return `${path} is missing. Run hedge cli-proxy install.`;
    if (!(await assetReady(path, release))) return `${path} does not match the pinned ${name} ${release.version}. It may have come from an unpinned source, such as CLIProxyAPI's own panel download. Run hedge cli-proxy install.`;
  }
}

async function panelDoctor(machine: ProxyMachine, paths: Layout, managementKey: string): Promise<void> {
  const page = await machine.fetch(panelUrl, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  await page?.body?.cancel();
  if (!machine.panel) {
    if (page?.ok) throw new Error(`The management panel answers at ${panelUrl}, but the Proxy panel workflow is off. Run hedge cli-proxy install.`);
    return;
  }
  if (!page?.ok) throw new Error(`The management panel does not load at ${panelUrl}. Run hedge cli-proxy install.`);
  await management(machine.fetch, managementKey, `quota-ledger/samples?since=${machine.now()}`).catch(() => {
    throw new Error("The quota-ledger plugin does not answer, so the panel has no quota history. Run hedge cli-proxy install.");
  });
}

type AuthFile = { name?: string; auth_index?: string; provider?: string; disabled?: boolean; unavailable?: boolean; status?: string; status_message?: string };

const silent = `The proxy at ${proxyUrl} does not answer.`;

async function listModels(fetch: Fetch, key: string, timeoutMs = 5000): Promise<string[] | string> {
  const response = await fetch(`${proxyUrl}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
  if (!response) return silent;
  if (!response.ok) return `The proxy at ${proxyUrl} refuses this machine's key (HTTP ${response.status}).`;
  const body = (await response.json().catch(() => undefined)) as { data?: unknown } | undefined;
  const ids = Array.isArray(body?.data) ? (body.data as Array<{ id?: unknown } | null>).map((model) => model?.id) : undefined;
  if (!ids?.every((id): id is string => typeof id === "string" && id.length > 0)) return `The proxy at ${proxyUrl} answers without a model list.`;
  return ids;
}

const servedModel = { claude: (id: string) => id.includes("claude"), codex: (id: string) => id.startsWith("gpt-") };
const missingModel = {
  claude: `The proxy at ${proxyUrl} lists no Claude model. On the hub, run hedge cli-proxy doctor.`,
  codex: `The proxy at ${proxyUrl} lists no Codex model. Add one of your own Codex subscriptions to the hub's proxy.`,
};

function unserved(models: string[] | string, provider: "claude" | "codex"): string | undefined {
  if (typeof models === "string") return models;
  return models.some(servedModel[provider]) ? undefined : missingModel[provider];
}

async function answering(machine: ProxyMachine, key: string): Promise<string[] | string> {
  let models = await listModels(machine.fetch, key);
  for (let attempt = 1; attempt < answerTries && models === silent; attempt++) {
    await machine.sleep(1000);
    models = await listModels(machine.fetch, key);
  }
  return models;
}

type Settings = Record<string, unknown> & { env?: Record<string, unknown> };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

async function readClaude(home: string) {
  const path = join(home, ".claude/settings.json");
  await refuseLinks(home, path, "Claude settings path");
  const text = await readIfThere(path);
  const settings = text === undefined ? {} : (JSON.parse(text) as Settings);
  if (!isObject(settings) || (settings.env !== undefined && !isObject(settings.env))) throw new Error(`${path} is not a Claude settings object. Fix it, then run this again.`);
  return { path, text, settings };
}

async function leaveClaude(home: string): Promise<void> {
  const { path, text, settings } = await readClaude(home);
  if (text === undefined) return;
  const before = JSON.stringify(settings);
  const env = settings.env ?? {};
  if (env.ANTHROPIC_BASE_URL === proxyUrl) delete env.ANTHROPIC_BASE_URL;
  if (settings.env && !Object.keys(env).length) delete settings.env;
  if (ownHelper(settings.apiKeyHelper)) delete settings.apiKeyHelper;
  if (JSON.stringify(settings) !== before) await replaceUnchanged(path, text, `${JSON.stringify(settings, null, 2)}\n`);
}

async function replaceUnchanged(path: string, before: string | undefined, after: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const partial = `${path}.${randomUUID()}.partial`;
  await writeFile(partial, after, { mode: 0o600, flag: "wx" });
  try {
    if ((existsSync(path) ? readFileSync(path, "utf8") : undefined) !== before) throw new Error(`${path} changed while Hedge wrote it. Run this again.`);
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

const codexUrl = codexProviderTable.base_url;
const hedgeTables = [codexProviderTable, macCodexProviderTable];
const fleetProvider = "fleet-proxy";
const fleetProviderTable = { name: "Fleet CLI proxy", base_url: codexUrl, wire_api: "responses", auth: { command: "/bin/sh", args: ["-c", fleetKeyHelper] } };

function withoutFleetProvider(config: Record<string, unknown>): boolean {
  const providers = config.model_providers as Record<string, unknown> | undefined;
  if (!Bun.deepEquals(providers?.[fleetProvider], fleetProviderTable)) return false;
  delete providers![fleetProvider];
  if (!Object.keys(providers!).length) delete config.model_providers;
  if (config.model_provider !== fleetProvider) return false;
  delete config.model_provider;
  return true;
}

async function readCodex(home: string) {
  const path = join(home, ".codex/config.toml");
  await refuseLinks(home, path, "Codex config path");
  const text = await readIfThere(path);
  let config: unknown = {};
  try { if (text !== undefined) config = parse(text); }
  catch { config = undefined; }
  if (!isObject(config) || (config.model_providers !== undefined && !isObject(config.model_providers))) throw new Error(`${path} is not a Codex config. Fix it, then run this again.`);
  const selected = config.model_provider;
  const fleetRouted = withoutFleetProvider(config);
  const providers = config.model_providers as Record<string, unknown> | undefined;
  const table = providers?.[codexProvider];
  const url = isObject(table) ? table.base_url : undefined;
  const routed = config.model_provider === codexProvider && (url === undefined || url === codexUrl);
  return { path, text, config, selected, providers, routed: routed || fleetRouted, untouched: hedgeTables.some((own) => Bun.deepEquals(table, own)) };
}

const readableCodex = (home: string) => readCodex(home).catch(() => undefined);

async function sendCodexHome(home: string): Promise<boolean> {
  const read = await readableCodex(home);
  if (!read) return false;
  const { path, text, config, providers, routed, untouched } = read;
  if (routed && config.model_provider === codexProvider) delete config.model_provider;
  if (untouched) delete providers![codexProvider];
  if (providers && !Object.keys(providers).length) delete config.model_providers;
  if (routed || untouched) await replaceUnchanged(path, text, Object.keys(config).length ? `${stringify(config)}\n` : "");
  return routed;
}

export type Agent = "claude" | "codex";

const applyWaits = (name: string) => `hedge apply keeps ${name} on its own sign-in until the proxy serves it.`;
const applyKeeps = (name: string) => `${name} has Hedge's whole proxy route, so the check passes and hedge apply keeps it on the proxy until it answers.`;
export const wholeRoute = {
  claude: async (home: string) => readClaude(home).then(({ settings }) => settings.env?.ANTHROPIC_BASE_URL === proxyUrl && settings.apiKeyHelper === keyHelper).catch(() => false),
  codex: async (home: string) => readableCodex(home).then((read) => (read?.config.model_provider === codexProvider && read.untouched ? read.providers![codexProvider] : undefined)),
};

const fetchKey = (hub: string) => `ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes ${hub} ${quote('cat "$HOME/.config/hedge/cli-proxy.key"')} | hedge cli-proxy connect`;
const macNoKey = (hub: string) => `This Mac has no proxy key from the hub yet. Fetch it over SSH with: ${fetchKey(hub)}`;
const macSilent = (hub: string) => `Nothing answers at ${proxyUrl}, where this Mac's hub tunnel forwards the hub's model proxy. Run hedge hub-tunnel doctor here, and hedge cli-proxy doctor on ${hub}.`;
const macOnly = (name: string, reason: string) => `${name} on this Mac uses only the hub's model proxy and stops: ${reason}`;
const macRefused = (hub: string, refusal: string) => `${refusal} Fetch the hub's current key over SSH with: ${fetchKey(hub)}`;
const macReason = (hub: string, reason: string) => (reason === silent ? macSilent(hub) : /refuses this machine's key \(HTTP 40[13]\)/.test(reason) ? macRefused(hub, reason) : /\(HTTP \d+\)\.$| without a model list\.$/.test(reason) ? `${reason} Run hedge cli-proxy doctor on ${hub}.` : reason);
const keyWaitMs = 3000;
type Routed = "routed" | "missing" | "elsewhere" | "unreadable";
const routeState = (held: boolean, empty: boolean): Routed => (held ? "routed" : empty ? "missing" : "elsewhere");
const macRouted: Record<Agent, (home: string) => Promise<Routed>> = {
  claude: async (home) => readClaude(home).then(({ settings }) => routeState(settings.env?.ANTHROPIC_BASE_URL === proxyUrl && settings.apiKeyHelper === macKeyHelpers.claude, settings.env?.ANTHROPIC_BASE_URL === undefined && settings.apiKeyHelper === undefined), (): Routed => "unreadable"),
  codex: async (home) => readCodex(home).then(({ config, selected, providers }) => routeState(config.model_provider === codexProvider && Bun.deepEquals(providers?.[codexProvider], macCodexProviderTable), selected === undefined && providers?.[codexProvider] === undefined), (): Routed => "unreadable"),
};
const settingsFile = { claude: "~/.claude/settings.json", codex: "~/.codex/config.toml" };
const notRouted: Record<Exclude<Routed, "routed">, (agent: Agent) => string> = {
  missing: (agent) => `its settings in ${settingsFile[agent]} do not hold Hedge's route yet. Run hedge apply.`,
  unreadable: (agent) => `Hedge cannot read ${settingsFile[agent]}. Fix it, then run hedge apply.`,
  elsewhere: (agent) => `its settings in ${settingsFile[agent]} name another route, which Hedge keeps because you set it. Remove that override from your profile, or run hedge apply --adopt ${settingsFile[agent].slice(2)} to let Hedge set the route.`,
};
const launcherPath = ".local/bin/hedge";
const asAgentRuns = async (home: string, agent: Agent) => (agent === "claude" ? Object.entries((await readClaude(home)).settings.env ?? {}).filter(([name]) => /^[A-Za-z_]\w*$/.test(name)).map(([name, value]) => `${name}=${String(value)}`) : []);
const launcherGivesKey = async (machine: ProxyMachine, agent: Agent, key: string) => {
  const launcher = join(machine.home, launcherPath);
  const own = (await readIfThere(launcher).catch(() => undefined))?.startsWith("#!/bin/sh\n# Hedge\n") === true;
  if (!own) return false;
  const ran = await machine.run(["env", ...(await asAgentRuns(machine.home, agent)), "sh", launcher, "cli-proxy", "key", agent]);
  return ran.code === 0 && ran.stdout.trim() === key;
};
const brokenLauncher = `the key command runs ~/${launcherPath}, which does not hand over this Mac's key. Move any other program there away, then run get.sh again.`;

type Env = Record<string, string | undefined>;
const providerSwitches = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY"];
const claudeCredentials = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_UNIX_SOCKET"];
const switchedOn = (value: unknown) => ["1", "true", "yes", "on"].includes(String(value).toLowerCase().trim());
const given = (value: unknown) => value !== undefined && value !== null && String(value) !== "";
const fromHedge = "the environment Hedge runs in";

function setIn(settingsEnv: Record<string, unknown>, env: Env, names: string[], on: (value: unknown) => boolean): string[] {
  return names.flatMap((name) => {
    if (Object.hasOwn(settingsEnv, name)) return on(settingsEnv[name]) ? [`${name} in ${settingsFile.claude}`] : [];
    return on(env[name]) ? [`${name} in ${fromHedge}`] : [];
  });
}

const loopbackProxies = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const bypassLists = ["NO_PROXY", "no_proxy"];
const exceptionsOf = (env: Env): Env => {
  try {
    const caller = JSON.parse(env[callerExceptions] ?? "") as unknown;
    return isObject(caller) ? Object.fromEntries(bypassLists.map((name) => [name, typeof caller[name] === "string" ? caller[name] : undefined])) : env;
  } catch {
    return env;
  }
};
const bypassesLoopback = (env: Env) => {
  const exceptions = exceptionsOf(env);
  const lists = bypassLists.filter((name) => exceptions[name] !== undefined).map((name) => exceptions[name]!.split(",").map((entry) => entry.trim()));
  return lists.length > 0 && lists.every((list) => list.includes("127.0.0.1"));
};
const proxiedLoopback = (env: Env, where: string) => (bypassesLoopback(env) ? [] : loopbackProxies.filter((name) => given(env[name])).map((name) => `${name} in ${where}`));

const configDirs = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };
const movedConfig = (agent: Agent, env: Env) => (env[configDirs[agent]] === undefined ? undefined : `${agentNames[agent]} on this Mac does not use the hub's model proxy: ${configDirs[agent]} in ${fromHedge} moves its settings away from ${settingsFile[agent]}, where Hedge sets the route. Unset ${configDirs[agent]}, then run hedge cli-proxy check.`);
const listed = (names: string[]) => names.join(" and ");
const pastTheProxy = (switches: string[]) => `Claude Code on this Mac does not use the hub's model proxy: ${listed(switches)} ${switches.length > 1 ? "send it to another provider. Remove those switches" : "sends it to another provider. Remove that switch"}, then run hedge cli-proxy check.`;
const ownCredential = (names: string[]) => `Claude Code on this Mac does not use the hub's model proxy and its key alone: ${listed(names)} ${names.length > 1 ? "come" : "comes"} first. Remove ${names.length > 1 ? "them" : "it"}, then run hedge cli-proxy check.`;
const throughProxy = (name: string, names: string[]) => `${name} on this Mac would send the hub's key through another proxy: ${listed(names)} ${names.length > 1 ? "cover" : "covers"} 127.0.0.1. Add 127.0.0.1 to NO_PROXY and no_proxy, then run hedge cli-proxy check.`;

const callerEnv = (env: Env): Env => ({ ...env, ...exceptionsOf(env), [callerExceptions]: undefined });
const claudeEnv = (settingsEnv: Record<string, unknown>, env: Env): Env => ({ ...callerEnv(env), ...Object.fromEntries(Object.entries(settingsEnv).map(([name, value]) => [name, String(value)])) });

async function claudeOverrides(home: string, env: Env) {
  const settingsEnv = (await readClaude(home)).settings.env ?? {};
  return { switches: setIn(settingsEnv, env, providerSwitches, switchedOn), credentials: setIn(settingsEnv, env, claudeCredentials, given), proxies: proxiedLoopback(claudeEnv(settingsEnv, env), `${settingsFile.claude} or ${fromHedge}`) };
}

async function overridden(machine: ProxyMachine, agent: Agent): Promise<string | undefined> {
  const env = machine.env ?? {};
  const moved = movedConfig(agent, env);
  if (moved) return moved;
  if (agent === "codex") return proxiedLoopback(env, fromHedge).length ? throughProxy("Codex", proxiedLoopback(env, fromHedge)) : undefined;
  const { switches, credentials, proxies } = await claudeOverrides(machine.home, env);
  return switches.length ? pastTheProxy(switches) : credentials.length ? ownCredential(credentials) : proxies.length ? throughProxy("Claude Code", proxies) : undefined;
}

const callsKeyCommand = (command: unknown) => /\bcli-proxy\s+key\b/.test(String(command ?? "").replace(/\\\n/g, "").replace(/['"\\]/g, ""));
const authCommand = (table: unknown) => (isObject(table) && isObject(table.auth) ? [table.auth.command, ...(Array.isArray(table.auth.args) ? table.auth.args : [])].map(String).join(" ") : "");
const pastProxy = (file: string) => `its settings in ${file} send the hub's key past the hub's model proxy. Remove that override from your profile, or run hedge apply --adopt ${file.slice(2)} to let Hedge set the route.`;

async function keyRefusal(home: string, env: Env, agent: Agent): Promise<string | undefined> {
  if (env[configDirs[agent]] !== undefined) return `${configDirs[agent]} in the agent's environment moves its settings away from ${settingsFile[agent]}, where Hedge sets the route. Unset it.`;
  const claude = await readClaude(home).catch(() => undefined);
  const codex = await readCodex(home).catch(() => undefined);
  if (!(agent === "claude" ? claude : codex)) return `Hedge cannot read ${settingsFile[agent]}. Fix it, then run hedge apply.`;
  const claudeBases = [...(agent === "claude" ? [env.ANTHROPIC_BASE_URL] : []), claude?.settings.env?.ANTHROPIC_BASE_URL].filter((base) => base !== undefined);
  if ((agent === "claude" || callsKeyCommand(claude?.settings.apiKeyHelper)) && (!claudeBases.length || claudeBases.some((base) => base !== proxyUrl))) return pastProxy(settingsFile.claude);
  if (Object.values(codex?.providers ?? {}).some((table) => callsKeyCommand(authCommand(table)) && isObject(table) && table.base_url !== `${proxyUrl}/v1`)) return pastProxy(settingsFile.codex);
  if (agent === "claude" && given(env.ANTHROPIC_UNIX_SOCKET)) return "ANTHROPIC_UNIX_SOCKET in the agent's environment sends the hub's key past the hub's model proxy. Unset it.";
  const proxies = proxiedLoopback(env, "the agent's environment");
  if (proxies.length) return `${listed(proxies)} ${proxies.length > 1 ? "send" : "sends"} the hub's key through another proxy. Add 127.0.0.1 to NO_PROXY and no_proxy.`;
  return undefined;
}

async function macCheck(machine: ProxyMachine, agent: Agent, hub: string): Promise<number> {
  const name = agentNames[agent];
  const routed = await macRouted[agent](machine.home);
  if (routed !== "routed") return machine.print(macOnly(name, notRouted[routed](agent))), 1;
  const override = await overridden(machine, agent);
  if (override) return machine.print(override), 1;
  const env = machine.env ?? {};
  const refusal = await keyRefusal(machine.home, agent === "claude" ? claudeEnv((await readClaude(machine.home)).settings.env ?? {}, env) : env, agent);
  if (refusal) return machine.print(macOnly(name, refusal)), 1;
  const key = await savedKey(machine.home);
  const models = key ? await listModels(machine.fetch, key) : macNoKey(hub);
  const found = agent === "claude" ? unserved(models, "claude") : await codexUnserved(machine.home, models);
  const reason = found ? macReason(hub, found) : key && !(await launcherGivesKey(machine, agent, key)) ? brokenLauncher : undefined;
  if (!reason) return machine.print(`${name} on this Mac reaches the hub's model proxy at ${proxyUrl}.`), 0;
  machine.print(macOnly(name, reason));
  return !key || reason === missingModel[agent] ? waitsForPerson : 1;
}

async function key(machine: ProxyMachine, agent: Agent): Promise<number> {
  const hub = machine.macHub;
  const refusal = hub ? await keyRefusal(machine.home, machine.env ?? {}, agent) : undefined;
  if (refusal) throw new Error(macOnly(agentNames[agent], refusal));
  const saved = await savedKey(machine.home);
  if (!saved) throw new Error(hub ? macOnly(agentNames[agent], macNoKey(hub)) : `This machine has no proxy key at ${keyPath(machine.home)}. On the hub, hedge cli-proxy doctor prints the connect command.`);
  const models = await listModels(machine.fetch, saved, keyWaitMs);
  if (typeof models === "string") throw new Error(hub ? macOnly(agentNames[agent], macReason(hub, models)) : `${models} Run hedge cli-proxy check here to see why.`);
  machine.print(saved);
  return 0;
}

async function check(machine: ProxyMachine, agent: Agent): Promise<number> {
  if (machine.macHub) return macCheck(machine, agent, machine.macHub);
  const hub = readRole(machine.home) === "hub";
  const danger = hub ? await unsafe(machine, layout(machine.home)) : undefined;
  const key = await savedKey(machine.home);
  const noKey = `This machine has no proxy key at ${keyPath(machine.home)}. On the hub, hedge cli-proxy doctor prints the connect command.`;
  const models = key ? await listModels(machine.fetch, key) : noKey;
  const reason = danger ?? (agent === "claude" ? unserved(models, "claude") : await codexUnserved(machine.home, models));
  const name = agent === "claude" ? "Claude Code" : "Codex";
  const keeps = reason === silent && (await wholeRoute[agent](machine.home));
  machine.print(reason ? `${reason} ${keeps ? applyKeeps(name) : applyWaits(name)}` : `${name} reaches your own-account proxy at ${proxyUrl}.`);
  if (!reason || keeps) return 0;
  return reason === missingModel[agent] || (reason === noKey && !hub) ? waitsForPerson : 1;
}

async function codexUnserved(home: string, models: string[] | string): Promise<string | undefined> {
  const config = await readableCodex(home);
  const table = config?.providers?.[codexProvider];
  if (table !== undefined && !reachesProxy(table)) return ownTable(config!.path);
  return unserved(models, "codex");
}

const reachesProxy = (table: unknown) => isObject(table) && hedgeTables.some((own) => (["base_url", "wire_api", "auth"] as const).every((field) => Bun.deepEquals(table[field], own[field])));
const ownTable = (path: string) => `${path} has its own ${codexProvider} provider table, which does not reach the proxy with this machine's key.`;

const agentNames = { claude: "Claude Code", codex: "Codex", both: "Claude Code and Codex" };

async function connect(machine: ProxyMachine): Promise<void> {
  if (readRole(machine.home) === "hub") throw new Error("The hub has its own key. Run hedge cli-proxy install there.");
  const key = (await machine.readStdin()).trim();
  if (!keyPattern.test(key)) throw new Error("Pass the proxy key from the hub on standard input: 64 hexadecimal characters.");
  const models = await answering(machine, key);
  if (typeof models === "string") throw new Error(`${models} Nothing changed.`);
  await refuseLinks(machine.home, keyPath(machine.home), `${what} path`);
  await mkdir(dirname(keyPath(machine.home)), { recursive: true, mode: 0o700 });
  await writePrivateFile(keyPath(machine.home), `${key}\n`);
  const agents = agentNames[machine.plan ?? "claude"];
  const checks = { claude: "hedge cli-proxy check", codex: "hedge cli-proxy check codex", both: "hedge cli-proxy check and hedge cli-proxy check codex" }[machine.plan ?? "claude"];
  if (machine.macHub) return machine.print(`Saved the proxy key. Run ${checks} to see whether ${agents} on this Mac reach the hub's model proxy at ${proxyUrl}, then restart open sessions that stopped.`);
  machine.print(`Saved the proxy key. Run hedge apply now: it sends ${agents} to your own-account proxy at ${proxyUrl}, or says why it cannot yet. Then restart open ${agents} sessions.`);
}

async function disconnect(machine: ProxyMachine): Promise<void> {
  if (readRole(machine.home) === "hub") throw new Error("On the hub, turn the workflow off instead: hedge packs --workflows own-account-balancing=off");
  if (machine.macHub) throw new Error("Claude Code and Codex on this Mac use only the hub's model proxy while own-account balancing is on, so hedge apply would put the route back. To give this Mac its own sign-in again, turn balancing off for your whole Hedge: hedge packs --workflows own-account-balancing=off, then hedge apply.");
  await leaveClaude(machine.home);
  const codex = await sendCodexHome(machine.home);
  await refuseLinks(machine.home, keyPath(machine.home), `${what} path`);
  await rm(keyPath(machine.home), { force: true });
  machine.print("Claude Code no longer uses the proxy. To sign in again, run claude and enter /login, then restart open Claude Code sessions.");
  if (codex) machine.print(`Codex no longer uses the proxy. To sign in again, run codex login -c 'cli_auth_credentials_store="file"' --device-auth, then restart open Codex sessions.`);
  machine.print("hedge apply keeps this machine on its own sign-in while it has no proxy key.");
}

async function plan(machine: ProxyMachine, paths: Layout): Promise<void> {
  if (machine.macHub) {
    const agents = agentNames[machine.plan ?? "claude"];
    const held = (await savedKey(machine.home)) ? "This Mac has a proxy key." : `This Mac has no proxy key yet. Fetch it over SSH with: ${fetchKey(machine.macHub)}`;
    return machine.print(`CLI proxy plan (no changes): this Mac sends ${agents} only to the hub's model proxy at ${proxyUrl}, through the hub tunnel to ${machine.macHub}, with no fallback while it does not answer. ${held}`);
  }
  if (readRole(machine.home) !== "hub") {
    const key = await savedKey(machine.home);
    const agents = machine.plan === "codex" ? "Codex uses" : machine.plan === "both" ? "Claude Code and Codex use" : "Claude Code uses";
    return machine.print(key ? `CLI proxy plan (no changes): this machine has a proxy key, and ${agents} the proxy at ${proxyUrl} through the hub's tunnel while the proxy serves them.` : "CLI proxy plan (no changes): this machine has no proxy key. On the hub, hedge cli-proxy doctor prints the connect command.");
  }
  machine.print("CLI proxy plan (no changes):");
  if (!(await binaryReady(machine, paths))) machine.print(`  Install CLIProxyAPI ${machine.release.version} at ${paths.binary}.`);
  machine.print(`  Run it at ${proxyUrl}, loopback only, with fill-first routing and session affinity, as ${service}.`);
  machine.print(`  Serve Codex upstream's model catalog with the ultrafast tier added, from ${paths.catalog}.`);
  machine.print(`  Route by upstream's model registry with the models it does not list yet added, from ${paths.registry}.`);
  machine.print(`  Keep the client key in ${paths.key} and the management key in ${paths.management}, both mode 600.`);
  machine.print(machine.panel
    ? `  Serve the management panel ${machine.panel.page.version} at ${panelUrl}, loopback only, with ${machine.panel.historyDays} days of quota history from the quota-ledger plugin ${machine.panel.plugin.version}.`
    : "  Keep the management panel off. Turn on the Proxy panel workflow to serve it.");
  const agent = pooled(machine.plan);
  machine.print(machine.plan === "codex" || machine.plan === "both" ? "  Every 5 minutes, hedge cli-proxy-balance puts the subscription whose quota resets first on top, with paid Codex plans ahead of free ones." : "  Every 5 minutes, hedge cli-proxy-balance puts the subscription whose weekly quota resets first on top.");
  machine.print(`  Add at least ${machine.accounts ?? 2} of your own ${subscription[agent]} subscriptions with: ${loginCommand(paths, agent)}`);
}

function usage(machine: ProxyMachine): Promise<number> {
  machine.print("Your subscriptions on the own-account proxy. An arrow shows the change the next balance run makes; this command changes nothing on the proxy.");
  return balanceCommand(["--dry-run"], { home: machine.home, env: machine.env, fetch: machine.fetch, now: machine.now, ledger: false, log: machine.print });
}

export async function cliProxy(mode: ProxyMode, machine: ProxyMachine, agent: Agent = "claude"): Promise<number> {
  if (machine.uid === 0) throw new Error("Run hedge cli-proxy as the person who runs Claude Code, not root.");
  const paths = layout(machine.home);
  if (mode === "install" || mode === "doctor" || mode === "accounts" || mode === "usage" || mode === "catalog") requireHubRole(machine.home, `cli-proxy ${mode}`);
  if (mode === "usage") return usage(machine);
  if (mode === "catalog") return catalog(machine, paths);
  if (mode === "accounts") return accounts(machine, paths);
  if (mode === "plan") await plan(machine, paths);
  if (mode === "install") await install(machine, paths);
  if (mode === "doctor") await doctor(machine, paths);
  if (mode === "connect") await connect(machine);
  if (mode === "disconnect") await disconnect(machine);
  if (mode === "check") return check(machine, agent);
  if (mode === "key") return key(machine, agent);
  if (mode === "left") return (await ownedFiles(machine.home, [paths.unit], marker, what)).length ? 0 : 1;
  if (mode === "remove") await removeUnits(machine.home, [paths.unit], marker, what, machine.run);
  return 0;
}

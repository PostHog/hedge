import { rm } from "node:fs/promises";
import { join } from "node:path";
import { changedFiles, readOwned, requireInstalled, writeFiles, type Managed } from "./managed.ts";
import { gatewayPort, localGatewayUrl, readGatewayClient, saveGatewayClient, type Fetch } from "../../mcp-gateway/lib/client.ts";
import type { Run } from "../../mcp-gateway/lib/hub.ts";
import { forwardArgs } from "../../../src/hub/ssh.ts";
import { validHost } from "../../../src/profile/profile.ts";
import { proxyPort, relayPortOf } from "./run.ts";

export type MacTunnelMode = "plan" | "install" | "doctor" | "remove" | "left";
export type MacTunnel = {
  /** gateway: the MCP gateway's workflow is on. proxy: own-account balancing is on, so this Mac's agents use the hub's model proxy. httpsHost: hub HTTPS is on, and the browser reaches it through the relay port. node: the hub's SSH name, while the profile lists this Mac as a darwin member beside its hub. */
  home: string; platform: NodeJS.Platform; uid: number; alias: string; relayPort: number; gateway: boolean; proxy: boolean; httpsHost?: string; coder?: string; node?: string;
  run: Run; fetch: Fetch; sleep(ms: number): Promise<void>; print(line: string): void;
};
type Transport = { via: "ssh"; hub: string } | { via: "coder" };

export const tunnelLabel = "com.hedge.hub-tunnel";
const macSsh = "/usr/bin/ssh";
const marker = "<!-- Managed by Hedge hub tunnel. -->";
const healthTries = 10;
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const string = (value: string) => `<string>${escape(value)}</string>`;

/** The Coder workspace behind a hub name: the bare workspace name, or the coder.<workspace> SSH name coder config-ssh writes. */
export function hubWorkspace(alias: string): string {
  const workspace = alias.replace(/^coder\./, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(workspace)) throw new Error(`hub.alias must be the hub's Coder workspace name or its coder.<workspace> SSH name, not ${JSON.stringify(alias)}.`);
  return workspace;
}

function sshHub(hub: string): string {
  const parts = hub.split("@");
  if (parts.length > 2 || !parts.every(validHost)) throw new Error(`The profile's hub must be an SSH host name, or user@host, for this Mac to reach it, not ${JSON.stringify(hub)}.`);
  return hub;
}

export const coderProgram = (coder: string, alias: string, ports: number[]) => [coder, "port-forward", hubWorkspace(alias), ...ports.flatMap((port) => ["--tcp", `127.0.0.1:${port}:${port}`]), "--disable-autostart"];

const sshProgram = (hub: string, ports: number[]) => [macSsh, "-S", "none", "-o", "ForwardX11=no", ...forwardArgs(hub, ports)];

const forwardLine = /^(localforward|remoteforward|dynamicforward) /;

async function requireOnlyHedgeForwards(mac: MacTunnel, hub: string, ports: number[]) {
  const { code, stdout } = await mac.run([macSsh, "-G", ...sshProgram(hub, ports).slice(1)]);
  if (code !== 0) throw new Error(`ssh -G ${hub} failed, so Hedge cannot check the SSH settings this Mac uses for its hub. Fix your SSH config, then run hedge hub-tunnel install.`);
  const lines = stdout.split("\n");
  const wanted = ports.map((port) => `localforward [127.0.0.1]:${port} [127.0.0.1]:${port}`);
  const fix = `from the Host or Match entry that matches ${hub}, then run hedge hub-tunnel install.`;
  if (lines.includes("forkafterauthentication yes")) throw new Error(`Your SSH config sets ForkAfterAuthentication for ${hub}, so ssh would leave launchd and the hub tunnel could not stop it. Remove it ${fix}`);
  if (!wanted.every((line) => lines.includes(line))) throw new Error(`Your SSH config drops the ports the hub tunnel forwards to ${hub}, as ClearAllForwardings does. Remove it ${fix}`);
  if (lines.some((line) => forwardLine.test(line) && !wanted.includes(line))) throw new Error(`Your SSH config adds port forwards for ${hub}, and the hub tunnel would keep them open from login. Remove LocalForward, RemoteForward, and DynamicForward ${fix}`);
}

export function agentPlist(program: string[], log: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    marker,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${string(tunnelLabel)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...program.map((arg) => `    ${string(arg)}`),
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>10</integer>`,
    `  <key>StandardOutPath</key>`,
    `  ${string(log)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${string(log)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

const nothingToForward = "Neither the MCP gateway nor own-account balancing uses this Mac's tunnel, and hub.httpsHost is empty, so this Mac forwards nothing to the hub.";

/** The MCP gateway is on when the profile has its pack, or the Hub pack that carries it, and has not turned its workflow off. */
export function gatewayOn(profile: { packs?: unknown; workflows?: unknown }): boolean {
  const workflows = (profile.workflows ?? {}) as Record<string, unknown>;
  const packs = Array.isArray(profile.packs) ? profile.packs : [];
  return (packs.includes("mcp-gateway") || packs.includes("hub")) && workflows["mcp-gateway"] !== false;
}

/** The hub ports this Mac forwards: the MCP gateway's while it is on, the model proxy's while own-account balancing is on, and the relay while hub HTTPS sends the browser through it. */
function forwardedPorts(mac: MacTunnel): number[] {
  return [...(mac.gateway ? [gatewayPort] : []), ...(mac.proxy ? [proxyPort] : []), ...(mac.httpsHost ? [relayPortOf(mac.relayPort, mac.proxy)] : [])];
}

export async function hubTunnel(mode: MacTunnelMode, mac: MacTunnel): Promise<number> {
  if (mode === "left") return (await readOwned(mac.home, agentPath(mac), marker, "hub tunnel")) !== undefined || (mac.platform === "darwin" && (await agentLoaded(mac))) ? 0 : 1;
  const ports = forwardedPorts(mac);
  if (!ports.length) return withoutTunnel(mode, mac);
  if (mac.platform !== "darwin") throw new Error("Only a Mac opens its own hub tunnel. The hub opens the devbox tunnels with hedge ssh-tunnels.");
  if (mac.uid === 0) throw new Error("Run hedge hub-tunnel as the person who runs the agents, not root.");
  const agent = agentPath(mac);
  const domain = `gui/${mac.uid}`;
  const loaded = () => agentLoaded(mac);
  if (mode === "remove") return await removeAgent(mac), mac.print("Hub tunnel: removed. This Mac no longer forwards ports to the hub."), 0;
  const transport = await transportOf(mac);
  const forwards = `${ports.map((port) => `127.0.0.1:${port}`).join(" and ")} to ${transport.via === "ssh" ? `${transport.hub} over SSH` : mac.alias}`;
  if (mode === "plan") return mac.print(`Hub tunnel plan: write ${agent} and load it at login. It forwards ${forwards}.`), 0;
  if (mac.node && transport.via === "coder") mac.print(keptCoder);
  if (transport.via === "ssh") await requireOnlyHedgeForwards(mac, transport.hub, ports);
  const wanted = wantedAgent(mac, ports, transport);
  if (mode === "install") await install(mac, wanted, domain, loaded);
  else await requireInstalled(mac.home, [wanted], marker, "hub tunnel", "hedge hub-tunnel install");
  if (!(await loaded())) throw new Error("The launch agent is not loaded. Run hedge hub-tunnel install.");
  const services = [...(mac.gateway ? [{ port: gatewayPort, name: "the MCP gateway", up: gatewayAnswers }] : []), ...(mac.proxy ? [{ port: proxyPort, name: "the model proxy", up: proxyAnswers }] : [])];
  for (const service of services) {
    for (let attempt = 1; !(await service.up(mac)); attempt++) {
      if (attempt === healthTries) throw new Error(`127.0.0.1:${service.port} does not reach ${service.name} on ${transport.via === "ssh" ? transport.hub : mac.alias}. Check ~/Library/Logs/hedge-hub-tunnel.log, and ${transport.via === "ssh" ? `check that ssh -o BatchMode=yes ${transport.hub} true connects` : "run coder login if the session expired"}.`);
      await mac.sleep(1000);
    }
  }
  mac.print(`Hub tunnel: forwards ${forwards} from login.`);
  return 0;
}

const keptCoder = "Hub tunnel: this Mac keeps its Coder tunnel until you move it. To move it to the plain SSH forward, run hedge hub-tunnel remove, then hedge hub-tunnel install.";

async function transportOf(mac: MacTunnel): Promise<Transport> {
  if (!mac.node) return { via: "coder" };
  const written = await readOwned(mac.home, agentPath(mac), marker, "hub tunnel");
  return written !== undefined && !written.includes(string(macSsh)) ? { via: "coder" } : { via: "ssh", hub: sshHub(mac.node) };
}

function wantedAgent(mac: MacTunnel, ports: number[], transport: Transport): Managed {
  const log = join(mac.home, "Library/Logs/hedge-hub-tunnel.log");
  if (transport.via === "ssh") return { path: agentPath(mac), content: agentPlist(sshProgram(transport.hub, ports), log) };
  hubWorkspace(mac.alias);
  if (!mac.coder) throw new Error(mac.node ? "The Coder tunnel on this Mac needs the Coder CLI, which is gone. Run hedge hub-tunnel remove, then hedge hub-tunnel install, to move it to the plain SSH forward." : "Install the Coder CLI first, then run coder login.");
  return { path: agentPath(mac), content: agentPlist(coderProgram(mac.coder, mac.alias, ports), log) };
}

const agentTarget = (mac: MacTunnel) => `gui/${mac.uid}/${tunnelLabel}`;
const agentLoaded = async (mac: MacTunnel) => (await mac.run(["launchctl", "print", agentTarget(mac)])).code === 0;

const agentPath = (mac: Pick<MacTunnel, "home">) => join(mac.home, "Library/LaunchAgents", `${tunnelLabel}.plist`);

const legacyLabel = "com.fleet.hub-tunnel";
const notFound = 113;

async function requireOldStopped(mac: MacTunnel) {
  const { code } = await mac.run(["launchctl", "print", `gui/${mac.uid}/${legacyLabel}`]);
  if (code === notFound) return;
  const state = code === 0 ? "still runs" : `may still run (launchctl print exit ${code})`;
  throw new Error(`The hub tunnel from before the rename, ${legacyLabel}, ${state}, so Hedge did not start the new one. Run hedge retire-fleet, then hedge hub-tunnel install.`);
}

async function removeAgent(mac: MacTunnel) {
  const agent = agentPath(mac);
  await readOwned(mac.home, agent, marker, "hub tunnel");
  if (await agentLoaded(mac)) await mac.run(["launchctl", "bootout", agentTarget(mac)]);
  await rm(agent, { force: true });
}

/** With nothing to forward, the doctor fails while an agent Hedge wrote is still on disk or loaded, and install and remove take it away. */
async function withoutTunnel(mode: MacTunnelMode, mac: MacTunnel) {
  const left = (await readOwned(mac.home, agentPath(mac), marker, "hub tunnel")) !== undefined || (mac.platform === "darwin" && (await agentLoaded(mac)));
  if (left && mode === "doctor") throw new Error(`The hub tunnel should go. ${nothingToForward} Run hedge hub-tunnel install to remove it.`);
  if (left && (mode === "install" || mode === "remove")) await removeAgent(mac);
  return mac.print(`Hub tunnel: not needed. ${nothingToForward}`), 0;
}

async function install(mac: MacTunnel, wanted: Managed, domain: string, loaded: () => Promise<boolean>) {
  const changed = await changedFiles(mac.home, [wanted], marker, "hub tunnel");
  await requireOldStopped(mac);
  if (changed.length) {
    if (await loaded()) await mac.run(["launchctl", "bootout", agentTarget(mac)]);
    await writeFiles(changed);
    mac.print("Hub tunnel: launch agent written. Stop any port-forward you started by hand, so the agent can use the ports.");
  }
  if (!(await loaded()) && (await mac.run(["launchctl", "bootstrap", domain, wanted.path])).code !== 0) throw new Error("launchd did not load the hub tunnel.");
  if (!mac.gateway) return;
  const settings = { ...(mac.httpsHost ? { httpsHost: mac.httpsHost } : {}), relayPort: mac.relayPort };
  const client = await readGatewayClient(mac.home, settings);
  if (client && client.baseUrl !== localGatewayUrl) {
    await saveGatewayClient(mac.home, { ...client, baseUrl: localGatewayUrl }, settings);
    mac.print(`Hub tunnel: MCP clients use ${localGatewayUrl}.`);
  }
}

const probe = (mac: MacTunnel, url: string) => mac.fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
const gatewayAnswers = async (mac: MacTunnel) => (await probe(mac, `http://127.0.0.1:${gatewayPort}/health`))?.ok === true;
const proxyAnswers = async (mac: MacTunnel) => (await probe(mac, `http://127.0.0.1:${proxyPort}/v1/models`)) !== undefined;

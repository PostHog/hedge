import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { numberSetting, optionalStringSetting, stringSetting } from "../../base/lib/settings.ts";
import { withT3Session } from "../../base/lib/t3/index.ts";
import { capture, type Capture, type Env, type Result } from "./process.ts";
import { isKeptForBoxes, isNodeName } from "../../../src/hub/names.ts";
import type { Clock } from "./pool.ts";
import { onHub, remoteLauncher } from "../../../src/hub/ssh.ts";
import { profileFileOf } from "./hub-transport.ts";

export type BoxSettings = {
  alias: string; coderUrl: string; template: string; diskGigabytes: number; poolSize: number;
  idleHours: number; reapDays: number; keepDirs: string[]; relayPort: number; httpsHost?: string; warmCommand?: string; proxy?: true;
};

export type PeerLinkInput = { url: string; alternateUrls: string[]; pairingCode: string; access: "full-access" | "read-only"; expectedEnvironmentId: string };

export type PeerMachine = Clock & {
  home: string;
  self: string;
  hubAlias: string;
  peers: string[];
  devboxes: string[];
  onPeer(alias: string, command: string, stdin?: string): Promise<Result>;
  run(argv: string[], stdin?: string): Promise<Result>;
  freePort(): number;
  environmentId(url: string, timeoutMs: number): Promise<string | undefined>;
  linkEnvironment(input: PeerLinkInput): Promise<void>;
  print(line: string): void;
  say(line: string): void;
};

export type Machine = PeerMachine & { workspace: string; isHub: boolean; codex: boolean; settings: BoxSettings; toHub(args: string[]): Promise<number> };

export const shellLimitMs = 5 * 60_000;
export const hubCallLimitMs = 3 * 3_600_000;
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
export const peerSsh = (alias: string, command: string) => ["ssh", "-o", "BatchMode=yes", "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10", alias, `bash -lc ${quote(command)}`];
export const remoteHedge = (args: string) => `sh ${remoteLauncher} ${args}`;
const machinePath = (home: string) => join(home, ".config/hedge/machine.json");

export const proxyOn = (env: Env) => typeof (JSON.parse(env.HEDGE_SETTINGS ?? "{}") as Record<string, unknown>)["hub.proxyAccounts"] === "number";
export function panelDays(env: Env): number | undefined {
  const days = (JSON.parse(env.HEDGE_SETTINGS ?? "{}") as Record<string, unknown>)["hub.proxyHistoryDays"];
  return typeof days === "number" ? days : undefined;
}

export function readBoxSettings(env: Env): BoxSettings {
  if (optionalStringSetting("hub.boxTemplate", env) === undefined) throw new Error(boxesTurnedOn(env) ? "Boxes is on, but not ready here. It needs the Coder pack, and its settings answered: hedge apply names each unanswered setting." : "Boxes is off. To use boxes, or to release boxes that still run, turn it on with hedge packs --workflows boxes=on, then run hedge apply.");
  const warmCommand = optionalStringSetting("hub.boxWarmCommand", env);
  const httpsHost = optionalStringSetting("hub.httpsHost", env);
  return {
    alias: stringSetting("hub.alias", env),
    coderUrl: stringSetting("hub.coderUrl", env),
    template: stringSetting("hub.boxTemplate", env),
    diskGigabytes: numberSetting("hub.boxDiskGigabytes", env),
    poolSize: numberSetting("hub.boxPoolSize", env),
    idleHours: numberSetting("hub.boxIdleHours", env),
    reapDays: numberSetting("hub.boxReapDays", env),
    keepDirs: stringSetting("hub.boxKeepDirs", env).split(/\s+/).filter(Boolean),
    relayPort: numberSetting("hub.relayPort", env),
    ...(httpsHost ? { httpsHost } : {}),
    ...(warmCommand ? { warmCommand } : {}),
    ...(proxyOn(env) ? { proxy: true as const } : {}),
  };
}

export function peersOf(hub: string, devboxes: string[], self: string): string[] {
  return [...new Set([hub, ...devboxes])].filter((alias) => alias !== self);
}

function readMachineFile(home: string): Record<string, unknown> | undefined {
  const path = machinePath(home);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : undefined;
}

export function readRole(home: string): string | undefined {
  const role = readMachineFile(home)?.role;
  return typeof role === "string" ? role : undefined;
}

export function requireHub(home: string, command: string): void {
  const role = readRole(home);
  if (role === "hub") return;
  throw new Error(`hedge box ${command} runs only on the hub. This machine's role is ${role ?? "not set"}. Run hedge hub here on the hub, or run this there.`);
}

function boxesTurnedOn(env: Env): boolean {
  return (profileFileOf(env) as { workflows?: Record<string, boolean> }).workflows?.boxes === true;
}

function readProfile(env: Env): { devboxes: string[]; plan?: string; hub?: string } {
  const profile = profileFileOf(env) as { devboxes?: string[]; plan?: string; hub?: string };
  return { devboxes: profile.devboxes ?? [], ...(profile.plan ? { plan: profile.plan } : {}), ...(typeof profile.hub === "string" ? { hub: profile.hub } : {}) };
}

function freePort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = server;
  server.stop(true);
  return port;
}

async function environmentId(url: string, timeoutMs: number): Promise<string | undefined> {
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
  const response = await fetch(`${url}/.well-known/t3/environment`, { signal }).catch(() => null);
  return response?.ok ? (((await response.json().catch(() => ({}))) as { environmentId?: string }).environmentId) : undefined;
}

function savedDevboxes(home: string): string[] {
  const saved = readMachineFile(home)?.devboxes;
  return Array.isArray(saved) ? saved.filter((host): host is string => typeof host === "string") : [];
}

function savedName(home: string): string | undefined {
  const name = readMachineFile(home)?.name;
  return typeof name === "string" && isNodeName(name) ? name : undefined;
}

function namesOfThisMachine(home: string, hub: string): string[] {
  const machine = readMachineFile(home);
  return [...(machine?.role === "hub" ? [hub] : []), ...(typeof machine?.name === "string" ? [machine.name] : [])];
}

export function profileDevboxes(env: Env): string[] {
  const profile = readProfile(env);
  return profile.hub ? profile.devboxes.filter((name) => name !== profile.hub && !isKeptForBoxes(name)) : [];
}

export function devboxesOf(env: Env, home: string): string[] {
  return [...new Set([...readProfile(env).devboxes, ...savedDevboxes(home)])];
}

export function shellsWith(run: Capture, hub: string): Pick<Machine, "onPeer" | "toHub" | "run"> {
  const input = (stdin?: string) => (stdin === undefined ? {} : { stdin });
  return {
    onPeer: (alias, command, stdin) => run(peerSsh(alias, command), { ...input(stdin), timeoutMs: shellLimitMs }),
    toHub: async (args) => (await run(onHub(hub, args), { timeoutMs: hubCallLimitMs, inherit: true })).code,
    run: (argv, stdin) => run(argv, { ...input(stdin), timeoutMs: shellLimitMs }),
  };
}

export function peerMachine(env: Env = Bun.env, home = homedir(), self = savedName(home) ?? hostname(), label = "Hedge box"): PeerMachine {
  const devboxes = devboxesOf(env, home);
  const hub = stringSetting("hub.alias", env);
  const ownNames = namesOfThisMachine(home, hub);
  const { onPeer, run } = shellsWith(capture, hub);
  return {
    home,
    self,
    hubAlias: hub,
    peers: peersOf(hub, devboxes, self).filter((alias) => !ownNames.includes(alias) && !isKeptForBoxes(alias)),
    devboxes,
    onPeer,
    run,
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    freePort,
    environmentId,
    linkEnvironment: async (input) => void (await withT3Session((client) => client.call("peerLinks.link", input), { home, scopes: ["access:read", "access:write"] })),
    print: (line) => console.log(line),
    say: (line) => console.error(`${label}: ${line}`),
  };
}

export function thisMachine(env: Env = Bun.env, home = homedir()): Machine {
  const settings = readBoxSettings(env);
  const here = peerMachine(env, home);
  const plan = readProfile(env).plan;
  const { toHub } = shellsWith(capture, settings.alias);
  return { ...here, workspace: env.CODER_WORKSPACE_NAME ?? here.self, isHub: readRole(home) === "hub", codex: plan === "codex" || plan === "both", settings, toHub };
}

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { onHub } from "../../../src/hub/ssh.ts";
import { profileFile } from "../../../src/legacy.ts";
import { isMacMember, isTheHub, macNodeHub, thisMachine, validHost } from "../../../src/profile/profile.ts";
import type { MachineFile, Os, ProfileFile } from "../../../src/pack/types.ts";

export class HubUnreachable extends Error {}

export type SshResult = { code: number; stdout: string; stderr: string };
export type Ssh = (host: string, command: string, stdin?: string, timeoutMs?: number) => Promise<SshResult>;
export type Env = Record<string, string | undefined>;

export const sshUntil = (signal?: AbortSignal): Ssh => async (host, command, stdin, timeoutMs = 20_000) => {
  const child = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs, ...signal ? { signal } : {} });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: code ?? 255, stdout, stderr };
};

export const runSsh: Ssh = sshUntil();

export function profileFileOf(env: Env): Record<string, unknown> {
  const path = env.HEDGE_PROFILE_DIR ? profileFile(env.HEDGE_PROFILE_DIR) : undefined;
  return path && existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
}

function savedMachine(home: string): MachineFile | undefined {
  try { return JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")) as MachineFile; }
  catch { return undefined; }
}

function profileHub(env: Env): string | undefined {
  let named: unknown;
  try { named = profileFileOf(env).hub; }
  catch { return undefined; }
  if (named === undefined) return undefined;
  if (typeof named !== "string" || !validHost(named)) throw new Error("The profile's hub must be the SSH name of a machine.");
  return named;
}

export function remoteHub(home: string, env: Env, host = hostname()) {
  const alias = optionalStringSetting("hub.alias", env);
  if (!alias) return undefined;
  const hub = profileHub(env);
  return isTheHub({ hub }, thisMachine(savedMachine(home), process.platform, env, host)) ? undefined : (hub ?? alias);
}

export const hedgeOnHub = (hub: string, args: string[]) => onHub(hub, args).at(-1)!;


const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function profileMembers(env: Env): Pick<ProfileFile, "hub" | "devboxes" | "systems"> {
  const { hub, devboxes, systems } = profileFileOf(env);
  return {
    ...(typeof hub === "string" ? { hub } : {}),
    ...(Array.isArray(devboxes) ? { devboxes: devboxes.filter((name): name is string => typeof name === "string") } : {}),
    ...(isRecord(systems) ? { systems: Object.fromEntries(Object.entries(systems).filter(([, os]) => os === "darwin" || os === "linux")) as Record<string, Os> } : {}),
  };
}

export function withoutMacNodes(names: string[], env: Env = Bun.env): string[] {
  const members = profileMembers(env);
  return names.filter((name) => !isMacMember(members, name));
}

export const withoutMacPeers = <T extends { peers: string[]; devboxes: string[] }>(machine: T, env: Env = Bun.env): T => ({ ...machine, peers: withoutMacNodes(machine.peers, env), devboxes: withoutMacNodes(machine.devboxes, env) });

export const macNode = (home: string, env: Env, host = hostname()) => macNodeHub(profileMembers(env), thisMachine(savedMachine(home), process.platform, env, host).name);

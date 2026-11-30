import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { onHub } from "../../../src/hub/ssh.ts";
import { profileFile } from "../../../src/legacy.ts";
import { isTheHub, thisMachine, validHost } from "../../../src/profile/profile.ts";
import type { MachineFile } from "../../../src/pack/types.ts";

export class HubUnreachable extends Error {}

export type SshResult = { code: number; stdout: string; stderr: string };
export type Ssh = (host: string, command: string, stdin?: string, timeoutMs?: number) => Promise<SshResult>;
export type Env = Record<string, string | undefined>;

export const runSsh: Ssh = async (host, command, stdin, timeoutMs = 20_000) => {
  const child = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: code ?? 255, stdout, stderr };
};

export function profileFileOf(env: Env): Record<string, unknown> {
  const path = env.HEDGE_PROFILE_DIR ? profileFile(env.HEDGE_PROFILE_DIR) : undefined;
  return path && existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
}

function savedMachine(home: string): MachineFile | undefined {
  try { return JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")) as MachineFile; }
  catch { return undefined; }
}

export type ProfileRead = "lenient" | "strict";

const unknownHub = "Hedge cannot read the profile that names the hub, so it cannot tell which machine is the hub.";

function strictProfile(env: Env): Record<string, unknown> {
  const path = env.HEDGE_PROFILE_DIR ? profileFile(env.HEDGE_PROFILE_DIR) : undefined;
  let parsed: unknown;
  try { parsed = path ? JSON.parse(readFileSync(path, "utf8")) : undefined; }
  catch { throw new Error(unknownHub); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(unknownHub);
  return parsed as Record<string, unknown>;
}

function profileHub(env: Env, read: ProfileRead): string | undefined {
  let named: unknown;
  try { named = (read === "strict" ? strictProfile(env) : profileFileOf(env)).hub; }
  catch (error) {
    if (read === "strict") throw error;
    return undefined;
  }
  if (named === undefined) return undefined;
  if (typeof named !== "string" || !validHost(named)) throw new Error("The profile's hub must be the SSH name of a machine.");
  return named;
}

export function remoteHub(home: string, env: Env, host = hostname(), read: ProfileRead = "lenient") {
  const alias = optionalStringSetting("hub.alias", env);
  if (!alias && read === "lenient") return undefined;
  const hub = profileHub(env, read);
  if (isTheHub({ hub }, thisMachine(savedMachine(home), process.platform, env, host))) return undefined;
  const destination = hub ?? alias;
  if (!destination) throw new Error("Neither the profile nor hub.alias names the hub.");
  return destination;
}

export const hedgeOnHub = (hub: string, args: string[]) => onHub(hub, args).at(-1)!;


import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { ledgerSsh } from "../../../src/hub/ledger.ts";
import { onHub } from "../../../src/hub/ssh.ts";
import { profileFile } from "../../../src/legacy.ts";
import { isTheHub, thisMachine, validHost } from "../../../src/profile/profile.ts";
import type { MachineFile } from "../../../src/pack/types.ts";

export class HubUnreachable extends Error {}

export type SshResult = { code: number; stdout: string; stderr: string };
export type Ssh = (host: string, command: string, stdin?: string, timeoutMs?: number) => Promise<SshResult>;
export type Env = Record<string, string | undefined>;

export const runSsh: Ssh = async (host, command, stdin, timeoutMs = ledgerSsh.answerMs) => {
  const child = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${ledgerSsh.connectSeconds}`, host, command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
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

function profileHub(env: Env): string | undefined {
  let named: unknown;
  try { named = profileFileOf(env).hub; }
  catch { return undefined; }
  return checkedHub(named);
}

function readableProfileHub(env: Env): string | undefined {
  let named: unknown;
  try { named = profileFileOf(env).hub; }
  catch (error) { throw new HubUnreachable(`could not read the profile, ${profileFile(env.HEDGE_PROFILE_DIR!)}: ${(error as Error).message}. No decision was read or written; run the command again once the profile is whole`); }
  return checkedHub(named);
}

function checkedHub(named: unknown) {
  if (named === undefined) return undefined;
  if (typeof named !== "string" || !validHost(named)) throw new Error("The profile's hub must be the SSH name of a machine.");
  return named;
}

export const viaHubPack = (env: Env) => optionalStringSetting("hub.alias", env) !== undefined;

export function ledgerHub(home: string, env: Env, host = hostname()) {
  const hub = readableProfileHub({ ...env, HEDGE_PROFILE_DIR: env.HEDGE_PROFILE_DIR ?? savedMachine(home)?.profileDir });
  const target = hub ?? optionalStringSetting("hub.alias", env);
  if (!target) return undefined;
  return isTheHub({ hub }, thisMachine(savedMachine(home), process.platform, env, host)) ? undefined : target;
}

export function remoteHub(home: string, env: Env, host = hostname()) {
  const alias = optionalStringSetting("hub.alias", env);
  if (!alias) return undefined;
  const hub = profileHub(env);
  return isTheHub({ hub }, thisMachine(savedMachine(home), process.platform, env, host)) ? undefined : (hub ?? alias);
}

export const hedgeOnHub = (hub: string, args: string[]) => onHub(hub, args).at(-1)!;


import { readFileSync } from "node:fs";
import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { onHub } from "../../../src/hub/ssh.ts";
import { profileFile } from "../../../src/legacy.ts";
import { isTheHub } from "../../../src/profile/profile.ts";

export class HubUnreachable extends Error {}

export type SshResult = { code: number; stdout: string; stderr: string };
export type Ssh = (host: string, command: string, stdin?: string, timeoutMs?: number) => Promise<SshResult>;
export type Env = Record<string, string | undefined>;

export const runSsh: Ssh = async (host, command, stdin, timeoutMs = 20_000) => {
  const child = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: code ?? 255, stdout, stderr };
};

const readJson = (path: string): Record<string, unknown> => {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; }
  catch { return {}; }
};

function profileHub(env: Env) {
  const hub = env.HEDGE_PROFILE_DIR ? readJson(profileFile(env.HEDGE_PROFILE_DIR)).hub : undefined;
  return typeof hub === "string" ? hub : undefined;
}

export function isHub(home: string, env: Env) {
  return isTheHub({ hub: profileHub(env) }, readJson(join(home, ".config/hedge/machine.json")));
}

export function remoteHub(home: string, env: Env) {
  const hub = optionalStringSetting("hub.alias", env);
  return hub && !isHub(home, env) ? hub : undefined;
}

export const hedgeOnHub = (hub: string, args: string[]) => onHub(hub, args).at(-1)!;


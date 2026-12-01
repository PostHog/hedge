import type { CatalogEntry, Owned, PackJob } from "../pack/types.ts";
import { validHost } from "../profile/profile.ts";
import { forwardedMark, legacyForwardedMark } from "../usage/usage.ts";

export const forwardId = "hub-forward";

const batchWithin = (connectSeconds: number) => ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectSeconds}`, "-o", "ForwardAgent=no"];
const batch = batchWithin(30);
const keepAlive = ["-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3"];
export const remoteLauncher = '"$(l="$HOME/.local/share/hedge/engine/hedge"; [ -e "$l" ] || l="$HOME/.local/share/fleet/engine/fleet"; printf %s "$l")"';
const launcher = `${forwardedMark}=1 ${legacyForwardedMark}=1 PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH" sh ${remoteLauncher}`;
const local = (port: number) => ["-L", `127.0.0.1:${port}:127.0.0.1:${port}`];

/** The service on a node that dials the hub and carries every catalog port to the same port at loopback. */
export function hubForward(hub: string, catalog: CatalogEntry[]): Owned<PackJob> {
  const ports = catalog.map((entry) => entry.port).sort((a, b) => a - b);
  return { id: forwardId, pack: "engine", schedule: { every: "always" }, command: ["ssh", "-NT", ...batch, ...keepAlive, ...ports.flatMap(local), hub] };
}

export function quote(word: string) {
  return /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The one ssh call from a node to the hub: batch mode, a checked host name, each word quoted, and Hedge's launcher at its install path, not the login PATH. */
export function onHub(hub: string, args: string[]): string[] {
  return onHost(hub, args);
}

export function sshLine(host: string, line: string, connectSeconds = 30): string[] {
  if (!validHost(host)) throw new Error(`${host} is not an SSH host name`);
  return ["ssh", "-T", ...batchWithin(connectSeconds), host, line];
}

/** The same ssh call from the hub to a node. options: more ssh options, such as keepalives. */
export function onHost(host: string, args: string[], options: string[] = []): string[] {
  if (!validHost(host)) throw new Error(`${host} is not an SSH host name`);
  return ["ssh", "-T", ...batch, ...options, host, [launcher, ...args.map(quote)].join(" ")];
}

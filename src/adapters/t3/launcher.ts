import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

type Scope = "above" | "folder" | "launcher";

export type LauncherProblem = { problem: "missing" } | { problem: "sudo" } | { problem: "linked"; link: string } | { problem: "foreign" | "writable"; at: string; scope: Scope; replaceable: boolean };

export type AppLauncher = { path: string; home: string } | LauncherProblem;

export type Entry = { kind: "folder" | "file" | "link" | "other"; uid: number; mode: number };

export type Account = { euid: number; inspect: (path: string) => Entry | undefined };

const root = 0;
const groupOrOthersWrite = 0o022;
const sticky = 0o1000;
const ownerExecute = 0o100;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const pinnedToHome = 'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; shift; cd / || exit 127; exec "$@"';

const refused = 'echo "$1" >&2; exit 127';

export const thisAccount: Account = { euid: process.geteuid?.() ?? -1, inspect: entryAt };

const freshLauncher = "delete ~/.t3/bin/t3 and open the T3 Code app once, so it writes a fresh t3 command";

export function launcherRefusal(launcher: LauncherProblem, then = ""): string {
  if (launcher.problem === "missing") return `T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there${then}`;
  if (launcher.problem === "sudo") return "Hedge runs no ~/.t3/bin/t3 as root. Run Hedge as yourself, not with sudo";
  if (launcher.problem === "linked") return `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${launcher.link} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue`;
  const { at, scope } = launcher;
  const who = launcher.problem === "foreign" ? "another account owns" : "other accounts can write";
  if (scope === "above") return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at}, a folder above your home, and could change what Hedge runs. Hedge supports only a home whose folders above it only you or root can change`;
  if (scope === "launcher") return `Hedge runs no ~/.t3/bin/t3, because ${who} it and could have changed it. Delete ~/.t3/bin/t3 and open the T3 Code app once, so it writes a fresh t3 command${then}`;
  const make = launcher.problem === "foreign" ? `Make ${at} yours` : `Make ${at} writable only by you, such as with chmod go-w ${at}`;
  if (!launcher.replaceable) return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at} and could change what Hedge runs. ${make}${then}`;
  return `Hedge runs no ~/.t3/bin/t3, because ${who} ${at} and could have changed ~/.t3/bin/t3. ${make}, then ${freshLauncher}${then}`;
}

export function t3Command(home: string, platform: NodeJS.Platform, args: string[], account: Account = thisAccount): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home, account);
  return "problem" in launcher ? ["/bin/sh", "-c", refused, "t3", `${launcherRefusal(launcher)}.`] : ["/bin/sh", "-c", pinnedToHome, "t3", launcher.home, launcher.path, ...args];
}

export function appLauncherRefusal(home: string): string | undefined {
  const launcher = appLauncherState(home);
  return "problem" in launcher ? `${launcherRefusal(launcher)}.` : undefined;
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(t3HomeDir: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3HomeDir };
}

export function appLauncherState(home: string, account: Account = thisAccount): AppLauncher {
  const base = realPath(home);
  if (base === undefined) return { problem: "missing" };
  const shown = (path: string) => (path === base ? "~" : `~/${relative(base, path)}`);
  const levels = [[base, "folder"], [t3Home(base), "folder"], [join(t3Home(base), "bin"), "folder"], [appLauncher(base), "file"]] as const;
  const entries = levels.map(([path]) => account.inspect(path));
  const replaceable = levels.every(([, kind], index) => entries[index]?.kind === kind);
  const inspected = [
    ...foldersAbove(base).map((path) => ({ path, kind: "folder" as const, entry: account.inspect(path), scope: "above" as const })),
    ...levels.map(([path, kind], index) => ({ path, kind, entry: entries[index], scope: kind === "file" ? ("launcher" as const) : ("folder" as const) })),
  ];
  for (const { path, kind, entry, scope } of inspected) {
    const problem = problemOf(entry, kind, scope, account.euid);
    if (problem === "sudo") return { problem };
    if (problem === "missing") return { problem };
    if (problem === "linked") return { problem, link: shown(path) };
    if (problem) return { problem, at: shown(path), scope, replaceable };
  }
  return { path: appLauncher(base), home: t3Home(base) };
}

function problemOf(entry: Entry | undefined, kind: Entry["kind"], scope: Scope, euid: number): LauncherProblem["problem"] | undefined {
  if (entry === undefined) return "missing";
  if (entry.kind === "link") return "linked";
  const owners = scope === "above" ? [root, euid] : [euid];
  if (!owners.includes(entry.uid)) return euid === root && scope !== "above" ? "sudo" : "foreign";
  const sharedSafely = scope === "above" && entry.uid === root && (entry.mode & sticky) !== 0;
  if ((entry.mode & groupOrOthersWrite) !== 0 && !sharedSafely) return "writable";
  if (entry.kind !== kind || (kind === "file" && (entry.mode & ownerExecute) === 0)) return "missing";
  return undefined;
}

function foldersAbove(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [...foldersAbove(parent), parent];
}

function entryAt(path: string): Entry | undefined {
  try {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) return undefined;
    const kind = stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "folder" : stats.isFile() ? "file" : "other";
    return { kind, uid: stats.uid, mode: stats.mode };
  } catch {
    return undefined;
  }
}

export function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

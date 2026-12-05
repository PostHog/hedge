import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

export type LauncherProblem = { problem: "missing" } | { problem: "linked"; link: string };

export type AppLauncher = { path: string; home: string } | LauncherProblem;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const pinnedToHome = 'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; shift; cd / || exit 127; exec "$@"';

const refused = 'echo "$1" >&2; exit 127';

export function launcherRefusal(launcher: LauncherProblem): string {
  return launcher.problem === "missing"
    ? "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there"
    : `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${launcher.link} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue`;
}

export function t3Command(home: string, platform: NodeJS.Platform, args: string[]): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home);
  return "path" in launcher ? ["/bin/sh", "-c", pinnedToHome, "t3", launcher.home, launcher.path, ...args] : ["/bin/sh", "-c", refused, "t3", `${launcherRefusal(launcher)}.`];
}

export function appLauncherRefusal(home: string, only?: LauncherProblem["problem"]): string | undefined {
  const launcher = appLauncherState(home);
  return "problem" in launcher && (only === undefined || launcher.problem === only) ? `${launcherRefusal(launcher)}.` : undefined;
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(home: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3Home(home) };
}

export function appLauncherState(home: string): AppLauncher {
  for (const path of [t3Home(home), join(t3Home(home), "bin"), appLauncher(home)]) {
    const entry = inspected(() => lstatSync(path, { throwIfNoEntry: false }));
    if (entry?.isSymbolicLink()) return { problem: "linked", link: path.replace(home, "~") };
    if (!(path === appLauncher(home) ? entry?.isFile() : entry?.isDirectory())) return { problem: "missing" };
  }
  const base = inspected(() => realpathSync.native(home));
  if (base === undefined || !inspected(() => statSync(base).isDirectory()) || !executable(appLauncher(home))) return { problem: "missing" };
  return { path: appLauncher(base), home: t3Home(base) };
}

function inspected<T>(look: () => T): T | undefined {
  try {
    return look();
  } catch {
    return undefined;
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

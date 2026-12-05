import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

const devServerVariable = "VITE_DEV_SERVER_URL";

const pinnedToHome = `unset ${devServerVariable}; export T3CODE_HOME="$1"; shift; exec "$@"`;

export function t3Command(home: string, platform: NodeJS.Platform, args: string[]): string[] {
  return platform === "darwin" ? ["/bin/sh", "-c", pinnedToHome, "t3", t3Home(home), appLauncher(home), ...args] : ["t3", ...args];
}

export function pinnedT3Environment(home: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  const { [devServerVariable]: _devServer, ...rest } = env;
  return { ...rest, T3CODE_HOME: t3Home(home) };
}

export function hasAppLauncher(home: string): boolean {
  try {
    accessSync(appLauncher(home), constants.X_OK);
    return statSync(appLauncher(home)).isFile();
  } catch {
    return false;
  }
}

import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { join } from "node:path";

export const appLauncher = ".t3/bin/t3";

export function t3Command(home: string, os: string, onPath: (tool: string) => boolean): string | undefined {
  if (onPath("t3")) return "t3";
  if (os !== "darwin") return undefined;
  const launcher = join(home, appLauncher);
  return runnable(launcher) ? launcher : undefined;
}

export function unrunnableLauncher(home: string): string | undefined {
  const launcher = join(home, appLauncher);
  return present(launcher) && !runnable(launcher) ? launcher : undefined;
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

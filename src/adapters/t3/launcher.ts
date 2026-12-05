import { accessSync, constants, lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";

export const t3Home = (home: string) => join(home, ".t3");

export const appLauncher = (home: string) => join(t3Home(home), "bin", "t3");

export type LauncherProblem = { problem: "missing" } | { problem: "linked"; link: string } | { problem: "unsafe"; changeable: string };

export type AppLauncher = { path: string; home: string; checked: string[] } | LauncherProblem;

const t3Overrides = ["T3CODE_HOME", "VITE_DEV_SERVER_URL"];

const aclWrite = "^ *[0-9]+: .* allow ([a-z_]+,)*(write|append|writeattr|writeextattr|writesecurity|chown|delete|add_file|add_subdirectory|delete_child)(,| |$)";

const othersMayWrite = `othersMayWrite() { listed=$(/bin/ls -lde "$1") || return 0; printf "%s\\n" "$listed" | /usr/bin/grep -Eq '${aclWrite}'; [ $? -ne 1 ]; }`;

const pinnedToHome = [
  othersMayWrite,
  'unset VITE_DEV_SERVER_URL; export T3CODE_HOME="$1"; checks=$2; shift 2',
  'while [ "$checks" -gt 0 ]; do',
  `  if othersMayWrite "$1"; then echo "${launcherRefusal({ problem: "unsafe", changeable: "$1" })}." >&2; exit 127; fi`,
  "  checks=$((checks - 1)); shift",
  "done",
  'cd / || exit 127; exec "$@"',
].join("\n");

const firstWritableByOthers = [othersMayWrite, 'for path in "$@"; do if othersMayWrite "$path"; then echo "$path"; exit 1; fi; done'].join("\n");

const refused = 'echo "$1" >&2; exit 127';

export function launcherRefusal(launcher: LauncherProblem): string {
  if (launcher.problem === "missing") return "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there";
  if (launcher.problem === "linked") return `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${launcher.link} is a link. Remove the link and open the T3 Code app once, so it writes its t3 command there`;
  return `Hedge does not run ~/.t3/bin/t3, because another account can change ${launcher.changeable}. Make it yours and writable only by you`;
}

export function t3Command(home: string, platform: NodeJS.Platform, args: string[]): string[] {
  if (platform !== "darwin") return ["t3", ...args];
  const launcher = appLauncherState(home);
  if (!("path" in launcher)) return ["/bin/sh", "-c", refused, "t3", `${launcherRefusal(launcher)}.`];
  const checked = aclsApply() ? launcher.checked : [];
  return ["/bin/sh", "-c", pinnedToHome, "t3", launcher.home, String(checked.length), ...checked, launcher.path, ...args];
}

export async function trustedAppLauncher(home: string): Promise<AppLauncher> {
  const launcher = appLauncherState(home);
  if (!("path" in launcher) || !aclsApply()) return launcher;
  const listed = Bun.spawn(["/bin/sh", "-c", firstWritableByOthers, "t3", ...launcher.checked], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [changeable, code] = await Promise.all([new Response(listed.stdout).text(), listed.exited]);
  return code === 0 ? launcher : { problem: "unsafe", changeable: changeable.trim() || launcher.path };
}

export function withoutT3Overrides(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !t3Overrides.includes(name)));
}

export function pinnedT3Environment(home: string, env: Record<string, string | undefined>): Record<string, string | undefined> {
  return { ...withoutT3Overrides(env), T3CODE_HOME: t3Home(home) };
}

export function appLauncherState(home: string, uid: number = process.getuid?.() ?? 0): AppLauncher {
  for (const path of [t3Home(home), join(t3Home(home), "bin"), appLauncher(home)]) {
    const entry = inspected(() => lstatSync(path, { throwIfNoEntry: false }));
    if (entry?.isSymbolicLink()) return { problem: "linked", link: path.replace(home, "~") };
    if (!(path === appLauncher(home) ? entry?.isFile() : entry?.isDirectory())) return { problem: "missing" };
  }
  const base = realFolder(home);
  const file = inspected(() => statSync(appLauncher(home)));
  if (base === undefined || file === undefined || !executable(appLauncher(home))) return { problem: "missing" };
  const path = appLauncher(base);
  const ours = (stats: Stats) => stats.uid === uid || stats.uid === 0;
  const safeFolder = (stats: Stats | undefined) => stats !== undefined && ours(stats) && ((stats.mode & 0o022) === 0 || (stats.mode & 0o1000) !== 0);
  const folders = withParents(dirname(path));
  const changeable = ours(file) && (file.mode & 0o022) === 0 ? folders.find((folder) => !safeFolder(inspected(() => statSync(folder)))) : path;
  return changeable === undefined ? { path, home: t3Home(base), checked: [path, ...folders] } : { problem: "unsafe", changeable };
}

const aclsApply = () => process.platform === "darwin";

function withParents(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withParents(parent)];
}

function inspected<T>(look: () => T): T | undefined {
  try {
    return look();
  } catch {
    return undefined;
  }
}

function realFolder(path: string): string | undefined {
  try {
    return statSync(path).isDirectory() ? realpathSync.native(path) : undefined;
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

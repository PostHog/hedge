import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { engineCommand } from "../../../src/reconciler/engine-command.ts";

export const nightWindowUtc = { firstHour: 0, lastHour: 5 };

const usage = "usage: hedge nightly <id> -- <command>...";
const stampFile = (home: string, id: string) => join(home, ".local/state/hedge/nightly", id);
const stillRunning = 75;

const onceADay = `stamp=$1 today=$2
shift 2
[ "$(cat "$stamp" 2>/dev/null)" = "$today" ] && exit 0
"$@"
code=$?
[ "$code" = ${stillRunning} ] && exit 1
[ "$code" = 0 ] || exit "$code"
echo "$today" > "$stamp"`;

export type NightlyContext = { home: string; engineRoot: string | undefined; now: () => Date };

export async function nightlyCommand(args: string[], context: NightlyContext): Promise<number> {
  const [id, separator, ...command] = args;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || separator !== "--" || !command.length) throw new Error(usage);
  const now = context.now();
  if (now.getUTCHours() < nightWindowUtc.firstHour || now.getUTCHours() > nightWindowUtc.lastHour) return 0;
  const stamp = stampFile(context.home, id);
  await mkdir(dirname(stamp), { recursive: true });
  const once = ["/bin/sh", "-c", onceADay, "hedge-nightly", stamp, now.toISOString().slice(0, 10), ...engineCommand(command, context.engineRoot)];
  const git = await githubOverHttps(context.home, id);
  const code = await Bun.spawn(oneAtATime(`${stamp}.lock`, once), { stdio: ["ignore", "inherit", "inherit"], env: { ...Bun.env, ...git } }).exited;
  if (git.HEDGE_NIGHTLY_GITCONFIG) await rm(git.HEDGE_NIGHTLY_GITCONFIG, { force: true });
  return code === stillRunning ? 0 : code;
}

/** A nightly job runs while the SSH agent may be locked, so its fetches reach GitHub over https with the gh token. The rewrite comes before the global config, because Git keeps the first of two equal insteadOf matches. */
async function githubOverHttps(home: string, id: string): Promise<{ HEDGE_NIGHTLY_GITCONFIG?: string }> {
  const gh = Bun.which("gh", { PATH: Bun.env.PATH ?? "" });
  const xdg = Bun.env.XDG_CONFIG_HOME || join(home, ".config");
  if (!gh || Bun.env.GIT_CONFIG_GLOBAL !== undefined || !isAbsolute(xdg)) return {};
  const globals = [join(xdg, "git", "config"), join(home, ".gitconfig")];
  const sshUser = "git";
  const config = join(home, ".local/state/hedge/nightly-git", `${id}.${process.pid}.gitconfig`);
  const lines = ['[url "https://github.com/"]', "  insteadOf = https://github.com/", `  insteadOf = ${sshUser}@github.com:`, `  insteadOf = ssh://${sshUser}@github.com/`, ...globals.map((path) => `[include]\n  path = ${JSON.stringify(path)}`), '[protocol "https"]', "  allow = always", '[credential "https://github.com"]', "  helper =", `  helper = ${JSON.stringify(`!'${gh}' auth git-credential`)}`];
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, lines.join("\n") + "\n");
  return { HEDGE_NIGHTLY_GITCONFIG: config };
}

function oneAtATime(lock: string, command: string[]) {
  const flock = Bun.which("flock");
  return flock ? [flock, "-n", "-E", String(stillRunning), lock, ...command] : command;
}

import { quote } from "../hub/ssh.ts";
import type { Machine } from "./commands.ts";
import { repoName } from "./done.ts";

export type System = "linux" | "darwin";

export const neededTools = ["curl", "git", "tar", "sha256sum", "python3"];

export const boxProfile = "$HOME/.local/share/hedge/profile";
export const userBus = `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}";`;

const startsHere = "hedge-preflight";

export const preflightScript = [
  `echo ${startsHere};`,
  `printf 'system=%s\\n' "$(uname -s)";`,
  `[ "$(uname -s)" = Linux ] || exit 0;`,
  `printf 'arch=%s\\n' "$(uname -m)";`,
  `printf 'uid=%s\\nuser=%s\\n' "$(id -u)" "$(id -un)";`,
  `for t in ${neededTools.join(" ")}; do command -v "$t" >/dev/null 2>&1 || printf 'missing=%s\\n' "$t"; done;`,
  `printf 'systemd=%s\\n' "$(systemctl is-system-running 2>/dev/null)";`,
  `${userBus} systemctl --user show-environment >/dev/null 2>&1 && echo manager=yes;`,
  `l=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null) || l=; case "$l" in yes | no) ;; *) l=unknown ;; esac; printf 'linger=%s\\n' "$l";`,
  `[ ! -d "${boxProfile}/.git" ] || printf 'profile=%s\\n' "$(git -C "${boxProfile}" config --get remote.origin.url)";`,
  "exit 0",
].join(" ");

type Facts = { system: string; arch?: string; uid?: string; user?: string; missing: string[]; systemd?: string; manager: boolean; linger?: string; profile?: string };

export class RefusedTarget extends Error {}

export type PreflightContext = { profileUrl: string; rerun: string };

export async function preflight(box: Machine, host: string, context: PreflightContext): Promise<void> {
  const facts = factsFrom(await reach(box, host, ["sh", "-c", preflightScript], context.rerun));
  systemOf(host, facts.system);
  const refusal = sessionRefusal(host, facts) ?? otherProfile(host, facts.profile, context.profileUrl);
  if (refusal) throw new RefusedTarget(`${refusal} Then run ${context.rerun} again.`);
}

export async function readSystem(box: Machine, host: string): Promise<System> {
  return systemOf(host, (await reach(box, host, ["uname", "-s"])).trim());
}

async function reach(box: Machine, host: string, command: string[], rerun?: string) {
  const read = await box.exec(command);
  if (read.code !== 0) throw new RefusedTarget(`Hedge could not reach ${host} over SSH: ${read.output.trim()}${rerun ? ` Then run ${rerun} again.` : ""}`);
  return read.stdout;
}

function factsFrom(stdout: string): Facts {
  const all = stdout.split("\n");
  const lines = all.slice(all.lastIndexOf(startsHere) + 1).flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()] as const] : [];
  });
  const one = (key: string) => lines.find(([name]) => name === key)?.[1];
  return {
    system: one("system") ?? "",
    arch: one("arch"),
    uid: one("uid"),
    user: one("user"),
    missing: lines.filter(([name]) => name === "missing").map(([, value]) => value),
    systemd: one("systemd"),
    manager: one("manager") === "yes",
    linger: one("linger"),
    profile: one("profile"),
  };
}

function systemOf(host: string, system: string): System {
  if (system === "Linux") return "linux";
  if (system === "Darwin") throw new RefusedTarget(`${host} runs macOS. Adding a Mac is not built yet.`);
  const named = plainWord(system) ? system : "a system Hedge does not know";
  throw new RefusedTarget(`${host} runs ${named}. Hedge adds only Linux machines.`);
}

const bootedStates = ["running", "degraded", "starting", "initializing", "maintenance"];

function sessionRefusal(host: string, facts: Facts): string | undefined {
  const user = facts.user || "your user";
  if (!installableArchs.includes(facts.arch ?? "")) return `${host} runs on ${plainWord(facts.arch ?? "") ? facts.arch : "a processor Hedge does not know"}, and Hedge installs only on x86_64 and arm64 machines.`;
  if (facts.uid === "0") return `Hedge logs in to ${host} as root, and Hedge runs as a person's own user. Give ${host} an SSH name that logs in as your user.`;
  if (facts.missing.length) return `${host} has no ${and(facts.missing)}, which Hedge needs to install. Install ${facts.missing.length === 1 ? "it" : "them"} on ${host}.`;
  if (!bootedStates.includes(facts.systemd ?? "")) return `${host} does not run systemd, which T3 Code needs to run as a service there.`;
  const login = quote(user);
  const stillSilent = `When the manager still does not answer, install your system's systemd user-session support on ${host}.`;
  if (!facts.manager && facts.linger === "no") return `systemd's user manager for ${user} on ${host} does not answer over SSH, and lingering is off there. Run on ${host}: sudo loginctl enable-linger ${login}. ${stillSilent}`;
  if (!facts.manager && facts.linger !== "yes") return `systemd's user manager for ${user} on ${host} does not answer over SSH, and Hedge could not read whether lingering is on there. Run on ${host}: sudo loginctl enable-linger ${login}. That turns lingering on, whatever it is now. ${stillSilent}`;
  if (!facts.manager) return `systemd's user manager for ${user} on ${host} does not answer (systemctl --user), so T3 Code cannot run as a service there. Install your system's systemd user-session support on ${host}.`;
  return undefined;
}

function otherProfile(host: string, theirs: string | undefined, ours: string) {
  if (!theirs || sameRepo(theirs, ours)) return undefined;
  return `${host} already applies another profile, ${repoName(theirs)}, and Hedge does not replace it. Move ~/.local/share/hedge/profile on ${host} aside to add it to this Hedge.`;
}

const sameRepo = (one: string, other: string) => repoName(one).toLowerCase() === repoName(other).toLowerCase();

const installableArchs = ["x86_64", "amd64", "aarch64", "arm64"];

const plainWord = (word: string) => /^[A-Za-z0-9._-]{1,40}$/.test(word);

const and = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`);

import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadProfile, ProfileError, profileFrom, trackedBranch, validHost } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { hubUpdateLimitMs, overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { githubRepo } from "./done.ts";
import { yesNo } from "./questions.ts";
import { quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

type HubState = { hub: string } | { none: { branch: string; repo: string; devboxes: string[] } } | { unknown: string };

type FirstHubContext = { terminal: Pick<Terminal, "print">; machine: Machine; here: KnownMachine; host: string; asked?: { branch: string; repo: string } };

const noHubYet = (branch: string, host: string) => `· No hub is named yet on the ${branch} branch of your profile. hedge explain hub says what the hub is, and hedge hub place ${host} makes ${host} the hub.`;

export const hubUnknown = "· Hedge cannot tell whether a hub is named";

const hubLater = (host: string) => `· No hub yet. To make ${host} the hub later, run hedge hub place ${host} here. To make another machine the hub, run hedge hub here <its SSH name> on it, with the name your other machines reach it by, then hedge update on each machine that is not the hub.`;

const keepsHubWork = "· This Linux machine does the hub's work while no hub is named, and your profile does not list it among your machines, so a hub elsewhere would leave it without that work. To keep it, make this machine the hub: run hedge hub here <its SSH name> here.";

const loseHubWork = (here: KnownMachine, devboxes: string[]) => here.os === "linux" && !(here.name !== undefined && devboxes.includes(here.name));

const olderHubHere = "usage: hedge hub here [<ssh name>], or hedge hub status";

const profileFetchLimitMs = 60_000;

export async function hubState(here: KnownMachine, runner: Machine): Promise<HubState> {
  if (here.role === "hub") return { hub: here.name ?? "this machine" };
  if (here.profileDir === undefined) return { unknown: "this machine has no profile." };
  try {
    const named = hubHolder(await loadProfile(here.profileDir));
    return named ? { hub: named } : await publishedState(here.profileDir, runner);
  } catch (error) {
    if (error instanceof ProfileError) return { unknown: error.message };
    throw error;
  }
}

async function profileTarget(dir: string) {
  const git = defaultGit(dir);
  const tracked = await trackedBranch(git);
  if (!tracked) throw new ProfileError(`${dir} tracks no branch of a remote, so Hedge cannot tell which hub your other machines read. Set one with git -C ${quote(dir)} branch --set-upstream-to origin/<branch>.`);
  if (tracked.remote !== "origin") throw new ProfileError(`${dir} tracks ${tracked.branch} on ${tracked.remote}, but your other machines take the profile from origin, so Hedge cannot tell which hub they read.`);
  const prefix = await git(["rev-parse", "--show-prefix"]);
  if (!prefix.ok || prefix.output.trim()) throw new ProfileError(`${dir} is not the top folder of its Git repository, but your other machines read the profile at the top, so Hedge cannot tell which hub they read.`);
  const urls = await git(["config", "--get-all", "remote.origin.url"]);
  const [url, ...more] = urls.ok ? urls.output.split("\n") : [];
  const repo = url && !more.length ? githubRepo(url) : undefined;
  if (repo === undefined) throw new ProfileError(`${dir} has no single GitHub address for origin, so Hedge cannot tell which hub your other machines read.`);
  return { branch: tracked.branch, repo };
}

async function publishedState(dir: string, runner: Machine): Promise<HubState> {
  const git = defaultGit(dir);
  const { branch, repo } = await profileTarget(dir);
  const probe = `refs/hedge/hub-check/${crypto.randomUUID()}`;
  try {
    const fetched = await runner.exec(["git", "-C", dir, "fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:${probe}`], { timeoutMs: profileFetchLimitMs });
    if (fetched.code !== 0) throw new ProfileError(`${dir}: git fetch of ${branch} failed or took more than a minute, so Hedge cannot tell which hub origin names. Run git -C ${quote(dir)} fetch to see why.`);
    for (const name of [profileFileName, legacyProfileFileName]) {
      const file = await git(["show", `${probe}:${name}`]);
      if (!file.ok) continue;
      const published = publishedProfile(file.output, dir, name);
      const named = hubHolder(published);
      return named ? { hub: named } : { none: { branch, repo, devboxes: published.devboxes ?? [] } };
    }
    throw new ProfileError(`${dir}: origin holds no ${profileFileName} on ${branch}, so Hedge cannot tell which hub it names.`);
  } finally {
    await runner.exec(["git", "-C", dir, "update-ref", "-d", probe], { timeoutMs: profileFetchLimitMs });
  }
}

function publishedProfile(text: string, dir: string, name: string) {
  const unreadable = new ProfileError(`${dir}: the ${name} on origin is not a profile Hedge can read, so Hedge cannot tell which hub it names.`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unreadable;
  const file = value as Record<string, unknown>;
  if (file.devboxes !== undefined && !(Array.isArray(file.devboxes) && file.devboxes.every((host) => typeof host === "string" && validHost(host)))) throw unreadable;
  try {
    return profileFrom(file, dir);
  } catch (error) {
    if (error instanceof ProfileError) throw unreadable;
    throw error;
  }
}

export async function sayWhenNoHub(terminal: Terminal, here: KnownMachine, runner: Machine, host: string) {
  const state = await hubState(here, runner);
  if ("none" in state) terminal.print(loseHubWork(here, state.none.devboxes) ? keepsHubWork : noHubYet(state.none.branch, host));
  if ("unknown" in state) terminal.print(`${hubUnknown}: ${state.unknown}`);
}

export async function askFirstHub(terminal: Terminal, here: KnownMachine, devboxes: string[], host: string, color: boolean) {
  if (loseHubWork(here, devboxes)) return terminal.print(keepsHubWork), false;
  const [{ hubExplainer }, { explainerText }] = await Promise.all([import("../explain/hub.ts"), import("../explain/text.ts")]);
  terminal.print(explainerText(hubExplainer(), color));
  terminal.print("");
  if (await yesNo(terminal, `Make ${host}, the machine you add now, your hub? The hub should stay on, so its jobs never wait.`, true)) return true;
  terminal.print(hubLater(host));
  return false;
}

const placeAgain = (host: string) => `hedge hub place ${host} here`;

export async function placeFirstHub(context: FirstHubContext) {
  const { terminal, machine, here, host, asked } = context;
  terminal.print("");
  terminal.print(`▶ Make ${host} your hub`);
  const state = await hubState(here, machine);
  if ("hub" in state && state.hub !== host) return terminal.print(`· ${state.hub} is your hub already, so Hedge places no hub on ${host}. Run hedge update on this machine to take it.`), 0;
  const found = "hub" in state ? await placedTarget(here) : state;
  if ("unknown" in found) return terminal.print(`${hubUnknown}: ${found.unknown}`), terminal.print(`✗ Hedge placed no hub on ${host}. Fix that, then run ${placeAgain(host)}.`), 1;
  const { branch, repo } = "placed" in found ? found.placed : found.none;
  if ("none" in found && loseHubWork(here, found.none.devboxes)) return terminal.print(`✗ This Linux machine does the hub's work while no hub is named, and your profile does not list it among your machines, so a hub on ${host} would leave it without that work. Make this machine the hub with hedge hub here <its SSH name> instead.`), 1;
  if ("none" in found && !found.none.devboxes.includes(host)) return terminal.print(`✗ Your profile on origin does not list ${host} among your machines, so Hedge placed no hub there. Add it with hedge machine add ${host}, then run ${placeAgain(host)}.`), 1;
  if (asked !== undefined && asked.branch !== branch) return terminal.print(`✗ Your profile now tracks the ${branch} branch, not ${asked.branch}, the branch you answered for, so Hedge placed no hub on ${host}. To place it on ${branch}, run ${placeAgain(host)}.`), 1;
  if (asked !== undefined && asked.repo.toLowerCase() !== repo.toLowerCase()) return terminal.print(`✗ Your profile is now ${repo}, not ${asked.repo}, the profile you answered for, so Hedge placed no hub on ${host}. To place it in ${repo}, run ${placeAgain(host)}.`), 1;
  if ("placed" in found) terminal.print(`· ${host} is your hub already, so Hedge runs hedge hub here there again, in case an earlier placement stopped before its apply.`);
  const from = "none" in found && here.os === "linux" && here.name !== undefined ? ` --from ${quote(here.name)}` : "";
  const placed = await overSsh(machine, host).exec(["sh", "-c", `${userBus} hedge hub here ${quote(host)} --branch ${quote(branch)} --repo ${quote(repo)}${from}`], { timeoutMs: hubUpdateLimitMs });
  if (placed.code === 2 && placed.output.includes(olderHubHere)) return terminal.print(`✗ ${host} runs an older Hedge, which can replace a hub that another machine placed, so Hedge placed no hub there. Run hedge update on ${host}, after you point your profile at a newer engine if it pins an older one, then run ${placeAgain(host)}.`), 1;
  const said = placed.output.trimEnd();
  if (said) terminal.print(said);
  if (placed.code === 0) return terminal.print(`· ${host} is your hub now. Run hedge update on this machine, so it leaves the hub's jobs to ${host}.`), 0;
  terminal.print(`✗ hedge hub here on ${host} exited with ${placed.code}. ${said ? "Fix what it says above, then run" : "Run"} ${placeAgain(host)}; it checks the hub again before it places one.`);
  return 1;
}

async function placedTarget(here: KnownMachine) {
  try {
    return { placed: await profileTarget(here.profileDir!) };
  } catch (error) {
    if (error instanceof ProfileError) return { unknown: error.message };
    throw error;
  }
}

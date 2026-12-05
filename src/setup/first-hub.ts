import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadProfile, ProfileError, profileFrom } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { hubUpdateLimitMs, overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { yesNo } from "./questions.ts";
import { quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHubContext = { terminal: Terminal; machine: Machine; host: string; here: KnownMachine; applyHere(): Promise<number> };

export const noHubYet = "· No hub is named yet. hedge explain hub says what the hub is, and hedge hub here places it.";

export const hubUnknown = "· Hedge cannot tell whether a hub is named";

export const hubLater = (host: string) => `· No hub yet. To make another machine the hub, run hedge hub here <its SSH name> on it once the add is done, with the name your other machines reach it by, then hedge update on each machine that is not the hub, such as ${host} and this one.`;

const profileFetchLimitMs = 60_000;

export async function namedHub(machine: KnownMachine, runner: Machine) {
  const savedRole = machine.role === "hub" ? (machine.name ?? "this machine") : undefined;
  if (machine.profileDir === undefined) return savedRole;
  const published = hubHolder(await publishedProfile(machine.profileDir, runner));
  return published || (hubHolder(await loadProfile(machine.profileDir)) ? undefined : savedRole);
}

async function publishedProfile(dir: string, runner: Machine) {
  const git = defaultGit(dir);
  if (!(await git(["rev-parse", "--abbrev-ref", "@{upstream}"])).ok) {
    if ((await git(["remote"])).output.trim()) throw new ProfileError(`${dir} has a remote but no upstream branch, so Hedge cannot tell which hub its remote names. Set one with git -C ${quote(dir)} branch --set-upstream-to <remote>/<branch>, then try again.`);
    return loadProfile(dir);
  }
  if ((await runner.exec(["git", "-C", dir, "fetch", "-q"], { timeoutMs: profileFetchLimitMs })).code !== 0) throw new ProfileError(`${dir}: could not fetch its remote within a minute, so Hedge cannot tell which hub it names. Run git -C ${quote(dir)} fetch to see why, then try again.`);
  for (const name of [profileFileName, legacyProfileFileName]) {
    const file = await git(["show", `@{upstream}:${name}`]);
    if (file.ok) return profileFrom(parsed(file.output, `${dir}: the ${name} on its remote is not a JSON object, so Hedge cannot tell which hub it names.`), dir);
  }
  throw new ProfileError(`${dir}: its remote holds no ${profileFileName}, so Hedge cannot tell which hub it names.`);
}

function parsed(text: string, failure: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProfileError(failure);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ProfileError(failure);
  return value as Record<string, unknown>;
}

export async function sayWhenNoHub(terminal: Terminal, here: KnownMachine, runner: Machine) {
  try {
    if (!(await namedHub(here, runner))) terminal.print(noHubYet);
  } catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    terminal.print(`${hubUnknown}: ${error.message}`);
  }
}

export async function askFirstHub(terminal: Terminal, host: string, color: boolean): Promise<string | undefined> {
  const [{ hubExplainer }, { explainerText }] = await Promise.all([import("../explain/hub.ts"), import("../explain/text.ts")]);
  terminal.print(explainerText(hubExplainer(), color));
  terminal.print("");
  if (await yesNo(terminal, `Make ${host}, the machine you add now, your hub? It stays on, so the hub's jobs never wait.`, true)) return host;
  terminal.print(hubLater(host));
  return undefined;
}

export async function placeFirstHub(context: FirstHubContext) {
  const { terminal, host } = context;
  terminal.print("");
  const already = await namedHub(context.here, context.machine);
  if (already) return terminal.print(`· ${already} is your hub already, so Hedge places no other hub.`), 0;
  terminal.print(`▶ Make ${host} your hub`);
  const placed = await overSsh(context.machine, host).exec(["sh", "-c", `${userBus} hedge hub here ${quote(host)}`], { timeoutMs: hubUpdateLimitMs });
  if (placed.output.trim()) terminal.print(placed.output.trimEnd());
  if (placed.code === 0) return await leaveHubJobs(context);
  const published = await namedHub(context.here, context.machine);
  if (published === host) terminal.print(`· Your profile names ${host} the hub now. Fix what it says above, then run hedge apply on ${host}, and hedge update on this machine.`);
  else if (published) terminal.print(`· ${published} is your hub now, so Hedge places no other hub.`);
  else terminal.print(`✗ ${host} is not your hub yet${placed.output.trim() ? "" : `: hedge hub here exited with ${placed.code}`}. Fix what it says above, then run hedge hub here ${host} on ${host}, and hedge update on this machine.`);
  return 1;
}

async function leaveHubJobs(context: FirstHubContext) {
  const { terminal, host } = context;
  terminal.print(`▶ Apply your profile here, so this machine leaves the hub's jobs to ${host}`);
  let code = 1;
  try {
    code = (await pulled(context)) ? await context.applyHere() : 1;
  } finally {
    if (code !== 0) terminal.print(`· ${host} is your hub now. Once the failure is fixed, run hedge update on this machine.`);
  }
  return code;
}

async function pulled(context: FirstHubContext) {
  const dir = context.here.profileDir;
  if (dir === undefined) return true;
  const git = defaultGit(dir);
  if (!(await git(["rev-parse", "--abbrev-ref", "@{upstream}"])).ok) return true;
  if ((await context.machine.exec(["git", "-C", dir, "fetch", "-q"], { timeoutMs: profileFetchLimitMs })).code !== 0) {
    context.terminal.print(`✗ Hedge could not fetch the remote of ${dir} within a minute. Run git -C ${quote(dir)} fetch to see why.`);
    return false;
  }
  if ((await git(["rebase", "-q", "--no-autostash", "@{upstream}"])).ok) return true;
  await git(["rebase", "--abort"]);
  context.terminal.print(`✗ Hedge could not put the changes in ${dir} on top of the hub's commit. Run git -C ${quote(dir)} pull --rebase to see why.`);
  return false;
}

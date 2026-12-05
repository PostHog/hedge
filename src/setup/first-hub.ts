import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadProfile, ProfileError, profileFrom, pullProfile } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { hubUpdateLimitMs, overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { chooseFrom, yesNo } from "./questions.ts";
import { quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHubContext = { terminal: Terminal; machine: Machine; host: string; here: KnownMachine; applyHere(): Promise<number> };

export const noHubYet = "· No hub is named yet. hedge explain hub says what the hub is, and hedge hub here places it.";

export const hubUnknown = "· Hedge cannot tell whether a hub is named";

export const hubHereLater = (host: string) => `· To make this machine the hub, run hedge hub here <its SSH name> on it once the add is done, with the name your other machines reach it by, then hedge update on ${host}. Hedge places no hub now.`;

export const profileFetchLimitMs = 60_000;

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

export async function askFirstHub(terminal: Terminal, host: string, here: KnownMachine, color: boolean): Promise<string | undefined> {
  const mac = here.os === "darwin";
  const [{ hubExplainer }, { explainerText }] = await Promise.all([import("../explain/hub.ts"), import("../explain/text.ts")]);
  terminal.print(explainerText(hubExplainer(), color));
  terminal.print("");
  terminal.print("Which machine is your hub?");
  const hereLine = mac ? "This Mac. It sleeps when you close the lid, and the hub's jobs wait with it." : `This machine${here.name ? `, ${here.name}` : ""}.`;
  if ((await chooseFrom(terminal, [`${host}, the machine you add now. It stays on, so the hub's jobs never wait.`, hereLine], 0, host)) === 0) return host;
  if (!mac) return terminal.print(hubHereLater(host)), undefined;
  terminal.print("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.");
  if (await yesNo(terminal, `Make ${host} the hub instead?`, true)) return host;
  terminal.print("· No hub yet. Run hedge hub here on the machine that should be the hub.");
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
  if (context.here.profileDir !== undefined) await pullProfile(context.here.profileDir);
  const code = await context.applyHere();
  if (code !== 0) terminal.print(`· ${host} is your hub now. Fix what it says above, then run hedge apply on this machine.`);
  return code;
}

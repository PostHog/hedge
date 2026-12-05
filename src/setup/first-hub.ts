import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadProfile, ProfileError, profileFrom, pullProfile, validHost } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { hubUpdateLimitMs, overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { askUntil, chooseFrom, yesNo } from "./questions.ts";
import { quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHub = { name: string; here: boolean };

export type FirstHubContext = { terminal: Terminal; machine: Machine; host: string; here: KnownMachine; placeHere(name: string): Promise<number>; applyHere(): Promise<number> };

export const whoAmI = "id -un; hostname; cat /etc/machine-id 2>/dev/null; true";

export const noHubYet = "· No hub is named yet. hedge explain hub says what the hub is, and hedge hub here places it.";

export const hubUnknown = "· Hedge cannot tell whether a hub is named";

export async function namedHub(machine: KnownMachine) {
  const savedRole = machine.role === "hub" ? (machine.name ?? "this machine") : undefined;
  if (machine.profileDir === undefined) return savedRole;
  const published = hubHolder(await publishedProfile(machine.profileDir));
  return published || (hubHolder(await loadProfile(machine.profileDir)) ? undefined : savedRole);
}

export async function takenNames(machine: KnownMachine, host: string) {
  const listed = machine.profileDir === undefined ? [] : [...((await publishedProfile(machine.profileDir)).devboxes ?? []), ...((await loadProfile(machine.profileDir)).devboxes ?? [])];
  return [...new Set([host, ...listed])].filter((name) => name !== machine.name || name === host);
}

async function publishedProfile(dir: string) {
  const git = defaultGit(dir);
  if (!(await git(["rev-parse", "--abbrev-ref", "@{upstream}"])).ok) {
    if ((await git(["remote"])).output.trim()) throw new ProfileError(`${dir} has a remote but no upstream branch, so Hedge cannot tell which hub its remote names. Set one with git -C ${quote(dir)} branch --set-upstream-to <remote>/<branch>, then try again.`);
    return loadProfile(dir);
  }
  if (!(await git(["fetch", "-q"])).ok) throw new ProfileError(`${dir}: could not fetch its remote, so Hedge cannot tell which hub it names. Run git -C ${quote(dir)} fetch to see why, then try again.`);
  for (const name of [profileFileName, legacyProfileFileName]) {
    const file = await git(["show", `@{upstream}:${name}`]);
    if (file.ok) return profileFrom(parsed(file.output, `${dir}: the ${name} on its remote is not valid JSON, so Hedge cannot tell which hub it names.`), dir);
  }
  throw new ProfileError(`${dir}: its remote holds no ${profileFileName}, so Hedge cannot tell which hub it names.`);
}

function parsed(text: string, failure: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProfileError(failure);
  }
}

const lastLine = (output: string) => output.trim().split("\n").at(-1) ?? "";

export async function refuseUnpublishedHub(machine: KnownMachine) {
  const dir = machine.profileDir;
  if (dir === undefined) return;
  const local = hubHolder(await loadProfile(dir));
  if (!local || local === (await namedHub(machine))) return;
  throw new ProfileError(`${dir} names ${local} the hub in a commit that its remote lacks, so hedge machine add stops before it pushes that commit. See it with git -C ${quote(dir)} log @{upstream}..HEAD, then run hedge hub here ${local} on that machine; it says how to go on. Nothing changed.`);
}

export async function sayWhenNoHub(terminal: Terminal, here: KnownMachine) {
  try {
    if (!(await namedHub(here))) terminal.print(noHubYet);
  } catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    terminal.print(`${hubUnknown}: ${error.message}`);
  }
}

export async function askFirstHub(terminal: Terminal, host: string, here: KnownMachine, color: boolean): Promise<FirstHub | undefined> {
  const taken = await takenNames(here, host);
  const mac = here.os === "darwin";
  const [{ hubExplainer }, { explainerText }] = await Promise.all([import("../explain/hub.ts"), import("../explain/text.ts")]);
  terminal.print(explainerText(hubExplainer(), color));
  terminal.print("");
  terminal.print("Which machine is your hub?");
  const hereLine = mac ? "This Mac. It sleeps when you close the lid, and the hub's jobs wait with it." : `This machine${here.name ? `, ${here.name}` : ""}.`;
  const pick = await chooseFrom(terminal, [`${host}, the machine you add now. It stays on, so the hub's jobs never wait.`, hereLine], 0, host);
  if (pick === 0) return { name: host, here: false };
  if (!mac) return { name: await sshName(terminal, host, here.name, taken), here: true };
  terminal.print("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.");
  if (await yesNo(terminal, `Make ${host} the hub instead?`, true)) return { name: host, here: false };
  terminal.print("· No hub yet. Run hedge hub here on the machine that should be the hub.");
  return undefined;
}

function sshName(terminal: Terminal, host: string, saved: string | undefined, taken: string[]) {
  const fallback = saved && !taken.includes(saved) ? saved : undefined;
  const prompt = `The SSH name your other machines reach this machine by, not ${taken.join(" or ")}${fallback ? `. Press ↵ for ${fallback}` : ""}: `;
  return askUntil(terminal, prompt, (text) => {
    const name = text || fallback;
    return name && validHost(name) && !taken.includes(name) ? name : undefined;
  });
}

export async function placeFirstHub(hub: FirstHub, context: FirstHubContext) {
  const { terminal, host } = context;
  terminal.print("");
  const already = await namedHub(context.here);
  if (already) return terminal.print(`· ${already} is your hub already, so Hedge places no other hub.`), 0;
  if (hub.here && (await takenNames(context.here, host)).includes(hub.name)) return terminal.print(`✗ ${hub.name} is the name of another machine in your profile now, so Hedge does not place the hub. Run hedge machine add ${host} again and pick another name.`), 1;
  if (hub.here && !(await reachesHere(hub.name, context))) return 1;
  terminal.print(`▶ Make ${hub.name} your hub`);
  const code = hub.here ? await context.placeHere(hub.name) : await placeThere(hub.name, context);
  if (code === 0) return hub.here ? await updateNode(context) : await leaveHubJobs(hub.name, context);
  const published = await namedHub(context.here);
  const where = hub.here ? "this machine" : hub.name;
  const other = hub.here ? host : "this machine";
  if (published === hub.name) terminal.print(`· Your profile names ${hub.name} the hub now. Fix what it says above, then run hedge apply on ${where}, and hedge update on ${other}.`);
  else if (published) terminal.print(`· ${published} is your hub now, so Hedge places no other hub.`);
  else terminal.print(`✗ ${hub.name} is not your hub yet. Fix what it says above, then run hedge hub here ${hub.name} on ${where}, and hedge update on ${other}.`);
  return 1;
}

async function placeThere(name: string, { terminal, machine }: FirstHubContext) {
  const placed = await overSsh(machine, name).exec(["sh", "-c", `${userBus} hedge hub here ${quote(name)}`], { timeoutMs: hubUpdateLimitMs });
  if (placed.output.trim()) terminal.print(placed.output.trimEnd());
  return placed.code;
}

async function reachesHere(name: string, context: FirstHubContext) {
  const { terminal, host } = context;
  const here = await context.machine.exec(["sh", "-c", whoAmI]);
  const route = await overSsh(context.machine, host).exec(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", name, whoAmI], { timeoutMs: 30_000 });
  if (here.code === 0 && route.code === 0 && route.stdout.trim() === here.stdout.trim()) return true;
  const fix = `then run hedge machine add ${host} again. Hedge does not place the hub until then.`;
  if (route.code !== 0) terminal.print(`✗ ${host} cannot reach this machine as ${name} over SSH: ${lastLine(route.output) || `ssh exited with ${route.code}`}. Make ssh ${name} work on ${host}, ${fix}`);
  else terminal.print(`✗ On ${host}, ${name} reaches another machine or account, not ${here.stdout.trim().split("\n")[0] || "you"} on this machine. Point ${name} at this machine and account on ${host}, ${fix}`);
  return false;
}

async function leaveHubJobs(name: string, context: FirstHubContext) {
  const { terminal } = context;
  terminal.print(`▶ Apply your profile here, so this machine leaves the hub's jobs to ${name}`);
  if (context.here.profileDir !== undefined) await pullProfile(context.here.profileDir);
  const code = await context.applyHere();
  if (code !== 0) terminal.print(`· ${name} is your hub now. Fix what it says above, then run hedge apply on this machine.`);
  return code;
}

async function updateNode({ terminal, machine, host }: FirstHubContext) {
  terminal.print(`▶ ${host} takes the hub with hedge update there`);
  const updated = await overSsh(machine, host).exec(["sh", "-c", `${userBus} hedge update`], { timeoutMs: hubUpdateLimitMs });
  if (updated.code === 0) return terminal.print(`✓ ${host} took the hub: its hub jobs and credentials point at this machine now.`), 0;
  terminal.print(`✗ This machine is your hub, but ${host} could not take it: ${lastLine(updated.output) || `it exited with ${updated.code}`}. Fix that, then run hedge update on ${host}.`);
  return 1;
}

import { hostname } from "node:os";
import { profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadProfile, ProfileError, profileFrom, pullProfile, validHost } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { hubUpdateLimitMs, overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { askUntil, chooseFrom, yesNo } from "./questions.ts";
import { onHub, quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHub = { name: string; here: boolean };

export type FirstHubContext = { terminal: Terminal; machine: Machine; host: string; here: KnownMachine; placeHere(name: string): Promise<number>; applyHere(): Promise<number> };

export const noHubYet = "· No hub is named yet. hedge explain hub says what the hub is, and hedge hub here places it.";

export async function namedHub(machine: KnownMachine) {
  if (machine.role === "hub") return machine.name ?? "this machine";
  if (machine.profileDir === undefined) return undefined;
  return hubHolder(await publishedProfile(machine.profileDir));
}

async function publishedProfile(dir: string) {
  const git = defaultGit(dir);
  if (!(await git(["rev-parse", "--abbrev-ref", "@{upstream}"])).ok) return loadProfile(dir);
  const fetched = await git(["fetch", "-q"]);
  if (!fetched.ok) throw new ProfileError(`${dir}: could not read what its remote holds. ${lastLine(fetched.output)}`);
  const file = await git(["show", `@{upstream}:${profileFileName}`]);
  if (file.ok) return profileFrom(JSON.parse(file.output), dir);
  await pullProfile(dir);
  return loadProfile(dir);
}

const lastLine = (output: string) => output.trim().split("\n").at(-1) ?? "";

export async function askFirstHub(terminal: Terminal, host: string, here: KnownMachine, color: boolean): Promise<FirstHub | undefined> {
  const mac = here.os === "darwin";
  const [{ hubExplainer }, { explainerText }] = await Promise.all([import("../explain/hub.ts"), import("../explain/text.ts")]);
  terminal.print(explainerText(hubExplainer(), color));
  terminal.print("");
  terminal.print("Which machine is your hub?");
  const hereLine = mac ? "This Mac. It sleeps when you close the lid, and the hub's jobs wait with it." : `This machine${here.name ? `, ${here.name}` : ""}.`;
  const pick = await chooseFrom(terminal, [`${host}, the machine you add now. It stays on, so the hub's jobs never wait.`, hereLine], 0, host);
  if (pick === 0) return { name: host, here: false };
  if (!mac) return { name: await sshName(terminal, host, here.name), here: true };
  terminal.print("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.");
  if (await yesNo(terminal, `Make ${host} the hub instead?`, true)) return { name: host, here: false };
  terminal.print("· No hub yet. Run hedge hub here on the machine that should be the hub.");
  return undefined;
}

function sshName(terminal: Terminal, host: string, saved: string | undefined) {
  const fallback = saved === host ? undefined : saved;
  const prompt = `The SSH name your other machines reach this machine by, not ${host}${fallback ? `. Press ↵ for ${fallback}` : ""}: `;
  return askUntil(terminal, prompt, (text) => {
    const name = text || fallback;
    return name && validHost(name) && name !== host ? name : undefined;
  });
}

export async function placeFirstHub(hub: FirstHub, context: FirstHubContext) {
  const { terminal, host } = context;
  terminal.print("");
  const already = await namedHub(context.here);
  if (already) return terminal.print(`· ${already} is your hub already, so Hedge places no other hub.`), 0;
  if (hub.here && !(await reachesHere(hub.name, context))) return 1;
  terminal.print(`▶ Make ${hub.name} your hub`);
  const code = hub.here ? await context.placeHere(hub.name) : await overSsh(context.machine, hub.name).run(["sh", "-c", `${userBus} hedge hub here ${quote(hub.name)}`]);
  if (code === 0) return hub.here ? await updateNode(context) : await leaveHubJobs(hub.name, context);
  const published = await namedHub(context.here);
  const where = hub.here ? "this machine" : hub.name;
  if (published === hub.name) terminal.print(`· Your profile names ${hub.name} the hub now. Fix what it says above, then run hedge apply on ${where}.`);
  else if (published) terminal.print(`· ${published} is your hub now, so Hedge places no other hub.`);
  else terminal.print(`✗ ${hub.name} is not your hub yet. Fix what it says above, then run ${hub.here ? `hedge machine add ${host} again` : `hedge hub here ${hub.name} on ${hub.name}`}.`);
  return 1;
}

async function reachesHere(name: string, context: FirstHubContext) {
  const { terminal, host } = context;
  const route = await overSsh(context.machine, host).exec(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", name, "hostname"], { timeoutMs: 30_000 });
  const reached = route.stdout.trim();
  if (route.code === 0 && reached === hostname()) return true;
  const fix = `then run hedge machine add ${host} again. Hedge does not place the hub until then.`;
  if (route.code !== 0) terminal.print(`✗ ${host} cannot reach this machine as ${name} over SSH: ${lastLine(route.output) || `ssh exited with ${route.code}`}. Make ssh ${name} work on ${host}, ${fix}`);
  else terminal.print(`✗ On ${host}, ${name} reaches ${reached || "a machine without a name"}, not this machine, ${hostname()}. Point ${name} at this machine on ${host}, ${fix}`);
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
  const updated = await machine.exec(onHub(host, ["update"]), { timeoutMs: hubUpdateLimitMs });
  if (updated.code === 0) return terminal.print(`✓ ${host} took the hub: its hub jobs and credentials point at this machine now.`), 0;
  terminal.print(`· ${host} could not update: ${lastLine(updated.output) || `it exited with ${updated.code}`}. Run hedge update there; it takes the hub then.`);
  return 0;
}

import { hubHolder, loadProfile, pullProfile, validHost } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { overSsh } from "./devbox.ts";
import { userBus } from "./preflight.ts";
import { askUntil, chooseFrom, yesNo } from "./questions.ts";
import { quote } from "../hub/ssh.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHub = { name: string; here: boolean };

export type FirstHubContext = { terminal: Terminal; machine: Machine; host: string; here: KnownMachine; placeHere(name: string): Promise<number> };

export async function namedHub(machine: KnownMachine) {
  if (machine.role === "hub") return machine.name ?? "this machine";
  if (machine.profileDir === undefined) return undefined;
  await pullProfile(machine.profileDir);
  return hubHolder(await loadProfile(machine.profileDir));
}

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
  const { terminal } = context;
  terminal.print("");
  const already = await namedHub(context.here);
  if (already) return terminal.print(`· ${already} is your hub already, so Hedge places no other hub.`), 0;
  if (hub.here && (await overSsh(context.machine, context.host).exec(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", hub.name, "true"])).code !== 0) {
    terminal.print(`✗ ${context.host} cannot reach this machine as ${hub.name} over SSH, so Hedge does not place the hub. Add ${hub.name} to ~/.ssh/config on ${context.host}, then run hedge hub here ${hub.name} on this machine.`);
    return 1;
  }
  terminal.print(`▶ Make ${hub.name} your hub`);
  const code = hub.here ? await context.placeHere(hub.name) : await overSsh(context.machine, hub.name).run(["sh", "-c", `${userBus} hedge hub here ${quote(hub.name)}`]);
  if (code === 0) return 0;
  const where = hub.here ? "this machine" : hub.name;
  if ((await namedHub(context.here)) === hub.name) terminal.print(`· Your profile names ${hub.name} the hub now. Fix what it says above, then run hedge apply on ${where}.`);
  else terminal.print(`✗ ${hub.name} is not your hub yet. Fix what it says above, then run hedge hub here ${hub.name} on ${where}.`);
  return 1;
}

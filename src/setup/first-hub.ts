import { hubHolder, loadProfile, validHost } from "../profile/profile.ts";
import type { KnownMachine } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { overSsh } from "./devbox.ts";
import { chooseFrom, yesNo } from "./questions.ts";
import type { Terminal } from "./terminal.ts";

export type FirstHub = { name: string; here: boolean };

export type FirstHubContext = { terminal: Terminal; machine: Machine; placeHere(name: string): Promise<number> };

export async function hasHub(machine: KnownMachine) {
  if (machine.role === "hub") return true;
  return machine.profileDir !== undefined && hubHolder(await loadProfile(machine.profileDir)) !== undefined;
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
  if (!mac) return { name: await sshName(terminal, here.name), here: true };
  terminal.print("✗ A Mac cannot be the hub yet: Hedge runs the hub only on Linux.");
  if (await yesNo(terminal, `Make ${host} the hub instead?`, true)) return { name: host, here: false };
  terminal.print("· No hub yet. Run hedge hub here on the machine that should be the hub.");
  return undefined;
}

async function sshName(terminal: Terminal, saved: string | undefined) {
  const prompt = `The SSH name your other machines reach this machine by${saved ? `. Press ↵ for ${saved}` : ""}: `;
  for (;;) {
    const name = (await terminal.ask(prompt)) || saved;
    if (name && validHost(name)) return name;
  }
}

export async function placeFirstHub(hub: FirstHub, context: FirstHubContext) {
  context.terminal.print("");
  context.terminal.print(`▶ Make ${hub.name} your hub`);
  const code = hub.here ? await context.placeHere(hub.name) : await overSsh(context.machine, hub.name).run(["hedge", "hub", "here", hub.name]);
  if (code === 0) return 0;
  context.terminal.print(`✗ ${hub.name} is not your hub yet. Fix what it says above, then run hedge hub here ${hub.name} on ${hub.here ? "this machine" : hub.name}.`);
  return 1;
}

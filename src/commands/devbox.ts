import type { MachineFile, Plan } from "../pack/types.ts";
import { saveMachine, validHost } from "../profile/profile.ts";
import type { Machine } from "../setup/commands.ts";
import { balanceThreads } from "../setup/devbox-balance.ts";
import { removeDevbox } from "../setup/devbox-remove.ts";
import { addressHere, devboxSteps, hubSteps, isStepOf, type LeftStep, linkId, nameBox, overSsh, printLeftForYou, profileForBox, startedId, stepHost } from "../setup/devbox.ts";
import { askFirstHub, hubState, hubUnknown, placeFirstHub, sayWhenNoHub } from "../setup/first-hub.ts";
import { FlagError, refuseUnusableDevbox } from "../setup/flags.ts";
import { preflight } from "../setup/preflight.ts";
import { runSteps, type Step } from "../setup/runner.ts";
import { Stopped, type Terminal } from "../setup/terminal.ts";

export type DevboxCommandContext = { home: string; terminal: Terminal; machine: Machine; machineFile: MachineFile; plan: Plan; typed?: string; asksHub?: { color: boolean } };

const usage = (typed: string) => `usage: hedge ${typed}, hedge ${typed} add <ssh host>, hedge ${typed} remove <ssh host>, or hedge ${typed} address`;

/** Lists the devboxes, or makes an SSH host a devbox with the same steps setup runs. */
export async function devboxCommand(args: string[], context: DevboxCommandContext): Promise<number> {
  const { terminal, machineFile } = context;
  if (!args.length) {
    const hosts = machineFile.devboxes ?? [];
    terminal.print(hosts.length ? `Your devboxes: ${hosts.join(", ")}` : "No devbox yet.");
    for (const host of unfinishedAdds(machineFile)) terminal.print(notAddedYet(host));
    terminal.print("Add one with hedge machine add <ssh host>.");
    return 0;
  }
  const [action, host, ...rest] = args;
  if ((action !== "add" && action !== "remove") || !host || rest.length || !validHost(host)) throw new FlagError(usage(context.typed ?? "machine"));
  if (action === "remove") return await removeDevbox(host, context), 0;
  refuseUnusableDevbox(host);
  const box = overSsh(context.machine, host);
  const checks = { rerun: `hedge machine add ${host}`, profileUrl: (await profileForBox(context.machine, machineFile.profileDir)).url };
  await preflight(box, host, checks);
  const offersHub = context.plan.machine.name !== host;
  let placesHub: { branch: string; repo: string } | undefined;
  try {
    if (context.asksHub && offersHub) placesHub = await offerHub(context, host, context.asksHub.color);
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return stopped(terminal, host);
  }
  await nameBox(box, host);
  const remember = () => saveMachine(context.home, machineFile);
  const unsettled = new Set<string>();
  const hub = hubSteps(host, { terminal, machine: context.machine, profileDir: machineFile.profileDir, unsettled, ...(machineFile.name ? { self: machineFile.name } : {}) });
  const register: Step = {
    ...hub.register,
    async run() {
      await preflight(box, host, checks);
      const outcome = await hub.register.run();
      if (!machineFile.devboxes?.includes(host)) {
        machineFile.devboxes = [...(machineFile.devboxes ?? []), host];
        await remember();
      }
      return outcome;
    },
  };
  let left: LeftStep[] = [];
  const steps = () => [...devboxSteps(host, { terminal, machine: context.machine, nonInteractive: false, plan: context.plan.ai, models: context.plan.models, profile: () => profileForBox(context.machine, machineFile.profileDir), rerun: `hedge machine add ${host}`, register, leftForYou: (steps) => (left = [...left, ...steps]), ...(context.plan.engineRoot ? { engineRoot: context.plan.engineRoot } : {}) }), hub.link];
  machineFile.setup = { ...machineFile.setup, done: [...(machineFile.setup?.done ?? []).filter((id) => !isStepOf(host, id)), startedId(host)] };
  await remember();
  try {
    const result = await runSteps(steps, {
      terminal,
      done: machineFile.setup.done,
      async save(done) {
        machineFile.setup = { ...machineFile.setup, done: done.filter((id) => !unsettled.has(id) && id !== hub.register.id && id !== hub.link.id) };
        await remember();
      },
    });
    if (!result.finished) {
      terminal.print("");
      terminal.print(notAddedYet(host));
      return 2;
    }
    terminal.print("");
    terminal.print(`${host} is your devbox now. It runs your profile, and T3 Code here and there can reach each other.`);
    await balanceThreads(context);
    if (placesHub !== undefined) return await placeFirstHub({ terminal, machine: context.machine, here: context.plan.machine, host, asked: placesHub });
    if (!context.asksHub && offersHub) await sayWhenNoHub(terminal, context.plan.machine, context.machine, host);
    return 0;
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return stopped(terminal, host);
  } finally {
    printLeftForYou(terminal, host, left);
  }
}

async function offerHub(context: DevboxCommandContext, host: string, color: boolean) {
  const state = await hubState(context.plan.machine, context.machine);
  if ("unknown" in state) context.terminal.print(`${hubUnknown}: ${state.unknown}`);
  return "none" in state && (await askFirstHub(context.terminal, context.plan.machine, state.none.devboxes, host, color)) ? { branch: state.none.branch, repo: state.none.repo } : undefined;
}

function stopped(terminal: Terminal, host: string) {
  terminal.print("");
  terminal.print(`Stopped. Run hedge machine add ${host} again; it starts again from the start.`);
  return 130;
}

export const notAddedYet = (host: string) => `${host} is not added yet. Run hedge machine add ${host} to finish adding it.`;

export function unfinishedAdds(machineFile: MachineFile) {
  const done = machineFile.setup?.done ?? [];
  const hosts = new Set(done.flatMap((id) => stepHost(id) ?? []));
  return [...hosts].filter((host) => !done.includes(linkId(host)));
}

export const asksAddress = (args: string[]) => args.length === 1 && args[0] === "address";

export async function printAddress({ machine, terminal }: Pick<DevboxCommandContext, "machine" | "terminal">) {
  const here = await addressHere(machine, "hedge machine address");
  if (!here.on) throw new Error("T3 Connect is off on this machine. Turn it on with t3 up --connect.");
  if (!here.address) throw new Error("T3 Connect is on here, but T3 Code gives no tunnel address for this machine yet.");
  terminal.print(here.address);
  return 0;
}

import type { MachineFile, Plan } from "../pack/types.ts";
import { saveMachine, validHost } from "../profile/profile.ts";
import type { Machine } from "../setup/commands.ts";
import { balanceThreads } from "../setup/devbox-balance.ts";
import { removeDevbox } from "../setup/devbox-remove.ts";
import { addressHere, devboxSteps, hubSteps, isStepOf, type LeftStep, linkId, nameBox, overSsh, printLeftForYou, profileForBox, registerId, startedId, stepHost } from "../setup/devbox.ts";
import { FlagError, refuseUnusableDevbox } from "../setup/flags.ts";
import { preflight } from "../setup/preflight.ts";
import { runSteps, type Step } from "../setup/runner.ts";
import { Stopped, type Terminal } from "../setup/terminal.ts";

export type DevboxCommandContext = { home: string; terminal: Terminal; machine: Machine; machineFile: MachineFile; plan: Plan };

const usage = "usage: hedge machine, hedge machine add <ssh host>, hedge machine remove <ssh host>, or hedge machine address";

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
  if ((action !== "add" && action !== "remove") || !host || rest.length || !validHost(host)) throw new FlagError(usage);
  if (action === "remove") return await removeDevbox(host, context), 0;
  refuseUnusableDevbox(host);
  const box = overSsh(context.machine, host);
  await preflight(box, host, { rerun: `hedge machine add ${host}`, profileUrl: (await profileForBox(context.machine, machineFile.profileDir)).url });
  await nameBox(box, host);
  const remember = () => saveMachine(context.home, machineFile);
  const unsettled = new Set<string>();
  const hub = hubSteps(host, { terminal, machine: context.machine, profileDir: machineFile.profileDir, unsettled, ...(machineFile.name ? { self: machineFile.name } : {}) });
  const register: Step = {
    ...hub.register,
    async run() {
      if (!machineFile.devboxes?.includes(host)) {
        machineFile.devboxes = [...(machineFile.devboxes ?? []), host];
        await remember();
      }
      return hub.register.run();
    },
  };
  let left: LeftStep[] = [];
  const steps = () => [...devboxSteps(host, { terminal, machine: context.machine, nonInteractive: false, plan: context.plan.ai, models: context.plan.models, profile: () => profileForBox(context.machine, machineFile.profileDir), rerun: `hedge machine add ${host}`, register, leftForYou: (steps) => (left = [...left, ...steps]), ...(context.plan.engineRoot ? { engineRoot: context.plan.engineRoot } : {}) }), hub.link];
  const done = machineFile.setup?.done ?? [];
  const fresh = done.includes(linkId(host)) ? done.filter((id) => !isStepOf(host, id)) : done;
  if (!fresh.includes(startedId(host))) {
    machineFile.setup = { ...machineFile.setup, done: [...fresh, startedId(host)] };
    await remember();
  }
  try {
    const result = await runSteps(steps, {
      terminal,
      done: (machineFile.setup?.done ?? []).filter((id) => id !== `devbox:${host}:coder` && id !== registerId(host)),
      async save(done) {
        machineFile.setup = { ...machineFile.setup, done: done.filter((id) => !unsettled.has(id)) };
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
    return 0;
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    terminal.print("");
    terminal.print(`Stopped. Run hedge machine add ${host} again to pick up where it stopped.`);
    return 130;
  } finally {
    printLeftForYou(terminal, host, left);
  }
}

const notAddedYet = (host: string) => `${host} is not added yet. Run hedge machine add ${host} to finish adding it.`;

function unfinishedAdds(machineFile: MachineFile) {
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

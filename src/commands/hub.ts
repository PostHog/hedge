import type { CommandRunner } from "../adapters/run.ts";
import { HandoffRefused, placeLedger, prepareLedger } from "../hub/ledger-handoff.ts";
import { saveMachine, validHost } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import { type ChangeContext, saveAndApply } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string; ssh: CommandRunner };

function ledgerHolder({ profile, plan }: HubContext, name: string) {
  const alias = plan.settings["hub.alias"];
  const holder = profile.hub ?? (plan.machine.role === "hub" ? plan.machine.name : typeof alias === "string" ? alias : undefined);
  return holder === name || holder === plan.machine.name ? undefined : holder;
}

/** Names this machine the hub in the profile, or shows this machine's name and the hub. */
export async function hubCommand(args: string[], context: HubContext): Promise<number> {
  const { machine } = context.plan;
  const [action, name = machine.name, ...rest] = args;
  if (action === "status" && args.length === 1) {
    context.print(`This machine: ${machine.name ?? "not named"}, ${machine.role === "hub" ? "the hub" : `a ${machine.role}`}.`);
    context.print(context.profile.hub ? `The hub: ${context.profile.hub}.` : "The hub: not named. Run hedge hub here on the machine that should be the hub.");
    return 0;
  }
  if (action !== "here" || !name || rest.length || !validHost(name)) throw new FlagError(usage);
  const holder = ledgerHolder(context, name);
  const prober = holder ?? context.profile.devboxes?.find((member) => member !== name && member !== machine.name);
  try {
    await prepareLedger({ home: context.home, candidate: name, holder, prober, ssh: context.ssh, print: context.print });
  } catch (error) {
    if (!(error instanceof HandoffRefused)) throw error;
    context.print(`✗ ${error.message}. ${context.profile.hub ? `The hub stays ${context.profile.hub}` : "The profile names no hub yet"}, and nothing changed.`);
    return 1;
  }
  await placeLedger(context.home);
  const saved = () => saveMachine(context.home, { ...machine, name });
  return saveAndApply(context, { hub: name, systems: { ...context.profile.systems, [name]: machine.os } }, `the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"},`, saved);
}

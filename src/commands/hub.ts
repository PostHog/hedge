import type { CommandRunner } from "../adapters/run.ts";
import { checkStaged, dropStaged, finishPublishedMove, HandoffRefused, type LedgerMove, oneMoveAtATime, placeLedger, prepareLedger, stagedPath } from "../hub/ledger-handoff.ts";
import { dropUnpushedSave, profileHead, saveMachine, validHost } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import { type ChangeContext, saveAndApply } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string; ssh: CommandRunner };

function ledgerHolder({ profile, plan }: HubContext, name: string) {
  const alias = plan.settings["hub.alias"];
  const holder = profile.hub ?? (plan.machine.role === "hub" || typeof alias !== "string" ? undefined : alias);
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
  try {
    return await oneMoveAtATime(context.home, () => moveHere(context, name));
  } catch (error) {
    if (!(error instanceof HandoffRefused)) throw error;
    context.print(`✗ ${error.message}. ${context.profile.hub ? `The hub stays ${context.profile.hub}` : "The profile names no hub yet"}, and nothing changed.`);
    return 1;
  }
}

async function moveHere(context: HubContext, name: string) {
  const { machine } = context.plan;
  const holder = ledgerHolder(context, name);
  if (!holder) await finishPublishedMove(context.home);
  const probers = holder ? [holder] : (context.profile.devboxes ?? []).filter((member) => member !== name && member !== machine.name);
  const move: LedgerMove = { home: context.home, candidate: name, holder, probers, ssh: context.ssh, print: context.print };
  if (context.profile.hub !== name || machine.name !== name) await prepareLedger(move);
  const before = await profileHead(context.profileDir);
  let published = false;
  const saved = async () => {
    published = true;
    await placeLedger(move);
    await saveMachine(context.home, { ...machine, name });
  };
  try {
    await checkStaged(move);
    return await saveAndApply(context, { hub: name, systems: { ...context.profile.systems, [name]: machine.os } }, `the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"},`, saved);
  } catch (error) {
    if (published && error instanceof HandoffRefused) {
      context.print(`✗ ${error.message}. The profile names ${name} as the hub now, and the copy waits at ${stagedPath(context.home)}.`);
      return 1;
    }
    if (!published) await Promise.all([dropUnpushedSave(context.profileDir, before), dropStaged(context.home)]);
    throw error;
  }
}

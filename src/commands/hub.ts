import type { CommandRunner } from "../adapters/run.ts";
import { checkLedger, HandoffRefused, oneMoveAtATime } from "../hub/ledger-handoff.ts";
import { ProfileError, type ProfileTip, profileTip, publishHub, saveMachine, validHost } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import type { ChangeContext } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string; ssh: CommandRunner };

function otherHub({ profile, plan }: HubContext, name: string) {
  const alias = plan.settings["hub.alias"];
  const hub = profile.hub ?? (plan.machine.role === "hub" || typeof alias !== "string" ? undefined : alias);
  return hub === name || hub === plan.machine.name ? undefined : hub;
}

/** Names this machine the first hub in the profile, or shows this machine's name and the hub. */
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
    const start = { ...(await profileTip(context.profileDir)), hub: context.profile.hub };
    const hub = otherHub(context, name);
    if (hub) return context.print(`✗ ${hub} is the hub already, and moving an existing hub is not supported yet. The hub stays ${hub}, and nothing changed.`), 1;
    return await oneMoveAtATime(context.home, () => placeHere(context, name, start));
  } catch (error) {
    if (error instanceof ProfileError) return context.print(`✗ ${error.message}`), 1;
    if (!(error instanceof HandoffRefused)) throw error;
    context.print(`✗ ${error.message}. ${context.profile.hub ? `The hub stays ${context.profile.hub}` : "The profile names no hub yet"}, and nothing changed.`);
    return 1;
  }
}

async function placeHere(context: HubContext, name: string, start: ProfileTip) {
  const { machine } = context.plan;
  const probers = (context.profile.devboxes ?? []).filter((member) => member !== name && member !== machine.name);
  if (context.profile.hub !== name || machine.name !== name) await checkLedger({ home: context.home, candidate: name, probers, ssh: context.ssh, print: context.print });
  if (!(await publishHub(context.profileDir, start, name, machine.os))) return context.print(`✓ Published the hub, ${name}, in your profile. ${context.profileDir} changed while it was pushed, so this machine takes the hub at its next pull. Run hedge hub here again.`), 1;
  context.print(`✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.`);
  await saveMachine(context.home, { ...machine, name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

import type { CommandRunner } from "../adapters/run.ts";
import { checkLedger, HandoffRefused, oneMoveAtATime } from "../hub/ledger-handoff.ts";
import { hubAlready, otherHub, ProfileError, type ProfileTip, profileTip, publishHub, saveMachine, validHost } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import type { ChangeContext } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string; ssh: CommandRunner };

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
    const start = await profileTip(context.profileDir);
    const hub = otherHub(start.profile, name, machine);
    if (hub) return context.print(`✗ ${hubAlready(hub)}`), 1;
    return await oneMoveAtATime(context.home, () => placeHere(context, name, start)).catch((error) => refused(context, error, start.profile.hub));
  } catch (error) {
    if (error instanceof ProfileError) return context.print(`✗ ${error.message}`), 1;
    throw error;
  }
}

function refused(context: HubContext, error: unknown, hub: unknown) {
  if (!(error instanceof HandoffRefused)) throw error;
  context.print(`✗ ${error.message}. ${typeof hub === "string" ? `The hub stays ${hub}` : "The profile names no hub yet"}, and nothing changed.`);
  return 1;
}

async function placeHere(context: HubContext, name: string, start: ProfileTip) {
  const { machine } = context.plan;
  const members = (start.profile.devboxes as string[] | undefined) ?? [];
  const probers = members.filter((member) => member !== name && member !== machine.name);
  if (start.profile.hub !== name || machine.name !== name) await checkLedger({ home: context.home, candidate: name, probers, ssh: context.ssh, print: context.print });
  const published = await publishHub(context.profileDir, start, name, machine);
  const dir = context.profileDir;
  if (published === "branch moved") return context.print(`✓ Published the hub, ${name}, in your profile. ${dir} changed while it was pushed, so this machine takes the hub at its next pull. Run hedge hub here again.`), 1;
  if (published === "files moved") return context.print(`✓ Published the hub, ${name}, in your profile. ${dir} changed while its files moved to the hub. Look at it with git -C ${dir} status, then run hedge hub here again.`), 1;
  context.print(`✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.`);
  await saveMachine(context.home, { ...machine, name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

import type { CommandRunner } from "../adapters/run.ts";
import { confirmHolderStopped, HandoffRefused, type LedgerMove, oneMoveAtATime, placeLedger, prepareLedger, resumeHolderWrites, stopHolderWrites, stoppedForMove, takeBack } from "../hub/ledger-handoff.ts";
import { onHost } from "../hub/ssh.ts";
import { hasUnpushedCommits, publishedHub, saveMachine, validHost } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import { type ChangeContext, saveAndApply } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string; ssh: CommandRunner };

function ledgerHolder({ profile, plan }: HubContext, name: string) {
  const alias = plan.settings["hub.alias"];
  const holder = profile.hub ?? (plan.machine.role === "hub" || typeof alias !== "string" ? undefined : alias);
  return holder === name || holder === plan.machine.name ? undefined : holder;
}

const updateDeadline = 600_000;

async function updateMembers(context: HubContext, members: string[]) {
  for (const member of members) {
    if (!validHost(member)) {
      context.print(`✗ ${member} is not an SSH host name, so it did not run hedge update. Run hedge update there.`);
      continue;
    }
    const answer = await context.ssh(onHost(member, ["update"]), { signal: AbortSignal.timeout(updateDeadline) });
    context.print(answer.code === 0 ? `✓ ${member} ran hedge update.` : `✗ ${member} did not run hedge update (exit ${answer.code}). Run hedge update there.`);
  }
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

async function refuseUnpushed({ profileDir, profile, ssh }: HubContext) {
  if (!(await hasUnpushedCommits(profileDir))) return;
  const published = await publishedHub(profileDir);
  const old = typeof published === "string" && validHost(published) ? published : undefined;
  if (profile.hub !== undefined && profile.hub !== published) {
    const unpublished = `This machine's profile, ${profileDir}, names ${profile.hub} the hub in a commit that its remote lacks`;
    if (old && (await stoppedForMove(ssh, old, profile.hub))) throw new HandoffRefused(`${unpublished}, and ${old} takes no decisions for this move. Push it with git -C ${profileDir} push and run hedge hub here again to finish the move, or drop it and run hedge hub here on ${old} to take the move back`);
    throw new HandoffRefused(`${unpublished}, and ${old ?? "the hub"} may have taken decisions since. Drop that commit, then run hedge hub here again`);
  }
  throw new HandoffRefused(`This machine's profile, ${profileDir}, has commits that its remote lacks. Push them with git -C ${profileDir} push, or drop them, then run hedge hub here again`);
}

async function moveHere(context: HubContext, name: string) {
  const { machine } = context.plan;
  await refuseUnpushed(context);
  const holder = ledgerHolder(context, name);
  if (!holder) {
    const back = await takeBack(context.home);
    if (back) context.print(`✓ This machine takes decisions again; it had stopped them for a move to ${back}.`);
  }
  const devboxes = context.profile.devboxes ?? [];
  const probers = holder ? [holder] : devboxes.filter((member) => member !== name && member !== machine.name);
  const move: LedgerMove = { home: context.home, candidate: name, holder, probers, ssh: context.ssh, print: context.print };
  if (context.profile.hub !== name || machine.name !== name) await prepareLedger(move);
  const resume = async () => { if (holder) await resumeHolderWrites({ ...move, holder }); };
  if (holder) await stopHolderWrites({ ...move, holder });
  const placed = await placeLedger(move).catch(async (error: unknown) => { await resume(); throw error; });
  const members = holder && !devboxes.includes(holder) ? [...devboxes, holder] : devboxes;
  let published = false;
  const saved = async () => {
    published = true;
    await saveMachine(context.home, { ...machine, name });
    if (await takeBack(context.home)) context.print("✓ This machine takes decisions.");
  };
  try {
    if (holder && placed !== undefined) await confirmHolderStopped({ ...move, holder }, placed);
    const code = await saveAndApply(context, { hub: name, systems: { ...context.profile.systems, [name]: machine.os }, ...(members.length ? { devboxes: members } : {}) }, `the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"},`, saved);
    await updateMembers(context, members.filter((member) => member !== name && member !== machine.name));
    return code;
  } catch (error) {
    if (published || !(error instanceof Error)) throw error;
    context.print(`✗ Could not publish the hub: ${error.message}`);
    if (holder && (await hasUnpushedCommits(context.profileDir))) context.print(`${holder} takes no decisions while this machine's profile holds the move's commit. Push it with git -C ${context.profileDir} push and run hedge hub here again to finish the move, or drop it and run hedge hub here on ${holder} to take the move back.`);
    else await resume();
    return 1;
  }
}

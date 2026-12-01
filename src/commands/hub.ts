import type { CommandRunner } from "../adapters/run.ts";
import { checkLedger, HandoffRefused, oneMoveAtATime } from "../hub/ledger-handoff.ts";
import { defaultGit, hubAlready, hubAt, hubHolder, loadMachine, loadProfile, otherHub, ProfileError, pullProfile, pushedHub, saveAnswers, saveMachine, validHost } from "../profile/profile.ts";
import type { Profile } from "../pack/types.ts";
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
    await pullProfile(context.profileDir);
    const profile = await loadProfile(context.profileDir);
    const saved = (await loadMachine(context.home))?.role;
    const hub = otherHub(profile, name, { name: machine.name, role: saved ?? machine.role });
    if (hub) return context.print(`✗ ${hubAlready(hub)}`), 1;
    const pushed = await pushedHub(context.profileDir);
    const rerun = pushed === name && machine.name === name;
    if (rerun && saved !== "hub") return context.print(`✗ ${hubAlready(name)}`), 1;
    return await oneMoveAtATime(context.home, () => placeHere(context, name, profile, rerun)).catch((error) => refused(context, error, pushed));
  } catch (error) {
    if (error instanceof ProfileError) return context.print(`✗ ${error.message}`), 1;
    throw error;
  }
}

function refused(context: HubContext, error: unknown, hub: string | undefined) {
  if (!(error instanceof HandoffRefused)) throw error;
  context.print(`✗ ${error.message}. ${hub ? `The hub stays ${hub}` : "The profile names no hub yet"}, and nothing changed.`);
  return 1;
}

async function placeHere(context: HubContext, name: string, profile: Profile, rerun: boolean) {
  const { machine } = context.plan;
  const dir = context.profileDir;
  if (!rerun) await checkFromMembers(context, name, profile);
  if (hubHolder(await loadProfile(dir)) !== hubHolder(profile)) throw new ProfileError(`${dir} changed while hedge hub here ran. Run hedge hub here again.`);
  await saveOrTakeBack(dir, name, { hub: name, systems: { ...profile.systems, [name]: machine.os } });
  context.print(`✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.`);
  await saveMachine(context.home, { ...machine, name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

async function saveOrTakeBack(dir: string, name: string, answers: Pick<Profile, "hub" | "systems">) {
  const git = defaultGit(dir);
  const before = await git(["rev-parse", "HEAD"]);
  try { await saveAnswers(dir, answers, { push: true }); }
  catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    if ((await git(["rev-parse", "HEAD"])).output === before.output || (await git(["merge-base", "--is-ancestor", "HEAD", "@{upstream}"])).ok) throw error;
    const catchUp = `Run git -C ${dir} pull --rebase.`;
    if ((await hubAt(dir, "HEAD")) !== name || (await hubAt(dir, "HEAD~1")) === name) throw new ProfileError(`${error.message} ${dir} has commits that its remote lacks, and hedge hub here left them as they are. ${catchUp}`);
    if (!(await git(["reset", "-q", "--keep", "HEAD~1"])).ok) throw new ProfileError(`${error.message} The hub's commit stays in ${dir}, since its changes block taking it back. ${catchUp}`);
    throw new ProfileError(`${error.message} Took the hub's commit back out of ${dir}, so the profile names no hub yet.`);
  }
}

async function checkFromMembers(context: HubContext, name: string, profile: Profile) {
  const members = profile.devboxes ?? [];
  const skipped = members.filter((member) => !validHost(member));
  const probers = members.filter((member) => validHost(member) && member !== name && member !== context.plan.machine.name);
  if (skipped.length && !probers.length) throw new HandoffRefused(`No member can check the ledger: ${skipped.join(", ")} ${skipped.length === 1 ? "is not an SSH host name" : "are not SSH host names"}. Fix devboxes in your profile, then run hedge hub here again`);
  for (const member of skipped) context.print(`Note: skipped the member ${member}, since it is not an SSH host name.`);
  await checkLedger({ home: context.home, candidate: name, probers, ssh: context.ssh, print: context.print });
}

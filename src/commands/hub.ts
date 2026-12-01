import { basename } from "node:path";
import { quote } from "../hub/ssh.ts";
import { profileFile } from "../legacy.ts";
import { defaultGit, hubAlready, hubHolder, loadMachine, loadProfile, otherHub, ProfileError, pullAnswers, pullProfile, pushedHub, pushProfile, saveAnswers, saveMachine, validHost } from "../profile/profile.ts";
import type { Profile } from "../pack/types.ts";
import { FlagError } from "../setup/flags.ts";
import type { ChangeContext } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string };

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
  const dir = context.profileDir;
  try {
    await pullProfile(dir);
    const unpushed = Number((await defaultGit(dir)(["rev-list", "--count", "@{upstream}..HEAD"])).output);
    if (unpushed > 0) return context.print(`✗ ${dir} has ${unpushed === 1 ? "1 commit" : `${unpushed} commits`} that its remote lacks. Push ${unpushed === 1 ? "it" : "them"} with git -C ${quote(dir)} push, or drop ${unpushed === 1 ? "it" : "them"} with git -C ${quote(dir)} reset --keep @{upstream}, then run hedge hub here again. Nothing changed.`), 1;
    const profile = await loadProfile(dir);
    const saved = (await loadMachine(context.home))?.role;
    const hub = otherHub(profile, name, { name: machine.name, role: saved ?? machine.role });
    if (hub) return context.print(`✗ ${hubAlready(hub)}`), 1;
    if ((await pushedHub(dir)) === name && machine.name === name && saved !== "hub") return context.print(`✗ The profile names ${name} the hub already, and this machine's file does not hold the hub role. If this is ${name} and a hedge hub here stopped after its push, run hedge apply; it saves the role. Nothing changed.`), 1;
    return await placeHere(context, name, profile);
  } catch (error) {
    if (error instanceof ProfileError) return context.print(`✗ ${error.message}`), 1;
    throw error;
  }
}

async function placeHere(context: HubContext, name: string, profile: Profile) {
  const { machine } = context.plan;
  const dir = context.profileDir;
  const answers = { hub: name, systems: { ...profile.systems, [name]: machine.os } };
  await pullAnswers(dir, answers);
  if (hubHolder(await loadProfile(dir)) !== hubHolder(profile)) throw new ProfileError(`${dir} changed while hedge hub here ran. Run hedge hub here again.`);
  await pushOrName(dir, name, await saveAnswers(dir, answers));
  context.print(`✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.`);
  await saveMachine(context.home, { ...machine, name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

async function pushOrName(dir: string, name: string, committed: boolean) {
  try { await pushProfile(dir); }
  catch (error) {
    if (!(error instanceof ProfileError) || !committed) throw error;
    const commit = (await defaultGit(dir)(["log", "-1", "--format=%h", "@{upstream}..HEAD", "--", basename(profileFile(dir))])).output;
    throw new ProfileError(`${error.message} The commit ${commit} naming ${name} the hub is in ${dir} but not on its remote. To publish it later, run git -C ${quote(dir)} pull --rebase && git -C ${quote(dir)} push; to drop it, run git -C ${quote(dir)} reset --keep ${commit}~1 while it is the newest commit. Then run hedge hub here again.`);
  }
}

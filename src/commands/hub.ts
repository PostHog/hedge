import { basename } from "node:path";
import { quote } from "../hub/ssh.ts";
import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { defaultGit, hubHolder, loadMachine, loadProfile, ProfileError, pullAnswers, pullProfile, pushProfile, saveAnswers, saveMachine, validHost } from "../profile/profile.ts";
import type { Profile } from "../pack/types.ts";
import { FlagError } from "../setup/flags.ts";
import type { ChangeContext } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>], or hedge hub status";

type HubContext = ChangeContext & { home: string };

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
  const git = defaultGit(dir);
  try {
    if (!(await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])).ok) return context.print(`✗ ${dir} has no upstream branch, so hedge hub here cannot tell what its remote holds. Set one with git -C ${quote(dir)} branch --set-upstream-to ${quote(await upstreamGuess(git))}, then run hedge hub here again. Nothing changed.`), 1;
    const unsaved = await git(["status", "--porcelain", "--untracked-files=all", "--", profileFileName, legacyProfileFileName]);
    if (!unsaved.ok || unsaved.output) return context.print(`✗ ${dir} holds profile files that are untracked or not committed: ${unsaved.ok ? unsaved.output.split("\n").map((line) => basename(line.slice(3))).join(", ") : unsaved.output}. Commit or discard them, then run hedge hub here again. Nothing changed.`), 1;
    await pullProfile(dir);
    const pulled = `The pull brought ${dir} up to date, and nothing else changed.`;
    const ahead = await git(["rev-list", "--count", "@{upstream}..HEAD"]);
    if (!ahead.ok || !/^\d+$/.test(ahead.output)) return context.print(`✗ hedge hub here could not count the commits that the remote of ${dir} lacks. Check git -C ${quote(dir)} status, then run hedge hub here again. ${pulled}`), 1;
    const unpushed = Number(ahead.output);
    if (unpushed > 0) return context.print(`✗ ${dir} has ${unpushed === 1 ? "1 commit" : `${unpushed} commits`} that its remote lacks. Check ${unpushed === 1 ? "it" : "them"} with git -C ${quote(dir)} log @{upstream}..HEAD; to drop ${unpushed === 1 ? "it" : "them"}, run git -C ${quote(dir)} reset --keep @{upstream}, then run hedge hub here again. ${pulled}`), 1;
    const profile = await loadProfile(dir);
    const hub = hubHolder(profile);
    const thisHub = hub === name && hub === machine.name;
    const hubRole = (await loadMachine(context.home))?.role === "hub";
    if (hub && thisHub && !hubRole) return context.print(profile.hub ? `✗ The profile names ${name} the hub already, and this machine's file does not hold the hub role. If this is ${name} and a hedge hub here stopped after its push, run hedge apply; it saves the role. ${pulled}` : `✗ The Hub pack's hub.alias names ${name} the hub already, and this machine's file does not hold the hub role. ${pulled}`), 1;
    if (hub && !thisHub) return context.print(`✗ ${hub} is the hub already, and moving an existing hub is not supported yet. The hub stays ${hub}. ${pulled}`), 1;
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
  const saved = await saveAnswers(dir, answers) ? (await defaultGit(dir)(["rev-parse", "--short", "HEAD"])).output : undefined;
  await pushOrName(dir, name, saved);
  context.print(`✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.`);
  await saveMachine(context.home, { ...machine, name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

async function pushOrName(dir: string, name: string, saved: string | undefined) {
  try { await pushProfile(dir); }
  catch (error) {
    if (!(error instanceof ProfileError) || !saved || !/^[0-9a-f]+$/.test(saved)) throw error;
    const head = await defaultGit(dir)(["rev-parse", "--short", "HEAD"]);
    const kept = `${error.message} The commit ${saved} naming ${name} the hub is in ${dir} but not on its remote`;
    if (head.ok && head.output === saved) throw new ProfileError(`${kept}. To drop it, run git -C ${quote(dir)} reset --keep ${saved}~1 while it is the newest commit, then run hedge hub here again.`);
    throw new ProfileError(`${kept}, and newer commits follow it. Check git -C ${quote(dir)} log @{upstream}..HEAD before you drop anything, then run hedge hub here again.`);
  }
}

async function upstreamGuess(git: ReturnType<typeof defaultGit>) {
  const remotes = (await git(["remote"])).output.split("\n").filter(Boolean);
  const branch = (await git(["branch", "--show-current"])).output;
  return `${remotes.length === 1 ? remotes[0] : "<remote>"}/${branch || "<branch>"}`;
}

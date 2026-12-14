import { basename } from "node:path";
import { quote } from "../hub/ssh.ts";
import { legacyProfileFileName, profileFileName } from "../legacy.ts";
import { bothChanged, defaultGit, type GitRunner, hubHolder, loadMachine, loadProfile, ProfileError, pullAnswers, pullProfile, pushProfile, saveAnswers, saveMachine, trackedBranch, validHost } from "../profile/profile.ts";
import type { Profile } from "../pack/types.ts";
import { githubRepo } from "../setup/done.ts";
import { FlagError } from "../setup/flags.ts";
import type { ChangeContext } from "./change.ts";

const usage = "usage: hedge hub here [<ssh name>] [--branch <branch>] [--repo <owner/name>] [--from <ssh name>], hedge hub place <ssh name>, or hedge hub status";

type HubContext = ChangeContext & { home: string };

export async function hubCommand(args: string[], context: HubContext): Promise<number> {
  const { machine } = context.plan;
  const [action, ...given] = args;
  if (action === "status" && args.length === 1) {
    context.print(`This machine: ${machine.name ?? "not named"}, ${machine.role === "hub" ? "the hub" : `a ${machine.role}`}.`);
    context.print(context.profile.hub ? `The hub: ${context.profile.hub}.` : "The hub: not named. Run hedge hub here on the machine that should be the hub.");
    return 0;
  }
  if (action === "place") return await placeOnMachine(given, context);
  const { branch, repo, from, rest } = placementFlags(given);
  const [name = machine.name, ...extra] = rest;
  if (action !== "here" || !name || extra.length || !validHost(name) || (from !== undefined && (!validHost(from) || from === name))) throw new FlagError(usage);
  const dir = context.profileDir;
  const git = defaultGit(dir);
  const again = branch === undefined ? "run hedge hub here again" : `run hedge hub place ${name} again on the machine you placed the hub from`;
  try {
    const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    if (!upstream.ok) return context.print(`✗ ${dir} has no upstream branch, so hedge hub here cannot tell what its remote holds. Set one with git -C ${quote(dir)} branch --set-upstream-to ${quote(await upstreamGuess(git))}, then ${again}. Nothing changed.`), 1;
    if ((branch !== undefined && !(await isBranchName(git, branch))) || (repo !== undefined && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo))) throw new FlagError(usage);
    const elsewhere = branch === undefined ? undefined : await otherPlace(git, dir, name, branch, repo);
    if (elsewhere) return context.print(elsewhere), 1;
    const unsaved = await git(["status", "--porcelain", "--untracked-files=all", "--", profileFileName, legacyProfileFileName]);
    if (!unsaved.ok || unsaved.output) return context.print(`✗ ${dir} holds profile files that are untracked or not committed: ${unsaved.ok ? unsaved.output.split("\n").map((line) => basename(line.slice(3))).join(", ") : unsaved.output}. Commit or discard them, then ${again}. Nothing changed.`), 1;
    await pullProfile(dir);
    const pulled = `The pull brought ${dir} up to date, and nothing else changed.`;
    const ahead = await git(["rev-list", "--count", "@{upstream}..HEAD"]);
    if (!ahead.ok || !/^\d+$/.test(ahead.output)) return context.print(`✗ hedge hub here could not count the commits that the remote of ${dir} lacks. Check git -C ${quote(dir)} status, then ${again}. ${pulled}`), 1;
    const unpushed = Number(ahead.output);
    if (unpushed > 0) return context.print(`✗ ${dir} has ${unpushed === 1 ? "1 commit" : `${unpushed} commits`} that its remote lacks. Check ${unpushed === 1 ? "it" : "them"} with git -C ${quote(dir)} log @{upstream}..HEAD; to drop ${unpushed === 1 ? "it" : "them"}, run git -C ${quote(dir)} reset --keep @{upstream}, then ${again}. ${pulled}`), 1;
    const profile = await loadProfile(dir);
    const hub = hubHolder(profile);
    const thisHub = hub === name && hub === machine.name;
    const file = await loadMachine(context.home);
    const hubRole = file?.role === "hub";
    if (hub && thisHub && !hubRole && branch === undefined) return context.print(profile.hub ? `✗ The profile names ${name} the hub already, and this machine's file does not hold the hub role. If this is ${name} and a hedge hub here stopped after its push, run hedge apply; it saves the role. ${pulled}` : `✗ The Hub pack's hub.alias names ${name} the hub already, and this machine's file does not hold the hub role. ${pulled}`), 1;
    if (hub && !thisHub) return context.print(`✗ ${hub} is the hub already, and moving an existing hub is not supported yet. The hub stays ${hub}. ${pulled}`), 1;
    if (branch !== undefined && file?.name !== name) return context.print(`✗ This machine's file ${file?.name === undefined ? "names no machine" : `names it ${file.name}`}, not ${name}, so hedge hub here names no hub here. Check which machine the SSH name ${name} reaches. ${pulled}`), 1;
    if (branch !== undefined && !listed(profile, name)) return context.print(`✗ The profile on ${branch} does not list ${name} among your machines, so hedge hub here names no hub. Add ${name} with hedge machine add ${name} first. ${pulled}`), 1;
    if (from !== undefined && !listed(profile, from)) return context.print(`✗ The profile on ${branch} does not list ${from}, the machine you placed the hub from, so a hub here would leave ${from} without the hub's work. To keep it, make ${from} the hub: run hedge hub here ${from} on ${from}. ${pulled}`), 1;
    const tracked = await trackedBranch(git);
    const target = branch !== undefined ? { remote: "origin", branch } : tracked?.remote === "." ? undefined : tracked;
    return await placeHere(context, name, profile, upstream.output, target, branch === undefined ? undefined : { branch, from });
  } catch (error) {
    if (error instanceof ProfileError) return context.print(`✗ ${error.message}`), 1;
    throw error;
  }
}

async function placeHere(context: HubContext, name: string, profile: Profile, upstream: string, target: { remote: string; branch: string } | undefined, guard: { branch: string; from: string | undefined } | undefined) {
  const { machine } = context.plan;
  const dir = context.profileDir;
  const answers = { hub: name, systems: { ...profile.systems, [name]: machine.os } };
  await pullAnswers(dir, answers);
  const pulled = await loadProfile(dir);
  const stillListed = guard === undefined || [name, guard.from].every((listedName) => listedName === undefined || listed(pulled, listedName));
  if (hubHolder(pulled) !== hubHolder(profile) || !stillListed) throw new ProfileError(`${dir} changed while hedge hub here ran. ${guard === undefined ? "Run hedge hub here again." : `Run hedge hub place ${name} again on the machine you placed the hub from.`}`);
  await saveMachineFields(context, { name });
  const committed = await saveAnswers(dir, answers);
  if (committed) {
    try { await pushProfile(dir, target); }
    catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      throw new ProfileError(failedPushGuidance(dir, name, upstream, error.message, guard?.branch, target));
    }
  }
  context.print(committed ? `✓ Saved the hub, ${name}, on ${machine.os === "darwin" ? "macOS" : "Linux"}, in your profile and pushed it.` : `· Your profile names ${name} the hub already, so this machine takes the hub role and applies the profile.`);
  await saveMachineFields(context, { name, role: "hub" });
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

function failedPushGuidance(dir: string, name: string, upstream: string, failure: string, branch: string | undefined, target: { remote: string; branch: string } | undefined) {
  const git = `git -C ${quote(dir)}`;
  const pullHint = ` Run git -C ${dir} pull --rebase, then try again.`;
  const reason = failure.endsWith(` ${bothChanged(dir, "its remote")}${pullHint}`) ? failure.slice(0, -pullHint.length) : failure.replace(/ Fix that, then try again\.$/, "");
  const mayHold = `The push failed, but the remote may hold the commit anyway, because git can report a failure after the remote takes a push. ${dir} holds a commit that names ${name} the hub. See it with ${git} log ${quote(`${upstream}..HEAD`)}.`;
  const drop = `drop the commit with ${git} reset --keep @{upstream}, which also takes its changes out of the files`;
  if (branch !== undefined) return `${reason} ${mayHold} Fix what stopped the push, ${drop}, then run hedge hub place ${name} again on the machine you placed the hub from. It checks the hub, the branch and the profile again.`;
  return `${reason} ${mayHold} Then take one of two ways out: ${drop}, and run hedge hub here again, which pulls the remote and checks the hub again; or fix what stopped the push, push the commit with ${git} push${target === undefined ? "" : ` ${quote(target.remote)} ${quote(`HEAD:refs/heads/${target.branch}`)}`}, and run hedge apply, which saves the hub role. When the remote has changes that ${dir} lacks, take the first way: its rerun checks the hub again, and a pull would not.`;
}

async function saveMachineFields(context: HubContext, fields: { name: string; role?: "hub" }) {
  await saveMachine(context.home, { ...((await loadMachine(context.home)) ?? context.plan.machine), profileDir: context.profileDir, ...fields });
}

async function placeOnMachine(args: string[], context: HubContext) {
  const [host, ...extra] = args;
  if (!host || extra.length || !validHost(host)) throw new FlagError(usage);
  const here = context.plan.machine;
  if (host === here.name) return context.print(`✗ ${host} is this machine. Run hedge hub here to make it the hub.`), 1;
  if (!(context.profile.devboxes ?? []).includes(host)) return context.print(`✗ ${host} is not one of your machines yet. Run hedge machine add ${host} first.`), 1;
  const { notAddedYet, unfinishedAdds } = await import("./devbox.ts");
  if (unfinishedAdds(here).includes(host)) return context.print(`✗ ${notAddedYet(host)}`), 1;
  const { placeFirstHub } = await import("../setup/first-hub.ts");
  return await placeFirstHub({ terminal: { print: context.print }, machine: context.machine, here, host });
}

function placementFlags(args: string[]) {
  let rest = args;
  const take = (flag: string) => {
    const at = rest.indexOf(flag);
    if (at < 0) return undefined;
    const value = rest[at + 1];
    if (value === undefined || rest.indexOf(flag, at + 1) >= 0) throw new FlagError(usage);
    rest = rest.toSpliced(at, 2);
    return value;
  };
  const branch = take("--branch");
  const repo = take("--repo");
  const from = take("--from");
  if ((repo !== undefined || from !== undefined) && branch === undefined) throw new FlagError(usage);
  return { branch, repo, from, rest };
}

async function isBranchName(git: GitRunner, branch: string) {
  return !branch.startsWith("-") && (await git(["check-ref-format", `refs/heads/${branch}`])).ok;
}

async function otherPlace(git: GitRunner, dir: string, name: string, branch: string, repo: string | undefined) {
  const tracked = await trackedBranch(git);
  const now = tracked ? `tracks ${tracked.branch} on ${tracked.remote}` : "tracks no branch of a remote";
  const otherBranch = `✗ ${dir} ${now}, not ${branch} on origin, so hedge hub here would name the hub on another branch than your other machines read.`;
  const again = `then run hedge hub place ${name} again on the machine you placed the hub from. Nothing changed.`;
  if (tracked?.branch === branch && tracked.remote !== "origin") return `${otherBranch} Point it at origin with git -C ${quote(dir)} branch --set-upstream-to ${quote(`origin/${branch}`)}, ${again}`;
  if (tracked?.remote !== "origin" || tracked.branch !== branch) return `${otherBranch} Switch it with git -C ${quote(dir)} switch ${quote(branch)}, ${again}`;
  const [urls, fetchUrls, pushUrls, prefix] = await Promise.all([git(["config", "--get-all", "remote.origin.url"]), git(["remote", "get-url", "--all", "origin"]), git(["remote", "get-url", "--push", "--all", "origin"]), git(["rev-parse", "--show-prefix"])]);
  const [url, ...moreUrls] = urls.ok ? urls.output.split("\n") : [];
  if (!url || moreUrls.length || !fetchUrls.ok || !pushUrls.ok || pushUrls.output !== fetchUrls.output) return `✗ origin in ${dir} pushes to more than one address, or to another address than it fetches from, so hedge hub here cannot tell where the hub would land. Nothing changed.`;
  const configured = githubRepo(url);
  const other = [configured, githubRepo(fetchUrls.output)].find((named) => named !== undefined && named.toLowerCase() !== repo?.toLowerCase());
  if (repo !== undefined && configured === undefined) return `✗ origin in ${dir} is not a GitHub repository that Hedge can name, so hedge hub here cannot tell which profile it holds. Nothing changed.`;
  if (repo !== undefined && other !== undefined) return `✗ ${dir} holds the profile ${other}, not ${repo}, so hedge hub here would name the hub in another profile. Nothing changed.`;
  if (!prefix.ok || prefix.output) return `✗ ${dir} is not the top folder of its Git repository, so hedge hub here cannot tell which profile your other machines read. Nothing changed.`;
  return undefined;
}

function listed(profile: Profile, name: string) {
  return Array.isArray(profile.devboxes) && profile.devboxes.includes(name);
}

async function upstreamGuess(git: ReturnType<typeof defaultGit>) {
  const remotes = (await git(["remote"])).output.split("\n").filter(Boolean);
  const branch = (await git(["branch", "--show-current"])).output;
  return `${remotes.length === 1 ? remotes[0] : "<remote>"}/${branch || "<branch>"}`;
}

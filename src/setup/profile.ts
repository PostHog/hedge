import { existsSync, lstatSync, readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AiPlan, PackManifest, Profile, ProfileFile, ProfileSource, SettingValue } from "../pack/types.ts";
import { bothChanged, loadProfile, pullProfile, pushedBehind, pushedFirst, pushFailed, rebaseNonProfileChanges, saveAnswers, type GitRunner } from "../profile/profile.ts";
import { profileSourceOf } from "../profile/profile-source.ts";
import type { Machine } from "./commands.ts";
import { orgProfile } from "./org-profile.ts";
import { defaultEngine, defaultSources } from "./defaults.ts";
import { legacyProfileFileName, profileFile, profileFileName } from "../legacy.ts";
import { knowGitHub } from "./known-hosts.ts";
import { withoutCredentials } from "../credentials.ts";
import { packCatalog } from "../catalog.ts";
import { answered, chooseFrom, type Draft } from "./questions.ts";
import type { Step, StepOutcome } from "./runner.ts";
import { Stopped, type Terminal } from "./terminal.ts";

export const profileRepoName = (login: string) => `${login.toLowerCase()}-hedge`;
export const profileTopic = (login: string) => `hedge-for-${login.toLowerCase()}`;
export const memoryRepoName = "hedge-memory";
const oldProfileRepoName = "hedge-profile";
const legacyProfileRepoName = "fleet-profile";
const legacyMemoryRepoName = "fleet-memory";
export const profilePath = (home: string) => join(home, ".local", "share", "hedge", "profile");
export const ownerSetting = "base.profileOwner";

export type ProfileContext = {
  terminal: Terminal;
  machine: Machine;
  home: string;
  engineRoot: string;
  nonInteractive: boolean;
  draft: Draft;
  defaultPlan: AiPlan;
  current?: string;
  packs(): PackManifest[];
  answer(fields: Draft): Promise<void>;
  signCommits(): Promise<unknown>;
  /** Called once hedge.json holds every answer and is pushed: the draft is no longer needed. */
  saved(dir: string, source: ProfileSource): Promise<void>;
  adopted(dir: string, source: ProfileSource): Promise<void>;
};

export function profileSteps(context: ProfileContext): Step[] {
  const profile: Step = { id: "profile", title: "Make your profile", minutes: 1, kind: "auto", run: () => makeProfile(context) };
  const org = profileOrg(context.packs(), context.draft.packs ?? []);
  return org ? [ownerStep(context, org), profile] : [profile];
}

const owners = (org: string) => [
  { value: "org", label: `In the ${org} GitHub org: teammates and their agents can read it, but you may not be allowed to delete or move it`, chosen: `Your profile repo lives in the ${org} GitHub org` },
  { value: "own", label: "In your own GitHub account", chosen: "Your profile repo lives in your own GitHub account" },
];

function ownerStep(context: ProfileContext, org: string): Step {
  return { id: `setting:${ownerSetting}`, title: "Where should your profile repo live?", minutes: 0.5, kind: "question", run: () => askOwner(context, org) };
}

async function askOwner(context: ProfileContext, org: string): Promise<StepOutcome> {
  const { terminal, machine, home, draft } = context;
  const chosen = owners(org).find((choice) => choice.value === draft.settings?.[ownerSetting]);
  if (chosen) return terminal.print(`  ✓ ${chosen.chosen}`);
  const { found } = await locate(machine, home, context.packs(), draft.packs ?? [], context.current);
  if (found) return terminal.print(`  ✓ Your profile repo is ${found}`);
  if (context.nonInteractive) return "unanswered";
  terminal.print("? Where should your profile repo live?");
  const choices = owners(org);
  const picked = choices[await chooseFrom(terminal, choices.map((choice) => choice.label), 0, "the org")]!;
  await context.answer(answered(draft, { [ownerSetting]: picked.value }));
  terminal.print(`  ✓ ${picked.chosen}`);
}

function github(machine: Pick<Machine, "exec">) {
  const gh = async (...args: string[]) => {
    const result = await machine.exec(["gh", ...args]);
    if (result.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${lastLine(result.output)}`);
    return result.output.trim();
  };
  const visibility = async (repo: string) => {
    const view = await machine.exec(["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"]);
    if (view.code === 0) return view.output.trim();
    if (view.output.includes("Could not resolve to a Repository")) return undefined;
    throw new Error(`could not look up ${repo}: ${lastLine(view.output)}`);
  };
  const exists = async (repo: string) => (await visibility(repo)) !== undefined;
  const canPush = async (repo: string) => ["ADMIN", "MAINTAIN", "WRITE"].includes(await gh("repo", "view", repo, "--json", "isArchived,viewerPermission", "--jq", 'if .isArchived then "ARCHIVED" else .viewerPermission end'));
  const holdsProfile = async (repo: string) => {
    for (const name of [profileFileName, legacyProfileFileName]) {
      const file = await machine.exec(["gh", "api", `repos/${repo}/contents/${name}`, "--jq", 'if type == "object" then .type else "dir" end']);
      if (file.code === 0) return file.output.trim() === "file";
      if (!/\(HTTP 404\)$/.test(file.output.trim())) throw new Error(`could not look up ${repo}: ${lastLine(file.output)}`);
    }
    return false;
  };
  return { gh, exists, visibility, holdsProfile, canPush, login: () => gh("api", "user", "--jq", ".login") };
}

const kinds = {
  memory: { key: "memory.repo", noun: "memory repo", description: "My agents' shared memory" },
  context: { key: "context.repo", noun: "context repo", description: "What my agents learn and record" },
} as const;

export function namedMemory(settings: Record<string, unknown>) {
  return settings["memory.repo"] !== undefined ? { named: settings["memory.repo"], kind: "memory" as const } : { named: settings["context.repo"], kind: "context" as const };
}

export type MemoryTarget = {
  repo: string;
  slug?: string;
  key: "memory.repo" | "context.repo";
  missing: boolean;
  make: (print: (line: string) => void) => Promise<void>;
};

export async function memoryRepo(machine: Machine, named: unknown, login?: string, kind: keyof typeof kinds = "memory"): Promise<MemoryTarget | undefined> {
  const { key, noun, description } = kinds[named === undefined ? "memory" : kind];
  const onGitHub = typeof named === "string" ? githubSlug(named, key) : undefined;
  if (typeof named === "string" && !onGitHub) return { repo: named, key, missing: false, make: async (print) => print(`✓ Using your ${noun} ${named}`) };
  const { gh, visibility, login: signedIn } = github(machine);
  const owner = onGitHub ? undefined : (login ?? (await signedIn()));
  let slug = onGitHub ?? `${owner}/${memoryRepoName}`;
  let seen = await visibility(slug);
  if (seen === undefined && owner) {
    const legacy = `${owner}/${legacyMemoryRepoName}`;
    const legacySeen = await visibility(legacy);
    if (legacySeen !== undefined) [slug, seen] = [legacy, legacySeen];
  }
  const missing = seen === undefined;
  if (missing && named === undefined) return undefined;
  if (!missing && !isPrivate(seen)) throw privateRepoError(slug, key);
  const make = async (print: (line: string) => void) => {
    if (missing) await gh("repo", "create", slug, "--private", "--description", description);
    print(missing ? `✓ Created the private repo ${slug}` : `✓ Reusing your repo ${slug}`);
  };
  return { repo: typeof named === "string" && /:\/\/|@/.test(named) ? named : slug, slug, key, missing, make };
}

export async function memoryDestination(machine: Machine, profileDir: string, settings: Record<string, unknown>): Promise<{ settings: Record<string, string>; make: (print: (line: string) => void) => Promise<void> }> {
  const { named, kind } = namedMemory(settings);
  const existing = await memoryRepo(machine, named, undefined, kind);
  if (existing) return { settings: existing.repo !== named ? { [existing.key]: existing.repo } : {}, make: existing.make };
  const profile = await shareableProfileOrigin(machine, profileDir);
  if (profile) return { settings: { "context.repo": profile }, make: async (print) => print(`✓ Using ${profile} for memory and context`) };
  const created = await newMemoryRepo(machine);
  return { settings: { [created.key]: created.repo }, make: created.make };
}

export async function newMemoryRepo(machine: Machine, login?: string): Promise<MemoryTarget> {
  const { gh, login: signedIn } = github(machine);
  const slug = `${login ?? (await signedIn())}/${memoryRepoName}`;
  return {
    repo: slug,
    slug,
    key: "memory.repo",
    missing: true,
    make: async (print) => {
      await gh("repo", "create", slug, "--private", "--description", kinds.memory.description);
      print(`✓ Created the private repo ${slug}`);
    },
  };
}

export async function shareableProfileOrigin(machine: Machine, dir: string) {
  const repo = await githubOrigin(machine, dir);
  if (!repo || !(await supportsMain(machine, dir))) return undefined;
  return isPrivate(await github(machine).visibility(repo)) ? repo : undefined;
}

async function supportsMain(machine: Machine, dir: string) {
  if ((await machine.exec(["git", "-C", dir, "rev-parse", "--verify", "-q", "HEAD"])).code !== 0) return true;
  const head = await machine.exec(["git", "-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]);
  if (head.code !== 0) return false;
  const branch = head.output.trim();
  const remote = await machine.exec(["git", "-C", dir, "config", "--get", `branch.${branch}.remote`]);
  const merge = await machine.exec(["git", "-C", dir, "config", "--get", `branch.${branch}.merge`]);
  return remote.code === 0 && remote.output.trim() === "origin" && merge.code === 0 && merge.output.trim() === "refs/heads/main";
}

function privateRepoError(repo: string, key: string) {
  return new Error(`${repo} is not private, and agents write notes about you there. Make it private, or name a private repo with --set ${key}=<owner/name>.`);
}

function githubSlug(named: string, key: string) {
  if (/^[\w.-]+\/[\w.-]+$/.test(named)) return named;
  const [, host, path] = /^[a-z][\w+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)(?::\d*)?(\/[^?#]*)?/i.exec(named) ?? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.*)$/.exec(named) ?? [];
  if (!host || !/^(?:www\.)?github\.com\.?$/i.test(host)) return undefined;
  const slug = /^\/?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(path ?? "")?.[1];
  if (!slug) throw new Error(`${named} is on GitHub, but Hedge cannot read its owner/name. Set ${key}=<owner/name>.`);
  return slug;
}

async function locate(machine: Machine, home: string, packs: PackManifest[], picked: string[], current?: string) {
  const { gh, exists, login: signedIn } = github(machine);
  const login = await signedIn();
  const name = profileRepoName(login);
  const personal = `${login}/${oldProfileRepoName}`;
  const org = profileOrg(packs, picked);
  const team = org && `${org}/${name}`;
  const oldTeam = org && `${org}/${oldProfileRepoName}-${login}`;
  const own = current ? await githubOrigin(machine, current) : undefined;
  const dir = own && current ? current : profilePath(home);
  const inUse = own ?? (await clonedProfile(machine, dir, login));
  const legacyTeam = org && `${org}/${legacyProfileRepoName}-${login}`;
  let found: string | undefined;
  for (const repo of [inUse, team, oldTeam, `${login}/${name}`, personal, legacyTeam, `${login}/${legacyProfileRepoName}`]) if (!found && repo && (await exists(repo))) found = repo;
  found ??= await markedProfile(gh, login);
  return { gh, login, exists, name, org, team, dir, found, personal };
}

async function lookUp(machine: Machine, home: string, packs: PackManifest[], picked: string[], current?: string, choice?: unknown) {
  const located = await locate(machine, home, packs, picked, current);
  const { found, personal, login, dir } = located;
  if (found && !same(found, personal)) await requirePrivate(machine, found);
  if (found) {
    await checkout(machine, home, dir, found, await profilePolicy(machine, dir, found, login, choice));
  }
  const movable = found !== undefined && same(owner(found), login) && !found.toLowerCase().endsWith(`/${legacyProfileRepoName}`);
  return { ...located, movable };
}

type Topics = { repositoryTopics: Array<{ name: string }> | null };

async function markedProfile(gh: (...args: string[]) => Promise<string>, login: string) {
  const repos = JSON.parse(await gh("repo", "list", login, "--limit", "10000", "--json", "nameWithOwner,repositoryTopics")) as Array<Topics & { nameWithOwner: string }>;
  return repos.find((repo) => repo.repositoryTopics?.some((topic) => topic.name === profileTopic(login)))?.nameWithOwner;
}

const owner = (repo: string) => repo.split("/")[0]!;

const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

export async function existingProfile(machine: Machine, home: string, packs: PackManifest[], picked: string[], choice?: unknown): Promise<Profile | undefined> {
  const { found, dir } = await lookUp(machine, home, packs, picked, undefined, choice);
  return found && existsSync(profileFile(dir)) ? loadProfile(dir) : undefined;
}

async function makeProfile(context: ProfileContext): Promise<void> {
  const { terminal, machine, home, draft } = context;
  const { gh, login, exists, name, org, team, dir, found, movable } = await lookUp(machine, home, context.packs(), draft.packs ?? [], context.current, draft.settings?.[ownerSetting]);
  const create = (repo: string) => machine.exec(["gh", "repo", "create", repo, "--private", "--description", "My Hedge profile"]);
  const saved = found ? savedSettings(dir) : {};
  const owned = { ...saved, ...draft.settings }[ownerSetting];
  const inOrg = owned === "own" ? undefined : team;
  const chosen = namedMemory({ ...saved, ...draft.settings });
  const shared = draft.packs?.includes("memory") ? chosen : chosen.kind === "context" && chosen.named !== undefined && draft.packs?.includes("context-library") ? chosen : undefined;
  let memory = shared && (await memoryRepo(machine, shared.named, login, shared.kind));
  const personal = `${login}/${oldProfileRepoName}`;
  const shareProfile = Boolean(shared && !memory) && (!found || ((await supportsMain(machine, dir)) && (!same(found, personal) || isPrivate(await github(machine).visibility(found)))));
  if (shared && !memory && !shareProfile) memory = await newMemoryRepo(machine, login);
  const own = `${login}/${name}`;
  refuseOtherOwner(found ?? inOrg ?? own, Boolean(found), owned, login, org, dir);
  const proposed = found || inOrg ? undefined : own;
  const others = [...(found || !inOrg ? [] : [inOrg]), ...(memory?.missing ? [memory.slug ?? memory.repo] : [])];
  const sharesAtConfirm = shareProfile || Boolean(memory && same(memory.slug, proposed ?? inOrg));
  const shareOrg = shareProfile && found && !same(owner(found), login) ? found : undefined;
  const choice = await confirm(context, proposed, others, inOrg && !found ? org : undefined, github(machine), sharesAtConfirm, owned === "own", shareOrg);
  if (choice.existing && choice.profile) return adoptProfile(context, choice.profile, dir, login);
  let profileRepo = found ?? inOrg ?? choice.profile ?? own;
  let protectedBranch: string | undefined;
  if (!found) {
    await refuseOtherClone(machine, dir, profileRepo);
    const made = await create(profileRepo);
    if (made.code !== 0 && same(profileRepo, team) && !(await exists(profileRepo))) {
      const refused = lastLine(made.output).replace(/^GraphQL: /, "");
      if (owned === "org") throw new Error(`The ${org} org did not let you create ${team} (${refused}). ${ownerSetting}=org keeps your profile out of your own account, so Hedge wrote nothing: ask an ${org} owner to create ${team}, or set ${ownerSetting}=own, then run hedge setup again.`);
      terminal.print(`  · The ${org} org did not let you create ${team} (${refused}), so Hedge uses your own account.`);
      profileRepo = own;
      await refuseOtherClone(machine, dir, own);
      await gh("repo", "create", own, "--private", "--description", "My Hedge profile");
    } else if (made.code !== 0) throw new Error(`gh repo create failed: ${lastLine(made.output)}`);
    if (same(profileRepo, team)) protectedBranch = await orgProfile(machine, profileRepo, login, true);
    else {
      const marked = await machine.exec(["gh", "repo", "edit", profileRepo, "--add-topic", profileTopic(login)]);
      if (marked.code !== 0) throw new Error(`Hedge made ${profileRepo} but could not mark it as your profile (${lastLine(marked.output)}). Run gh repo edit ${profileRepo} --add-topic ${profileTopic(login)}, then run hedge setup again.`);
    }
    terminal.print(`  ✓ Created the private repo ${profileRepo}${same(profileRepo, team) ? ` in the ${org} org` : ""}`);
  } else terminal.print(`  ✓ Reusing your repo ${found}`);
  if (shareProfile || (memory && same(memory.slug, profileRepo))) terminal.print(`  ✓ Using ${profileRepo} for memory and context`);
  else await memory?.make((line) => terminal.print(`  ${line}`));
  if (team && movable && owned !== "own") {
    const movedKey = shareProfile ? "context.repo" : memory && same(memory.slug, found) ? memory.key : (["context.repo", "memory.repo"] as const).find((key) => typeof saved[key] === "string" && same(githubRepoOf(saved[key]) ?? saved[key], found));
    terminal.print(`  · Your team keeps profiles in the ${org} org. To move yours there, run:`);
    terminal.print(`      gh api -X POST repos/${found}/transfer -f new_owner=${org} -f new_name=${name}`);
    terminal.print(`      git -C ${dir} remote set-url origin https://github.com/${team}.git`);
    if (movedKey) terminal.print(`      hedge set ${movedKey}=${team}`);
    terminal.print(`    To keep it in your account and stop this note, run: hedge set ${ownerSetting}=own`);
  }

  if (!found) await checkout(machine, home, dir, profileRepo, protectedBranch);
  const target = await saveTarget(machine, dir);
  await context.signCommits();
  await git(machine, dir, "config", "user.name", login);
  await git(machine, dir, "config", "user.email", `${await gh("api", "user", "--jq", ".id")}+${login}@users.noreply.github.com`);
  await startFiles(dir, context, same(profileRepo, team) ? org : undefined);
  const started = await untracked(machine, dir, startFileNames);
  if (found && draft.plan === undefined && existsSync(profileFile(dir))) Object.assign(draft, { plan: (await loadProfile(dir)).plan });
  const answeredElsewhere = (draft.inferred ?? []).filter((key) => Object.hasOwn(saved, key));
  Object.assign(draft, { settings: { ...draft.settings, ...Object.fromEntries(answeredElsewhere.map((key) => [key, saved[key] as SettingValue])) } });
  const { inferred: _inferred, ...picked } = draft;
  const memorySetting = shareProfile ? { "context.repo": profileRepo } : memory && memory.repo !== shared?.named ? { [memory.key]: memory.repo } : undefined;
  const answers: Partial<ProfileFile> = {
    ...(existsSync(profileFile(dir)) ? {} : { schema: 1, engine: defaultEngine, sources: defaultSources, plan: context.defaultPlan, settings: {}, workflows: {}, catalog: packCatalog.revision }),
    ...picked,
    ...(memorySetting ? { settings: { ...draft.settings, ...memorySetting } } : {}),
  };
  if (started.length) {
    await git(machine, dir, "add", "--", ...started);
    await git(machine, dir, "commit", "-q", "-m", "Start my Hedge profile", "--", ...started);
  }
  const answered = await saveAnswers(dir, answers);
  await pushAnswers(machine, dir, target, answered || started.length > 0);
  terminal.print(`  ✓ Saved your answers in ${profileRepo}. Every machine of yours reads it.`);
  await context.saved(dir, profileSourceOf(profileRepo, target.remoteRef.replace(/^refs\/heads\//, "")));
}

async function adoptProfile({ terminal, machine, home, adopted, packs }: ProfileContext, repo: string, dir: string, login: string): Promise<void> {
  const branch = await profilePolicy(machine, dir, repo, login);
  const fresh = !existsSync(dir);
  let target: PushTarget;
  try {
    await checkout(machine, home, dir, repo, branch);
    const profile = await loadProfile(dir);
    refuseOtherOwner(repo, true, profile.settings?.[ownerSetting], login, profileOrg(packs(), profile.packs ?? []), dir);
    target = await saveTarget(machine, dir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw fresh && existsSync(dir) ? new Error(`${message} Setup left the clone in ${dir}. Move it away before you run hedge setup again.`) : error;
  }
  await adopted(dir, profileSourceOf(repo, target.remoteRef.replace(/^refs\/heads\//, "")));
  terminal.print(`  ✓ Hedge uses ${repo} from now on, cloned to ${dir}. The next run asks your questions again with its answers and sets this machine up from it.`);
  throw new Stopped();
}

export function refuseLinks(dir: string, repo: string) {
  const linked = [profileFileName, legacyProfileFileName, ...startFileNames].find((name) => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isSymbolicLink());
  if (linked) throw new Error(`${repo} holds ${linked} as a link. Hedge writes that file, so it takes no link there. Replace the link with a file, then run hedge setup again.`);
}

export async function saveSettings(machine: Machine, dir: string, settings: Record<string, SettingValue>) {
  const target = await saveTarget(machine, dir);
  await pullProfile(dir);
  await pushAnswers(machine, dir, target, await saveAnswers(dir, { settings }));
}

export type PushTarget = { args: string[]; remoteRef: string };

export async function pushAnswers(machine: Machine, dir: string, target: PushTarget, committed: boolean) {
  const runGit: GitRunner = async (args) => {
    const result = await machine.exec(["git", "-C", dir, ...args]);
    return { ok: result.code === 0, output: result.output };
  };
  const tracked = async () => (await runGit(["rev-parse", "--verify", "-q", "@{upstream}"])).ok;
  const pushed = await runGit(["push", "-q", ...target.args]);
  if (pushed.ok) return;
  if (!pushedBehind(pushed.output)) throw pushFailed(dir, pushed.output, await tracked());
  if (!(await rebaseNonProfileChanges(dir, target.remoteRef, runGit))) throw new Error(pushedFirst(dir, committed));
  const retried = await runGit(["push", "-q", ...target.args]);
  if (!retried.ok) throw pushedBehind(retried.output) ? new Error(pushedFirst(dir, committed)) : pushFailed(dir, retried.output, await tracked());
}

async function clonedProfile(machine: Machine, dir: string, login: string) {
  const repo = await githubOrigin(machine, dir);
  const seen = repo?.toLowerCase();
  const ours = (name: string) => seen !== undefined && (seen === `${login}/${name}`.toLowerCase() || seen.endsWith(`/${name}-${login}`.toLowerCase()));
  return seen?.endsWith(`/${profileRepoName(login)}`) || ours(oldProfileRepoName) || ours(legacyProfileRepoName) ? repo : undefined;
}

export async function githubOrigin(machine: Machine, dir: string) {
  if (!existsSync(join(dir, ".git"))) return undefined;
  const origin = await machine.exec(["git", "-C", dir, "config", "--get", "remote.origin.url"]);
  return origin.code === 0 ? githubRepoOf(origin.output.trim()) : undefined;
}

async function currentBranch(machine: Machine, dir: string) {
  const head = await machine.exec(["git", "-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]);
  if (head.code !== 0) throw new Error(`${dir} is not on a branch. Check out the branch this machine uses, then run hedge setup again.`);
  return head.output.trim();
}

async function upstreamOf(machine: Machine, dir: string, branch: string) {
  const setting = async (key: string) => {
    const value = await machine.exec(["git", "-C", dir, "config", "--get", `branch.${branch}.${key}`]);
    return value.code === 0 ? value.output.trim() : undefined;
  };
  const remote = await setting("remote");
  const merge = await setting("merge");
  if (!remote || !merge) return undefined;
  if (remote === "origin") return merge;
  const tracked = remote === "." ? `the local branch ${merge.replace(/^refs\/heads\//, "")}` : `${remote}/${merge.replace(/^refs\/heads\//, "")}`;
  throw new Error(`${dir} is on the branch ${branch}, which tracks ${tracked}, not origin. Setup takes and saves your answers only on origin, the repo it checks. Run git -C ${dir} branch --set-upstream-to origin/<branch>, then run hedge setup again.`);
}

async function trackedOnOrigin(machine: Machine, dir: string) {
  const head = await machine.exec(["git", "-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]);
  return head.code === 0 ? upstreamOf(machine, dir, head.output.trim()) : undefined;
}

export async function fetchOrigin(machine: Machine, home: string, dir: string) {
  await knowGitHub(machine, home, dir);
  const fetched = await machine.exec(["git", "-C", dir, "fetch", "-q", "--prune", "origin"]);
  return fetched.code === 0 ? undefined : lastLine(fetched.output);
}

export async function takeOrigin(machine: Machine, home: string, dir: string) {
  const unreached = await fetchOrigin(machine, home, dir);
  if (unreached !== undefined) throw new Error(`git fetch in ${dir} failed: ${unreached}`);
  return takeFetched(machine, dir);
}

export async function takeFetched(machine: Machine, dir: string) {
  const merge = await trackedOnOrigin(machine, dir);
  if (!merge) return undefined;
  const fetched = await machine.exec(["git", "-C", dir, "rev-parse", "@{upstream}"]);
  if (fetched.code !== 0) {
    if ((await machine.exec(["git", "-C", dir, "rev-parse", "--verify", "-q", "HEAD"])).code !== 0 || (await emptyOrigin(machine, dir))) return undefined;
    throw new Error(`could not find ${merge} of origin in ${dir} after fetching origin: ${withoutCredentials(fetched.output.split("\n").find((line) => line.startsWith("fatal:")) ?? lastLine(fetched.output)).replace(/\.$/, "")}. Run git -C ${dir} pull, then run hedge setup again.`);
  }
  const merged = await machine.exec(["git", "-C", dir, "merge", "-q", "--ff-only", fetched.output.trim()]);
  return merged.code === 0 ? undefined : merged;
}

async function emptyOrigin(machine: Machine, dir: string) {
  const heads = await machine.exec(["git", "-C", dir, "ls-remote", "--heads", "origin"]);
  return heads.code === 0 && heads.output.trim() === "";
}

export async function saveTarget(machine: Machine, dir: string): Promise<PushTarget> {
  if ((await machine.exec(["git", "-C", dir, "rev-parse", "--verify", "-q", "HEAD"])).code !== 0) {
    await git(machine, dir, "symbolic-ref", "HEAD", "refs/heads/main");
    return { args: ["-u", "origin", "main"], remoteRef: "main" };
  }
  const branch = await currentBranch(machine, dir);
  const merge = await upstreamOf(machine, dir, branch);
  if (!merge) throw new Error(`${dir} is on the branch ${branch}, which tracks no remote branch, so setup does not know where to save your answers. Run git -C ${dir} branch --set-upstream-to origin/<branch>, then run hedge setup again.`);
  return { args: ["origin", `HEAD:${merge}`], remoteRef: merge };
}

const isPrivate = (visibility: string | undefined) => visibility === "PRIVATE" || visibility === "INTERNAL";
export const isPrivateRepo = async (machine: Pick<Machine, "exec">, repo: string) => isPrivate(await github(machine).visibility(repo));

async function requirePrivate(machine: Machine, repo: string) {
  if (!isPrivate(await github(machine).visibility(repo))) throw new Error(`${repo} is not private. Make it private, then run hedge setup again.`);
}

/** The GitHub org where the first picked pack that names one keeps its members' profiles. */
function profileOrg(packs: PackManifest[], picked: string[]) {
  return packs.find((pack) => pack.profileOrg && picked.includes(pack.name))?.profileOrg;
}

const isOwnerAndName = (text: string) => /^(?=[^/]{1,39}\/)[A-Za-z0-9](?:-?[A-Za-z0-9])*\/[\w.-]{1,100}$/.test(text) && !/\/\.+$/.test(text);

type PickedProfile = { profile: string | undefined; existing: boolean };

async function confirm({ terminal, nonInteractive }: ProfileContext, proposed: string | undefined, others: string[], org: string | undefined, { exists, visibility, holdsProfile, canPush }: Pick<ReturnType<typeof github>, "exists" | "visibility" | "holdsProfile" | "canPush">, sharesMemory: boolean, ownAccountOnly: boolean, shareOrg?: string): Promise<PickedProfile> {
  if ((!proposed && !others.length && !shareOrg) || nonInteractive) return { profile: proposed, existing: false };
  let profile = proposed;
  let existing = false;
  const where = org ? `in the ${org} GitHub org, private to the org,` : "in your GitHub account";
  const show = () => {
    const missing = [...(profile ? [profile] : []), ...others].filter((repo, index, all) => all.findIndex((item) => same(item, repo)) === index);
    if (existing) {
      terminal.print(`  Hedge uses ${profile}, which exists already, with its own packs, workflows and settings. Setup clones it and stops, and the next run goes on from it.`);
      return;
    }
    if (!missing.length && shareOrg) {
      terminal.print(`  Hedge stores your memory and context in ${shareOrg}, where teammates in ${owner(shareOrg)} can read them.`);
      return;
    }
    const what = sharesMemory && (!profile || !others.length || others.some((repo) => same(repo, profile))) ? "your answers, memory, and context" : "your answers";
    terminal.print(`  Hedge creates ${missing.length === 1 ? "the private repo" : "the private repos"} ${missing.join(" and ")} ${where} and pushes ${what} there.`);
  };
  show();
  for (;;) {
    const reply = (await terminal.ask(proposed ? "  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) " : "  Go ahead? (Y/n) ")).trim();
    if (["", "y", "yes"].includes(reply.toLowerCase())) return { profile, existing };
    if (["n", "no"].includes(reply.toLowerCase())) {
      terminal.print(shareOrg && !proposed && !others.length ? "  Nothing was changed." : "  Nothing was created.");
      throw new Stopped();
    }
    if (!proposed) continue;
    if (reply.includes("/")) {
      const seen = isOwnerAndName(reply) && !ownAccountOnly ? await visibility(reply) : undefined;
      if (ownAccountOnly) terminal.print(`  With ${ownerSetting}=own, Hedge makes your profile in your own account and takes no owner/name. Type a name for a new repo, or press ↵ for ${profile}.`);
      else if (!isOwnerAndName(reply)) terminal.print("  Type owner/name: a GitHub owner of letters, digits and single dashes, then a repo name of letters, digits, -, _ and dots.");
      else if (seen === undefined) terminal.print(`  ${reply} does not exist, or you cannot read it. Type the owner/name of a profile repo that exists, or a name for a new repo, or press ↵ for ${profile}.`);
      else if (!isPrivate(seen)) terminal.print(`  ${reply} is not private. Make it private, or type another name, or press ↵ for ${profile}.`);
      else if (!(await holdsProfile(reply))) terminal.print(`  ${reply} holds no hedge.json, so it is not a Hedge profile. Type the owner/name of a profile repo, or a name for a new repo, or press ↵ for ${profile}.`);
      else if (!(await canPush(reply))) terminal.print(`  You cannot push to ${reply}, because it is archived or you may only read it, and Hedge saves your answers there. Type another name, or press ↵ for ${profile}.`);
      else (profile = reply), (existing = true), show();
      continue;
    }
    const typed = `${owner(proposed)}/${reply}`;
    const clash = others.find((other) => !same(other, proposed) && same(other.split("/")[1], reply));
    if (!/^[\w.-]+$/.test(reply) || /^\.+$/.test(reply)) terminal.print("  A repo name has only letters, digits, -, _ and dots.");
    else if (clash) terminal.print(`  ${clash} is the memory repo. Type another name, or press ↵ for ${profile}.`);
    else if (await exists(typed)) terminal.print(`  ${typed} exists already. Type another name, or press ↵ for ${profile}.`);
    else (profile = typed), (existing = false), show();
  }
}

function refuseOtherOwner(repo: string, found: boolean, owned: unknown, login: string, org: string | undefined, dir: string) {
  if (owned !== "own" && owned !== "org") return;
  const target = owned === "own" ? login : org;
  if (target ? same(owner(repo), target) : !same(owner(repo), login)) return;
  const where = owned === "own" ? "your own account" : org ? `the ${org} org` : "your team's org";
  const other = owned === "own" ? "org" : "own";
  const named = found ? repo : `${repo}, the repo Hedge would create,`;
  const fix = found && target ? `move the repo there and run git -C ${dir} remote set-url origin https://github.com/${target}/${repo.split("/")[1]}.git` : "add your team's pack again";
  throw new Error(`${named} is not in ${where}, where ${ownerSetting}=${owned} puts your profile. Hedge created no repo and saved no answers: ${fix}, or set ${ownerSetting}=${other}, then run hedge setup again.`);
}

async function refuseOtherClone(machine: Machine, dir: string, repo: string) {
  if (!existsSync(join(dir, ".git"))) return;
  const urls = (await machine.exec(["git", "-C", dir, "config", "--get-regexp", "^remote\\.origin\\.(push)?url$"])).output.trim().split("\n").map((line) => line.split(" ").slice(1).join(" "));
  const other = urls.find((url) => githubRepoOf(url)?.toLowerCase() !== repo.toLowerCase());
  if (other !== undefined) throw new Error(`${dir} is a clone of ${other ? (githubRepoOf(other) ?? "another remote") : "nothing"}, not ${repo}. Move it away or point its origin at ${repo}, then run hedge setup again.`);
}

async function checkBranch(machine: Machine, dir: string, repo: string, protectedBranch?: string) {
  if (!protectedBranch) return;
  const target = await saveTarget(machine, dir);
  if (target.remoteRef.replace(/^refs\/heads\//, "") !== protectedBranch) throw new Error(`Use the protected branch ${protectedBranch} of ${repo} for your profile.`);
}

async function profilePolicy(machine: Machine, dir: string, repo: string, login: string, choice?: unknown) {
  if (same(owner(repo), login)) {
    const [canonical, kind] = (await github(machine).gh("api", `repos/${repo}`, "--jq", "[.full_name, .owner.type] | @tsv")).split("\t");
    if (!same(canonical, repo) || kind !== "User") throw new Error(`GitHub resolves ${repo} to a different owner or name. Check the repository and update the profile origin before running setup again.`);
    return;
  }
  await refuseOtherClone(machine, dir, repo);
  refuseLinks(dir, repo);
  const selected = choice ?? savedSettings(dir)[ownerSetting];
  if (selected === "own") refuseOtherOwner(repo, true, selected, login, owner(repo), dir);
  if (selected !== undefined && selected !== "org") throw new Error(`Check the saved ${ownerSetting} before changing profile permissions.`);
  const tracked = existsSync(join(dir, ".git")) ? (await saveTarget(machine, dir)).remoteRef.replace(/^refs\/heads\//, "") : undefined;
  return orgProfile(machine, repo, login, false, tracked, selected === "org");
}

export async function protectConfiguredProfile(machine: Machine, dir: string, choice?: string) {
  if (!existsSync(join(dir, ".git"))) return "local";
  const origin = await machine.exec(["git", "-C", dir, "config", "--get-all", "remote.origin.url"]);
  if (origin.code === 1) return "local";
  // Git applies insteadOf rules before it fetches, even to local paths.
  const destination = await machine.exec(["git", "-C", dir, "remote", "get-url", "--all", "origin"]);
  const url = origin.stdout.replace(/\n$/, "");
  const target = destination.stdout.replace(/\n$/, "");
  const repo = githubRepoOf(url);
  const local = (value: string) => value.startsWith("file:///") || (value.length > 0 && !value.includes(":"));
  const identified = repo ? local(target) || githubRepoOf(target)?.toLowerCase() === repo.toLowerCase() : local(url) && local(target);
  if (origin.code !== 0 || destination.code !== 0 || url.includes("\n") || target.includes("\n") || !identified) {
    throw new Error("Hedge could not verify the profile origin. Set one origin URL in the form https://github.com/OWNER/REPO.git and check Git URL rewrites before running setup again.");
  }
  if (!repo) return "verified";
  const login = await github(machine).login().catch(() => undefined);
  if (!login) return "sign-in";
  await profilePolicy(machine, dir, repo, login, choice);
  return "verified";
}

async function checkout(machine: Machine, home: string, dir: string, repo: string, protectedBranch?: string) {
  if (existsSync(join(dir, ".git"))) {
    await refuseOtherClone(machine, dir, repo);
    await checkBranch(machine, dir, repo, protectedBranch);
    if (await takeOrigin(machine, home, dir)) throw new Error(`${bothChanged(dir, repo)} Move ${dir} away, then run hedge setup again: it clones ${repo} and saves your answers on top.`);
    return refuseLinks(dir, repo);
  }
  if (existsSync(dir)) throw new Error(`${dir} exists and is not your profile. Move it away, then run hedge setup again.`);
  await mkdir(join(dir, ".."), { recursive: true });
  const cloned = await machine.exec(["git", "clone", "-q", `https://github.com/${repo}.git`, dir]);
  if (cloned.code !== 0) throw new Error(`could not clone ${repo}: ${lastLine(cloned.output)}`);
  await checkBranch(machine, dir, repo, protectedBranch);
  refuseLinks(dir, repo);
}

const startFileNames = ["install.sh", "about-me.md", "README.md"];

/** owner/name of a GitHub clone URL, or undefined for any other URL. */
export function githubRepoOf(url: string) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1];
}

function savedSettings(dir: string): Record<string, unknown> {
  try {
    return (JSON.parse(readFileSync(profileFile(dir), "utf8")) as { settings?: Record<string, unknown> }).settings ?? {};
  } catch {
    return {};
  }
}

async function untracked(machine: Machine, dir: string, names: string[]) {
  const status = await machine.exec(["git", "-C", dir, "status", "--porcelain", "--untracked-files=all", "--", ...names]);
  return status.output.split("\n").filter((line) => line.startsWith("?? ")).map((line) => line.slice(3));
}

/** Writes the shim, "about me", and the guide when the profile lacks them. */
async function startFiles(dir: string, context: ProfileContext, sharedWith: string | undefined) {
  const write = async (name: string, make: (path: string) => Promise<void>) => {
    const path = join(dir, name);
    if (existsSync(path)) return;
    await make(path);
  };
  await write("install.sh", (path) => copyFile(join(context.engineRoot, "templates/profile/install.sh"), path));
  await write("about-me.md", (path) => writeFile(path, "# About me\n\nWrite how you like to work here. Agents read it after your packs' rules.\n"));
  await write("README.md", (path) => writeFile(path, profileGuide(context.packs(), sharedWith)));
}

async function git(machine: Machine, dir: string, ...args: string[]) {
  const result = await machine.exec(["git", "-C", dir, ...args]);
  if (result.code !== 0) throw new Error(`git ${args[0]} in ${dir} failed: ${lastLine(result.output)}`);
}

const lastLine = (text: string) => withoutCredentials(text.trim().split("\n").at(-1) ?? "");

export function profileGuide(packs: PackManifest[], sharedWith?: string) {
  const sections = packs
    .filter((pack) => pack.settings?.length)
    .map((pack) => {
      const rows = pack.settings!.map((setting) => `| \`${setting.key}\` | ${setting.question} | ${setting.default === undefined ? (setting.optional ? "not set" : "asked") : `\`${String(setting.default)}\``} |`);
      return [`### ${pack.title ?? pack.name}`, "", "| Setting | What it is | Default |", "| --- | --- | --- |", ...rows].join("\n");
    });
  return [
    "# My Hedge profile",
    "",
    "Hedge reads this repo on every machine of mine. Hedge's commands change it for me, so I rarely edit it by hand.",
    "",
    ...(sharedWith ? [`This repo lives in the ${sharedWith} org, where teammates may read it, so keep secrets out of it.`, ""] : []),
    "- `hedge.json`: my packs, my AI plans, my settings, and the workflows I turned on or off.",
    "- `about-me.md`: how I like to work. Agents read it after my packs' rules.",
    "- `install.sh`: installs Hedge from this profile. A Coder devbox runs it as my dotfiles.",
    "",
    "## Changing things",
    "",
    "- `hedge packs --add <pack>` or `--remove <pack>` turns a pack on or off.",
    "- `hedge settings` lists my settings, and `hedge set <pack.key>=<value>` changes one.",
    "",
    "Each change applies on this machine at once. My other machines pick it up at their next daily `hedge update`.",
    "",
    "## Settings",
    "",
    ...sections.flatMap((section) => [section, ""]),
  ].join("\n");
}

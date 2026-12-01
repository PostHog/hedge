import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { KnownMachine, MachineFile, MachineRole, Os, PackManifest, Profile, ProfileFile, SourceRef } from "../pack/types.ts";
import { configEntryProblem, isModelRow } from "../pack/manifest.ts";
import { sourceName } from "../pack/sources.ts";
import { withoutCredentials } from "../credentials.ts";
import { writePrivateFile } from "../files/private.ts";
import { isKeptForBoxes } from "../hub/names.ts";
import { legacyProfileFileName, profileFile, profileFileName, refuseLegacyPath } from "../legacy.ts";
import { followCurrentDefaults } from "../setup/defaults.ts";
import { withoutRepoEnv } from "../repo-env.ts";

export class ProfileError extends Error {}

export async function loadProfile(dir: string): Promise<Profile> {
  const path = profileFile(dir);
  const file = await readJson(path);
  if (!file) throw new ProfileError(`${path}: missing`);
  const profile = checkProfile(withPicksOn({ ...file, workflows: file.workflows ?? {}, settings: file.settings ?? {}, sources: file.sources ?? [] }), path);
  const aboutMe = Bun.file(join(dir, "about-me.md"));
  return { ...profile, sources: followCurrentDefaults(profile.sources), dir, ...((await aboutMe.exists()) ? { aboutMe: await aboutMe.text() } : {}) };
}

/** Takes what other machines pushed before a change here, so the change lands on top of theirs. A profile without a remote has nothing to take. */
export async function pullProfile(dir: string) {
  if (!(await run(dir, "git", "rev-parse", "--abbrev-ref", "@{upstream}")).ok) return;
  const pulled = await run(dir, "git", "pull", "-q", "--rebase", "--no-autostash");
  if (pulled.ok) return;
  const failed = `${dir}: could not take the changes another machine pushed`;
  if (await rebasing(dir)) {
    await run(dir, "git", "rebase", "--abort");
    throw new ProfileError(`${failed}. ${bothChanged(dir, "its remote")} Run git -C ${dir} pull --rebase, then try again.`);
  }
  if ((await run(dir, "git", "status", "--porcelain")).stdout) throw new ProfileError(`${failed}, because ${dir} has changes that are not committed. Commit or discard them, then try again.`);
  const reason = gitReason(pulled.stderr);
  throw new ProfileError(`${failed}${reason ? `: ${reason}. Fix that, then try again.` : "."}`);
}

async function rebasing(dir: string) {
  const paths = await run(dir, "git", "rev-parse", "--git-path", "rebase-merge", "--git-path", "rebase-apply");
  return paths.stdout.split("\n").some((path) => existsSync(resolve(dir, path)));
}

/**
 * Saves answers to hedge.json and commits only that file. Settings merge key by
 * key; every other field, workflows included, replaces the saved one, so a
 * caller removes a workflow override by saving the full override set.
 */
export async function saveAnswers(dir: string, answers: Partial<ProfileFile>, options: { push?: boolean } = {}) {
  refuseLegacyPath(dir);
  const path = profileFile(dir);
  const name = basename(path);
  refuseLegacyPath(path);
  if (options.push) await pullUnder(dir, path, answers);
  refuseLegacyPath(path);
  await writeFile(path, withAnswers(await savedProfile(path), answers));
  const added = await run(dir, "git", "add", "--", name);
  if (!added.ok) throw new ProfileError(`${dir}: could not stage ${name}: ${added.stderr}`);
  const changed = await run(dir, "git", "diff", "--cached", "--quiet", "--", name);
  if (changed.code !== 0 && changed.code !== 1) throw new ProfileError(`${dir}: could not compare ${name}: ${changed.stderr}`);
  if (changed.code === 1) {
    const committed = await run(dir, "git", "commit", "-q", "-m", "Save Hedge answers", "--", name);
    if (!committed.ok) throw new ProfileError(`${dir}: could not commit answers: ${committed.stderr}`);
  }
  if (options.push) await push(dir);
  return changed.code === 1;
}

async function savedProfile(path: string) {
  return checkedSchema(withPicksOn((await readJson(path)) ?? { schema: 1, migrations: [picksTurnOn] }), path);
}

function checkedSchema(current: Record<string, unknown>, path: string) {
  if (current.schema !== 1) throw new ProfileError(`${path}: unknown schema ${String(current.schema)}`);
  return current;
}

function withAnswers(current: Record<string, unknown>, answers: Partial<ProfileFile>) {
  const settings = { ...(current.settings as Record<string, unknown> | undefined), ...answers.settings };
  return JSON.stringify(withNewPicksOn({ ...current, ...answers, settings, schema: 1 }, current.packs), null, 2) + "\n";
}

const rerunHub = "then run hedge hub here again.";
const asItWas = "This machine's profile is as it was. Run hedge hub here again.";

const changedMeanwhile = (dir: string) => new ProfileError(`${dir} changed while hedge hub here ran. Run hedge hub here again.`);

export type ProfileTip = { branch: string; tip: string; profile: Record<string, unknown> };
export type HubTaken = { here: true } | { here: false; because: string };
type HubMachine = { name?: string; role: MachineRole; os: Os };

export async function profileTip(dir: string): Promise<ProfileTip> {
  refuseLegacyPath(dir);
  const path = profileFile(dir);
  refuseLegacyPath(path);
  const step = gitStep(dir);
  const branch = await step("find its branch", {}, "symbolic-ref", "-q", "HEAD");
  const tip = await step("read its head", {}, "rev-parse", "HEAD");
  return { branch, tip, profile: checkedSchema(withPicksOn(JSON.parse(await step("read the profile", {}, "show", `${tip}:${basename(path)}`))), path) };
}

function hubHolder(profile: Record<string, unknown>) {
  if (typeof profile.hub === "string") return profile.hub;
  const alias = (profile.packs as unknown[] | undefined)?.includes("hub") ? (profile.settings as Record<string, unknown> | undefined)?.["hub.alias"] : undefined;
  return typeof alias === "string" ? alias : undefined;
}

export function otherHub(profile: Record<string, unknown>, name: string, machine: HubMachine) {
  const hub = typeof profile.hub === "string" || machine.role !== "hub" ? hubHolder(profile) : undefined;
  return hub === name || hub === machine.name ? undefined : hub;
}

export function refuseNewHolder(dir: string, loaded: Record<string, unknown>, start: ProfileTip) {
  if (hubHolder(loaded) !== hubHolder(start.profile)) throw changedMeanwhile(dir);
}

export const hubAlready = (hub: string) => `${hub} is the hub already, and moving an existing hub is not supported yet. The hub stays ${hub}, and nothing changed.`;

async function refuseChanged(dir: string, start: ProfileTip) {
  const step = gitStep(dir);
  if ((await step("find its branch", {}, "symbolic-ref", "-q", "HEAD")) !== start.branch || (await step("read its head", {}, "rev-parse", "HEAD")) !== start.tip) throw changedMeanwhile(dir);
  if (await step("read its status", {}, "status", "--porcelain", "--untracked-files=no")) throw new ProfileError(`${dir} has changes that are not committed. Commit or discard them, ${rerunHub}`);
}

export async function publishHub(dir: string, start: ProfileTip, hub: string, machine: HubMachine): Promise<HubTaken> {
  const path = profileFile(dir);
  const step = gitStep(dir);
  const other = otherHub(start.profile, hub, machine);
  if (other) throw new ProfileError(hubAlready(other));
  await refuseChanged(dir, start);
  const [remote, remoteRef, tracking] = (await step("find the remote branch to publish to", {}, "for-each-ref", "--format=%(upstream:remotename) %(upstream:remoteref) %(upstream)", start.branch)).split(" ");
  if (!remote || !remoteRef || !tracking) throw new ProfileError(`${dir} has no remote branch to publish the hub to. Set one with git -C ${dir} branch --set-upstream-to, ${rerunHub}`);
  if ((await step("compare it with its remote", {}, "rev-list", "--count", `${tracking}..${start.tip}`)) !== "0") throw new ProfileError(`${dir} has commits that its remote lacks. Push or drop them, ${rerunHub}`);
  const systems = start.profile.systems as ProfileFile["systems"];
  if (start.profile.hub === hub && systems?.[hub] === machine.os) return { here: true };
  const commit = await hubCommit(dir, start.tip, basename(path), withAnswers(start.profile, { hub, systems: { ...systems, [hub]: machine.os } }), `Name ${hub} the hub`);
  await refuseChanged(dir, start);
  const pushed = await run(dir, "git", "push", "-q", `--force-with-lease=${remoteRef}:${start.tip}`, remote, `${commit}:${remoteRef}`);
  if (!pushed.ok) throw new ProfileError(`${dir}: could not publish the hub${because(pushed.stderr)}. ${asItWas}`);
  if ((await run(dir, "git", "symbolic-ref", "-q", "HEAD")).stdout !== start.branch) return { here: false, because: `its checkout left the branch ${start.branch.replace(/^refs\/heads\//, "")}` };
  const pulled = await run(dir, "git", "pull", "-q", "--ff-only");
  if (!pulled.ok) return { here: false, because: gitReason(pulled.stderr) || `git pull exited ${pulled.code}` };
  if (!(await run(dir, "git", "merge-base", "--is-ancestor", commit, "HEAD")).ok) return { here: false, because: "its checkout does not hold the new commit" };
  const now = (await profileTip(dir)).profile.hub;
  return now === hub ? { here: true } : { here: false, because: typeof now === "string" ? `the profile now names ${now} as its hub` : "the profile now names no hub" };
}

async function hubCommit(dir: string, parent: string, name: string, text: string, message: string) {
  const step = gitStep(dir);
  const scratch = await mkdtemp(join(tmpdir(), "hedge-hub-"));
  try {
    const index = { env: { GIT_INDEX_FILE: join(scratch, "index") } };
    await step("read its tree", index, "read-tree", parent);
    const blob = await step("store the new profile", { input: text }, "hash-object", "-w", "--stdin");
    await step("stage the new profile", index, "update-index", "--add", "--cacheinfo", `100644,${blob},${name}`);
    const sign = (await run(dir, "git", "config", "--type=bool", "--get", "commit.gpgSign")).stdout === "true" ? ["-S"] : [];
    return await step("commit the new profile", {}, "commit-tree", ...sign, await step("write its tree", index, "write-tree"), "-p", parent, "-m", message);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const gitStep = (dir: string) => async (what: string, options: RunWith, ...args: string[]) => {
  const result = await runWith(dir, options, "git", ...args);
  if (!result.ok) throw new ProfileError(`${dir}: could not ${what}${because(result.stderr)}. ${asItWas}`);
  return result.stdout;
};

const because = (stderr: string) => {
  const reason = gitReason(stderr);
  return reason ? `: ${reason}` : "";
};

const bringUpToDate = (dir: string, committed: boolean) => `Commit or discard the changes in ${dir} that are not committed. Bring it up to date with git -C ${dir} pull --rebase${committed ? ", or drop setup's commit" : ""}, then run the same hedge setup command again.`;

export const divergedFromOrigin = (dir: string) => `${bothChanged(dir, "origin")} ${bringUpToDate(dir, false)}`;

export const pushedFirst = (dir: string, committed: boolean) => `another machine pushed to your profile before setup could. ${bringUpToDate(dir, committed)}`;

async function pullUnder(dir: string, path: string, answers: Partial<ProfileFile>) {
  const before = await readJson(path);
  await pullProfile(dir);
  const after = await readJson(path);
  const changed = Object.keys(answers).filter((key) => key !== "settings" && JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]));
  if (changed.length) throw new ProfileError(`${dir}: another machine changed ${changed.join(" and ")} in your profile while this command ran. Run the command again to change them on top of that.`);
}

export function bothChanged(dir: string, other: string) {
  return `${dir} and ${other} both have changes the other lacks.`;
}

export type GitRunner = (args: string[]) => Promise<{ ok: boolean; output: string }>;

const defaultGit = (dir: string): GitRunner => async (args) => {
  const result = await run(dir, "git", ...args);
  return { ok: result.ok, output: result.ok ? result.stdout : result.stderr || result.stdout };
};

export async function rebaseNonProfileChanges(dir: string, remoteRef?: string, git: GitRunner = defaultGit(dir)) {
  const fetchArgs = remoteRef ? ["fetch", "-q", "origin", remoteRef] : ["fetch", "-q"];
  if (!(await git(fetchArgs)).ok) return false;
  const target = remoteRef ? "FETCH_HEAD" : "@{upstream}";
  const changed = await git(["log", "--format=", "--name-only", `HEAD..${target}`, "--", profileFileName, legacyProfileFileName]);
  if (!changed.ok || changed.output.trim()) return false;
  if ((await git(["rebase", "-q", "--no-autostash", target])).ok) return true;
  await git(["rebase", "--abort"]);
  return false;
}

async function push(dir: string) {
  const pushed = await run(dir, "git", "push", "-q");
  if (pushed.ok) return;
  if (!pushedBehind(pushed.stderr)) throw pushFailed(dir, pushed.stderr);
  if (!(await rebaseNonProfileChanges(dir))) throw pushFailed(dir, pushed.stderr);
  const retried = await run(dir, "git", "push", "-q");
  if (!retried.ok) throw pushFailed(dir, retried.stderr);
}

export function pushFailed(dir: string, stderr: string) {
  const reason = gitReason(stderr);
  const recovery = pushedBehind(stderr) ? ` ${bothChanged(dir, "its remote")} Run git -C ${dir} pull --rebase, then try again.` : reason ? " Fix that, then try again." : "";
  return new ProfileError(`${dir}: could not push answers${reason ? `: ${reason}.` : "."}${recovery}`);
}

export const pushedBehind = (stderr: string) => /\((fetch first|non-fast-forward)\)|cannot lock ref .*: is at [0-9a-f]+ but expected [0-9a-f]+/.test(stderr);

function gitReason(stderr: string) {
  const line = stderr.split("\n").map((text) => withoutCredentials(text).replace(/\s+/g, " ").trim()).find((text) => text && !text.startsWith("To ") && !text.startsWith("hint:"));
  return line?.replace(/\.$/, "");
}

export const picksTurnOn = "picks-turn-on";

const pickedWorkflows: Array<{ workflow: string; packs: string[] }> = [
  { workflow: "slack-thread", packs: ["slack"] },
  { workflow: "page-owner", packs: ["incident-io"] },
  { workflow: "context-library", packs: ["memory", "context-library"] },
  { workflow: "shell-guards", packs: ["guards"] },
  { workflow: "package-age", packs: ["guards"] },
];

const movedWorkflows: Array<{ workflow: string; from: string }> = [
  { workflow: "quality-loop", from: "orchestration" },
  { workflow: "signal-loop", from: "orchestration" },
  { workflow: "pr-digest", from: "orchestration" },
  { workflow: "dream", from: "hub" },
  { workflow: "provider-recovery", from: "recovery" },
  { workflow: "context-library", from: "context-library" },
];

const listedPicks = (packs: unknown[], workflows: Record<string, unknown>) => pickedWorkflows.filter((item) => !Object.hasOwn(workflows, item.workflow) && item.packs.some((name) => packs.includes(name)));

export function withPicksOn(file: Record<string, unknown>): Record<string, unknown> {
  const { packs, workflows = {}, migrations = [] } = file;
  if (!Array.isArray(packs) || !isRecord(workflows) || !Array.isArray(migrations)) return file;
  const marked = migrations.includes(picksTurnOn);
  const moved = marked ? [] : movedWorkflows.filter((item) => workflows[item.workflow] === true && !packs.includes(item.from));
  const off = Object.fromEntries([...listedPicks(packs, workflows), ...moved].map((item) => [item.workflow, false]));
  return { ...file, workflows: { ...workflows, ...off }, migrations: marked ? migrations : [...migrations, picksTurnOn] };
}

function withNewPicksOn(file: Record<string, unknown>, listedBefore: unknown): Record<string, unknown> {
  const { packs, workflows = {} } = file;
  if (!Array.isArray(packs) || !isRecord(workflows)) return file;
  const before = Array.isArray(listedBefore) ? listedBefore : [];
  const on = listedPicks(packs, workflows).filter((item) => !item.packs.some((name) => before.includes(name)));
  return withPicksOn({ ...file, workflows: { ...workflows, ...Object.fromEntries(on.map((item) => [item.workflow, true])) } });
}

export function workflowDefaults(packs: PackManifest[]): Record<string, boolean> {
  return Object.fromEntries(packs.flatMap((pack) => (pack.workflows ?? []).map((workflow) => [workflow.id, workflow.default])));
}

export function keptWorkflows(saved: Record<string, boolean>, changes: Record<string, boolean>, packs: PackManifest[]): Record<string, boolean> {
  const defaults = workflowDefaults(packs);
  return { ...saved, ...Object.fromEntries(Object.entries(changes).filter(([id, on]) => Object.hasOwn(saved, id) || (Object.hasOwn(defaults, id) && defaults[id] !== on))) };
}

export const validHost = (host: string) => /^[\w][\w.@-]*$/.test(host);

export function machinePath(home: string) {
  return join(home, ".config", "hedge", "machine.json");
}

export async function loadMachine(home: string): Promise<MachineFile | undefined> {
  const path = machinePath(home);
  const file = await readJson(path);
  if (!file) return undefined;
  return checkMachine(file, path);
}

/** Coder sets these in a workspace's login sessions and startup script. */
export function inCoderWorkspace(env: Record<string, string | undefined>) {
  return Boolean(env.CODER_AGENT_URL) || env.CODER === "true";
}

/** The SSH name coder config-ssh gives a workspace, which every machine reaches it by. A box from the pool keeps its bare name. */
export function coderSshName(env: Record<string, string | undefined>): string | undefined {
  const workspace = env.CODER_WORKSPACE_NAME;
  return workspace && validHost(workspace) && !isKeptForBoxes(workspace) ? `coder.${workspace}` : undefined;
}

export function thisMachine(saved: MachineFile | undefined, platform: NodeJS.Platform, env: Record<string, string | undefined>, host = hostname()): KnownMachine {
  const os: Os = platform === "darwin" ? "darwin" : "linux";
  const coder = saved?.coder ?? (os === "linux" && inCoderWorkspace(env) ? true : undefined);
  const role = saved?.role === "hub" ? "hub" : kindOf(os, coder, saved?.role === "devbox");
  const name = saved?.name ?? (coder ? coderSshName(env) : undefined) ?? (validHost(host) ? host : undefined);
  return { ...saved, schema: 1, role, os, ...(coder ? { coder } : {}), ...(name ? { name } : {}) };
}

export function kindOf(os: Os, coder: true | undefined, member: boolean): Exclude<MachineRole, "hub"> {
  if (os === "darwin") return "mac";
  return coder || member ? "devbox" : "linux";
}

export const isMember = (profile: Pick<Profile, "devboxes">, machine: MachineFile) => machine.name !== undefined && Boolean(profile.devboxes?.includes(machine.name));

export const isTheHub = (profile: Pick<Profile, "hub">, machine: { role?: unknown; name?: unknown }) => (profile.hub === undefined ? machine.role === "hub" : machine.name === profile.hub);

export function placedMachine(machine: KnownMachine, profile: Pick<Profile, "hub" | "devboxes">): KnownMachine {
  if (isTheHub(profile, machine)) return { ...machine, role: "hub" };
  return machine.role === "hub" ? { ...machine, role: kindOf(machine.os, machine.coder, isMember(profile, machine)) } : machine;
}

export const asDevbox = (machine: KnownMachine): KnownMachine => ({ ...machine, role: "devbox", os: "linux" });

export async function saveMachine(home: string, machine: MachineFile) {
  if (machine.profileDir) refuseLegacyPath(machine.profileDir);
  const path = machinePath(home);
  refuseLegacyPath(path);
  await mkdir(dirname(path), { recursive: true });
  await writePrivateFile(path, JSON.stringify(machine, null, 2) + "\n");
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  const file = Bun.file(path);
  return (await file.exists()) ? ((await file.json()) as Record<string, unknown>) : undefined;
}

type RunWith = { env?: Record<string, string>; input?: string };

function run(cwd: string, ...command: string[]) {
  return runWith(cwd, {}, ...command);
}

async function runWith(cwd: string, options: RunWith, ...command: string[]) {
  const stdin = options.input === undefined ? "ignore" : new Response(options.input);
  const process = Bun.spawn(command, { cwd, env: { ...withoutRepoEnv(), ...options.env }, stdin, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
  return { ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() };
}

const aiPlans = ["claude", "codex", "both"];
const roles = ["mac", "devbox", "linux", "hub"];

function checkProfile(file: Record<string, unknown>, path: string): ProfileFile {
  const fail = (message: string): never => {
    throw new ProfileError(`${path}: ${message}`);
  };
  if (file.schema !== 1) fail(`unknown schema ${String(file.schema)}`);
  const engine = file.engine;
  if (!isRecord(engine) || typeof engine.repo !== "string" || typeof engine.ref !== "string" || (engine.channel !== "release" && engine.channel !== "track")) {
    fail("engine needs a repo, a ref, and a release or track channel");
  }
  if (!Array.isArray(file.packs) || !file.packs.every((pack) => typeof pack === "string")) fail("packs must list pack names");
  if (!aiPlans.includes(file.plan as string)) fail("plan must be claude, codex, or both");
  if (!Array.isArray(file.sources) || !file.sources.every((source) => isRecord(source) && ["name", "repo", "ref"].every((key) => typeof source[key] === "string"))) {
    fail("each source needs a name, a repo, and a ref");
  }
  for (const source of file.sources as SourceRef[]) {
    if (!sourceName.test(source.name)) fail(`source name ${JSON.stringify(source.name)} must be lowercase words joined by dashes`);
    if (source.repo.startsWith("-") || source.ref.startsWith("-")) fail(`source ${source.name}: repo and ref must not start with -`);
  }
  if (!isRecord(file.settings) || !Object.values(file.settings).every((value) => ["string", "number", "boolean"].includes(typeof value))) fail("settings must map keys to text, numbers, or true and false");
  if (!isRecord(file.workflows) || !Object.values(file.workflows).every((value) => typeof value === "boolean")) fail("workflows must map ids to true or false");
  if (file.migrations !== undefined && !(Array.isArray(file.migrations) && file.migrations.every((item) => typeof item === "string"))) fail("migrations must list names");
  if (file.hub !== undefined && !(typeof file.hub === "string" && validHost(file.hub))) fail("hub must be the SSH name of a machine");
  if (file.systems !== undefined && !(isRecord(file.systems) && Object.entries(file.systems).every(([name, os]) => validHost(name) && (os === "darwin" || os === "linux")))) fail("systems must map SSH names to darwin or linux");
  if (file.overrides !== undefined && !isRecord(file.overrides)) fail("overrides must be an object");
  const config = isRecord(file.overrides) ? file.overrides.config : undefined;
  if (config !== undefined && !Array.isArray(config)) fail("overrides.config must list config entries");
  ((config as unknown[] | undefined) ?? []).forEach((entry, index) => {
    const problem = isRecord(entry) && entry.after !== undefined ? "after names a pack's check, so only a pack's own config item can wait for one" : configEntryProblem(entry);
    if (problem) fail(`overrides.config[${index}]: ${problem}`);
  });
  const models = isRecord(file.overrides) ? file.overrides.models : undefined;
  if (models !== undefined && !(Array.isArray(models) && models.every(isModelRow))) fail("overrides.models must list rows with a role, work, a provider that names a T3 provider instance (claude, not claudeAgent), a model, and an effort");
  return file as ProfileFile;
}

function checkMachine(file: Record<string, unknown>, path: string): MachineFile {
  const fail = (message: string): never => {
    throw new ProfileError(`${path}: ${message}`);
  };
  if (file.schema !== 1) fail(`unknown schema ${String(file.schema)}`);
  if (!roles.includes(file.role as string)) fail("role must be mac, devbox, linux, or hub");
  if (file.name !== undefined && !(typeof file.name === "string" && validHost(file.name))) fail("name must be this machine's SSH name");
  if (file.coder !== undefined && file.coder !== true) fail("coder must be true or left out");
  if (file.profileDir !== undefined && typeof file.profileDir !== "string") fail("profileDir must be a path");
  if (file.devboxes !== undefined && !(Array.isArray(file.devboxes) && file.devboxes.every((host) => typeof host === "string"))) fail("devboxes must list SSH hosts");
  if (file.t3Environments !== undefined && !(isRecord(file.t3Environments) && Object.values(file.t3Environments).every((id) => typeof id === "string"))) fail("t3Environments must map SSH hosts to T3 environment ids");
  const setup = file.setup;
  if (setup !== undefined && (!isRecord(setup) || !Array.isArray(setup.done) || !setup.done.every((step) => typeof step === "string") || (setup.draft !== undefined && !isRecord(setup.draft)))) {
    fail("setup needs a done list and an optional draft object");
  }
  return file as MachineFile;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

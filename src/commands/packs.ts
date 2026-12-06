import type { FetchedSource, HumanStep, KnownMachine, LoadedPack, Owned, Plan, ProfileFile, SettingValue } from "../pack/types.ts";
import { withoutUserinfo } from "../pack/sources.ts";
import { contextPathSetting, contextRepoSetting, resolve, ResolveError } from "../reconciler/resolve.ts";
import { oldNameOnly } from "../pack/aliases.ts";
import { keptWorkflows, workflowDefaults } from "../profile/profile.ts";
import { FlagError, parseSetupFlags, type SetupFlags } from "../setup/flags.ts";
import { memoryRepo, namedMemory, newMemoryRepo, shareableProfileOrigin } from "../setup/profile.ts";
import { catalogAliases, changedPacks, settingsFrom, title, unmetNeeds } from "../setup/questions.ts";
import { activePacks, type ChangeContext, manifests, saveAndApply } from "./change.ts";
import { refuseClashes, stageSources, type StagedSources, takeSourceFlags, withStaged, withStaging, withWanted } from "./sources.ts";

const usage = "hedge packs [--source <name>=<repo>[@ref]]... [--add <pack>]... [--remove <pack>]... [--workflows <id=on|off,...>] [--set <pack.key=value>]...";
const sourceNote = "--source adds a pack source, such as your team's, and turns on each of its packs that you do not --remove. For a source your profile has, it moves the source to that repo or ref and keeps your packs.";

/** Lists the packs, or turns packs and workflows on and off. */
export async function packsCommand(args: string[], context: ChangeContext): Promise<number> {
  const { sources, rest } = takeSourceFlags(args);
  const flags = parseSetupFlags(rest);
  if (flags.nonInteractive) throw new FlagError(`hedge packs asks nothing, so it takes no --chat or --non-interactive. Usage: ${usage}`);
  if (flags.preset !== undefined || flags.plan !== undefined || flags.devbox !== undefined) throw new FlagError(`usage: ${usage}`);
  if (!sources.length && !flags.add.length && !flags.remove.length && !Object.keys(flags.workflows).length && !Object.keys(flags.set).length) return await listPacks(context), 0;
  if (!sources.length) return changePacks(context, flags);
  return withStaging(async (dir) => changePacks(context, flags, await stageSources(sources, context.sources, dir)));
}

async function changePacks(context: ChangeContext, flags: SetupFlags, staged?: StagedSources): Promise<number> {
  const base = withStaged(context.sources, staged?.filled ?? []);
  const sources = withStaged(withStaged(base, staged?.moved ?? []), staged?.fetched ?? []);
  if (staged) refuseClashes(sources);
  const catalog = { packs: sources.flatMap((source) => ("error" in source ? [] : source.packs)) };
  const known = manifests(catalog);
  const aliases = staged ? stagedAliases(catalog) : catalogAliases(catalog);
  const names = new Set(known.filter((manifest) => manifest.name !== "base").map((manifest) => manifest.name));
  for (const name of [...flags.add, ...flags.remove]) {
    if (name === "base") throw new FlagError("the base pack is always on");
    if (!names.has(name) && !aliases.has(name) && !(flags.remove.includes(name) && context.profile.packs.includes(name))) throw new FlagError(`no pack named ${name}. Packs: ${[...names].join(", ")}`);
  }
  const defaults = workflowDefaults(known);
  for (const id of Object.keys(flags.workflows)) if (!Object.hasOwn(defaults, id)) throw new FlagError(`--workflows: no workflow named ${id}`);
  const settings = settingsFrom(flags, catalog);

  const ticked = (staged?.fetched ?? []).filter((source) => staged!.added.includes(source.ref.name)).flatMap((source) => source.packs.map((pack) => pack.manifest.name));
  const packs = changedPacks(context.profile.packs, [...ticked, ...flags.add], flags.remove);
  const listed = (list: string[], name: string) => list.some((item) => (aliases.get(item)?.pack ?? item) === name);
  const [unmet] = unmetNeeds(packs, catalog);
  if (unmet) throw new FlagError(`${title(unmet.pack, catalog.packs)} needs ${unmet.needs.map((name) => title(name, catalog.packs)).join(", ")}. Add ${unmet.needs.join(", ")}, or remove ${unmet.pack}.`);
  const workflows = keptWorkflows(context.profile.workflows, flags.workflows, known);
  const saved = staged ? { sources: context.savedSources } : undefined;
  const answers: Partial<ProfileFile> = { packs, workflows, ...(staged && saved ? { sources: withWanted(saved.sources ?? [], staged.wanted) } : {}) };
  const addsMemory = flags.add.includes("memory") && packs.includes("memory");
  const given = { ...settings };
  const makeMemory = addsMemory ? await chooseMemory(context, settings) : undefined;
  const checked = staged ? checkStaged(context, staged, base, sources, { ...answers, settings: { ...context.profile.settings, ...settings } }) : undefined;
  for (const manifest of known) {
    for (const workflow of manifest.workflows ?? []) {
      if (!workflow.risk) continue;
      const wasOn = listed(context.profile.packs, manifest.name) && (context.profile.workflows[workflow.id] ?? workflow.default);
      const isOn = listed(packs, manifest.name) && (workflows[workflow.id] ?? workflow.default);
      if (isOn && (!wasOn || flags.workflows[workflow.id] === true)) context.print(`Before you use ${workflow.name}: ${workflow.risk}`);
    }
  }
  const readSettings = [...new Set([...(checked ? settingsRead(checked, catalog.packs) : []), ...(addsMemory ? savedMemoryKeysRead(context.profile.settings, given) : [])])].filter((key) => given[key] === undefined);
  await makeMemory?.();
  const after = (checked ? resolve({ ...context.profile, dir: context.profileDir, ...answers, settings: { ...context.profile.settings, ...settings } }, context.plan.machine, sources) : context.preview({ packs, workflows, settings: { ...context.profile.settings, ...settings } })).workflows;
  for (const [id, on] of Object.entries(flags.workflows)) {
    const state = after.find((workflow) => workflow.id === id);
    if (on && state && !state.active && state.reason) context.print(`${id} is on in your profile, but stays off: ${state.reason}.`);
  }
  return saveAndApply(context, { ...answers, settings }, staged ? "your packs and pack sources" : "your packs", { settings: readSettings, ...(saved ? { saved, keys: readByPreflight } : {}) });
}

const readByPreflight: Array<keyof ProfileFile> = ["plan", "hub", "devboxes", "systems", "overrides", "settings"];

async function chooseMemory(context: ChangeContext, settings: Record<string, SettingValue>): Promise<() => Promise<void>> {
  const { named, kind } = namedMemory({ ...context.profile.settings, ...settings });
  const existing = await memoryRepo(context.machine, named, undefined, kind);
  if (existing) {
    if (existing.repo !== named) settings[existing.key] = existing.repo;
    return () => existing.make(context.print);
  }
  const profile = await shareableProfileOrigin(context.machine, context.profileDir);
  if (profile) {
    settings["context.repo"] = profile;
    return async () => context.print(`✓ Using ${profile} for memory and context`);
  }
  const created = await newMemoryRepo(context.machine);
  settings[created.key] = created.repo;
  return () => created.make(context.print);
}

function checkStaged(context: ChangeContext, staged: StagedSources, base: FetchedSource[], sources: FetchedSource[], answers: Partial<ProfileFile>): Plan {
  const plan = (machine: KnownMachine, fields: Partial<ProfileFile>, from: FetchedSource[]) => attempt(() => resolve({ ...context.profile, dir: context.profileDir, ...fields }, machine, from));
  const [here, ...others] = [context.plan.machine, ...machinesOf(context.profile)].map((machine) => ({ machine, was: plan(machine, {}, base), now: plan(machine, answers, sources) }));
  const after = here!.now;
  if ("error" in after) throw new FlagError(`${withoutUserinfo(after.error)}. Hedge changed nothing`);
  for (const { machine, was, now } of others) {
    if ("error" in now && (!("error" in was) || was.error !== now.error)) throw new FlagError(`${machine.name ? `on ${machine.name}` : `on a ${machine.role} machine`}, ${withoutUserinfo(now.error)}. Hedge changed nothing`);
  }
  for (const source of staged.fetched) context.print(`✓ ${source.ref.name} at ${source.ref.ref} has ${source.packs.map((pack) => pack.manifest.name).join(", ")}`);
  const was = "error" in here!.was ? undefined : here!.was;
  const unseen = (old: Plan["packs"][number]) => staged.unseen.length > 0 && old.source === "";
  const lost = after.packs.filter((pack) => {
    const old = was?.packs.find((one) => one.name === pack.name);
    return !pack.available && (old?.available !== false || unseen(old));
  });
  if (lost.length) throw new FlagError(`${lost.map((pack) => `${pack.name} ${pack.reason ?? "is not available"}`).join("; ")}. Remove ${lost.length === 1 ? "it" : "them"} with --remove, or pick a ref that has ${lost.length === 1 ? "it" : "them"}. Hedge changed nothing`);
  const newlyUnanswered = (old: Plan | undefined, now: Plan) => now.unanswered.filter((setting) => !old?.unanswered.some((one) => one.key === setting.key));
  const missing = [
    ...newlyUnanswered(was, after),
    ...others.flatMap(({ was: old, now }) => ("error" in now ? [] : newlyUnanswered("error" in old ? undefined : old, now))),
  ].filter((setting, index, all) => all.findIndex((other) => other.key === setting.key) === index);
  if (missing.length) {
    throw new FlagError(`${missing.length === 1 ? "this setting has" : "these settings have"} no default and no value: ${missing.map((setting) => `${setting.key} (${setting.question})`).join(", ")}. Hedge changed nothing. Run the same command again with ${missing.map((setting) => `--set ${setting.key}=<value>`).join(" ")}`);
  }
  const stagedPacks = new Set(staged.fetched.flatMap((source) => source.packs.map((pack) => pack.manifest.name)));
  for (const workflow of after.workflows) {
    const waited = was?.workflows.find((old) => old.id === workflow.id)?.reason === workflow.reason;
    if (stagedPacks.has(workflow.pack) && !workflow.active && workflow.reason?.startsWith("waits for setting") && !waited) context.print(`${workflow.id} stays off: it ${workflow.reason}.`);
  }
  return after;
}

function machinesOf(profile: ProfileFile): KnownMachine[] {
  const named = (name: string, role: "hub" | "devbox"): KnownMachine[] => {
    const linux: KnownMachine = { schema: 1, role, os: "linux", name };
    const mac: KnownMachine = { schema: 1, role: role === "hub" ? role : "mac", os: "darwin", name };
    const system = profile.systems?.[name];
    const member: KnownMachine = { schema: 1, role: "linux", os: "linux", name };
    return system === "darwin" ? [mac] : system === "linux" ? (role === "devbox" ? [linux, member] : [linux]) : role === "devbox" ? [linux, member, mac] : [linux, mac];
  };
  return [
    { schema: 1, role: "mac", os: "darwin" },
    { schema: 1, role: "linux", os: "linux" },
    { schema: 1, role: "devbox", os: "linux" },
    ...(profile.hub ? named(profile.hub, "hub") : [{ schema: 1, role: "hub", os: "linux" } as const]),
    ...(profile.devboxes ?? []).filter((name) => name !== profile.hub).flatMap((name) => named(name, "devbox")),
  ];
}

function stagedAliases(catalog: { packs: LoadedPack[] }) {
  try {
    return catalogAliases(catalog);
  } catch (error) {
    throw new FlagError(`${error instanceof Error ? error.message : String(error)}. Hedge changed nothing`);
  }
}

function attempt(work: () => Plan): Plan | { error: string } {
  try {
    return work();
  } catch (error) {
    if (error instanceof ResolveError) return { error: error.message };
    throw error;
  }
}

function settingsRead(plan: Plan, packs: LoadedPack[]) {
  const on = new Set(plan.packs.filter((pack) => pack.available).map((pack) => pack.name));
  return packs
    .filter((pack) => on.has(pack.manifest.name))
    .flatMap((pack) => pack.manifest.settings ?? [])
    .flatMap((setting) => [setting.key, ...(setting.fromContext ? [contextRepoSetting, contextPathSetting, ...(setting.fromContext.unlessSet ? [setting.fromContext.unlessSet] : [])] : [])]);
}

function savedMemoryKeysRead(saved: Record<string, unknown>, given: Record<string, unknown>) {
  const read: string[] = [];
  for (const key of ["memory.repo", "context.repo"]) {
    if (given[key] !== undefined) return read;
    read.push(key);
    if (saved[key] !== undefined) return read;
  }
  return read;
}

function affectedWorkflows(plan: Plan, steps: Array<Owned<HumanStep>>): Set<string> {
  const ids = new Set<string>();
  const gated = [
    ...plan.jobs,
    ...plan.steps,
    ...plan.config,
    ...(plan.onHub ? (plan.catalog ?? []) : []),
  ];
  for (const step of steps) {
    if (step.workflow) ids.add(step.workflow);
    for (const item of gated) {
      if (item.workflow && item.after === step.id && item.pack === step.pack) ids.add(item.workflow);
    }
  }
  return ids;
}

async function listPacks(context: ChangeContext) {
  const on = new Set(activePacks(context).map((manifest) => manifest.name));
  const aliases = catalogAliases(context);
  const partly = oldNameOnly(aliases, context.profile.packs);
  const missing = context.plan.packs.filter((pack) => !pack.available);
  const left = context.humanLeft ? await context.humanLeft() : { failing: [], unchecked: [] };
  const failingPacks = new Set(left.failing.map((step) => step.pack));
  const uncheckedPacks = new Set(left.unchecked.map((step) => step.pack));
  const failingWorkflows = affectedWorkflows(context.plan, left.failing);
  const uncheckedWorkflows = affectedWorkflows(context.plan, left.unchecked);
  const workflowState = (workflow: Plan["workflows"][number]) => {
    if (!workflow.active) return workflow.reason && workflow.reason !== "turned off" ? `off: ${workflow.reason}` : "off";
    if (failingWorkflows.has(workflow.id)) return "needs setup";
    if (uncheckedWorkflows.has(workflow.id)) return "not checked";
    return "on";
  };
  context.print("Your packs:");
  for (const manifest of manifests(context)) {
    const needsSetup = on.has(manifest.name) && failingPacks.has(manifest.name);
    const notChecked = on.has(manifest.name) && !needsSetup && uncheckedPacks.has(manifest.name);
    const mark =
      needsSetup ? "~"
      : notChecked ? "?"
      : manifest.name === "base" || (on.has(manifest.name) && !partly.has(manifest.name)) ? "✓"
      : "·";
    context.print(`  ${mark} ${manifest.name}  ${manifest.summary}`);
    if (on.has(manifest.name) && partly.has(manifest.name))
      for (const name of context.profile.packs.filter((name) => aliases.get(name)?.pack === manifest.name)) context.print(`      The old name ${name} selects only: ${aliases.get(name)!.workflows.join(", ")}. Add ${manifest.name} for the whole pack.`);
    const workflows = context.plan.workflows.filter((workflow) => workflow.pack === manifest.name);
    if (on.has(manifest.name) && workflows.length) context.print(`      Workflows: ${workflows.map((workflow) => `${workflow.id} ${workflowState(workflow)}`).join(", ")}`);
    if (on.has(manifest.name)) for (const workflow of manifest.workflows ?? []) if (workflow.risk) context.print(`      Terms note for ${workflow.id}: ${workflow.risk}`);
  }
  for (const pack of missing) context.print(`  ! ${pack.name}  is in your profile, but ${pack.reason ?? "its source is not here"}`);
  if (left.failing.length) context.print("Some packs still need setup on this machine. Run hedge doctor to see what is left.");
  if (left.unchecked.length) context.print("Some setup checks did not finish in time. Run hedge doctor to check them.");
  context.print("");
  context.print(`Change them with ${usage}.`);
  context.print(sourceNote);
}

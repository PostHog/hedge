import type { FetchedSource, HumanStep, Owned, Plan, ProfileFile } from "../pack/types.ts";
import { withoutUserinfo } from "../pack/sources.ts";
import { ResolveError } from "../reconciler/resolve.ts";
import { oldNameOnly } from "../pack/aliases.ts";
import { keptWorkflows, workflowDefaults } from "../profile/profile.ts";
import { FlagError, parseSetupFlags, type SetupFlags } from "../setup/flags.ts";
import { memoryRepo, namedMemory, newMemoryRepo, shareableProfileOrigin } from "../setup/profile.ts";
import { catalogAliases, changedPacks, settingsFrom, title, unmetNeeds } from "../setup/questions.ts";
import { activePacks, type ChangeContext, manifests, saveAndApply } from "./change.ts";
import { savedSources, stageSources, type StagedSources, takeSourceFlags, withStaged, withStaging, withWanted } from "./sources.ts";

const usage = "hedge packs [--source <name>=<repo>[@ref]]... [--add <pack>]... [--remove <pack>]... [--workflows <id=on|off,...>] [--set <pack.key=value>]...";
const sourceNote = "--source adds a pack source, such as your team's, and turns on each of its packs that you do not --remove. For a source your profile has, it moves the source to that repo or ref and keeps your packs.";

/** Lists the packs, or turns packs and workflows on and off, and adds or moves pack sources. */
export async function packsCommand(args: string[], context: ChangeContext): Promise<number> {
  const { sources, rest } = takeSourceFlags(args);
  const flags = parseSetupFlags(rest);
  if (flags.nonInteractive) throw new FlagError(`hedge packs asks nothing, so it takes no --chat or --non-interactive. Usage: ${usage}`);
  if (flags.preset !== undefined || flags.plan !== undefined || flags.devbox !== undefined) throw new FlagError(`usage: ${usage}`);
  if (!sources.length && !flags.add.length && !flags.remove.length && !Object.keys(flags.workflows).length && !Object.keys(flags.set).length) return await listPacks(context), 0;
  if (!sources.length) return changePacks(context, flags);
  return withStaging(async (dir) => changePacks(context, flags, await stageSources(sources, context.profile.sources, dir)));
}

async function changePacks(context: ChangeContext, flags: SetupFlags, staged?: StagedSources): Promise<number> {
  const sources = withStaged(context.sources, staged?.fetched ?? []);
  const catalog = { packs: sources.flatMap((source) => ("error" in source ? [] : source.packs)) };
  const known = manifests(catalog);
  const aliases = catalogAliases(catalog);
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
  const answers: Partial<ProfileFile> = { packs, workflows, ...(staged ? { sources: withWanted(await savedSources(context.profileDir), staged.wanted) } : {}) };
  const stagedKeys = staged ? checkStaged(context, staged, sources, { packs, workflows, sources: withWanted(context.profile.sources, staged.wanted), settings: { ...context.profile.settings, ...settings } }) : [];
  for (const manifest of known) {
    for (const workflow of manifest.workflows ?? []) {
      if (!workflow.risk) continue;
      const wasOn = listed(context.profile.packs, manifest.name) && (context.profile.workflows[workflow.id] ?? workflow.default);
      const isOn = listed(packs, manifest.name) && (workflows[workflow.id] ?? workflow.default);
      if (isOn && (!wasOn || flags.workflows[workflow.id] === true)) context.print(`Before you use ${workflow.name}: ${workflow.risk}`);
    }
  }
  const addsMemory = flags.add.includes("memory") && packs.includes("memory");
  const readSettings = [...stagedKeys.filter((key) => settings[key] === undefined), ...(addsMemory ? savedMemoryKeysRead(context.profile.settings, settings) : [])];
  if (addsMemory) {
    const { named, kind } = namedMemory({ ...context.profile.settings, ...settings });
    const existing = await memoryRepo(context.machine, named, undefined, kind);
    if (existing) {
      await existing.make(context.print);
      if (existing.repo !== named) settings[existing.key] = existing.repo;
    } else {
      const profile = await shareableProfileOrigin(context.machine, context.profileDir);
      if (profile) {
        context.print(`✓ Using ${profile} for memory and context`);
        settings["context.repo"] = profile;
      } else {
        const created = await newMemoryRepo(context.machine);
        await created.make(context.print);
        settings[created.key] = created.repo;
      }
    }
  }
  const after = context.preview({ ...answers, settings: { ...context.profile.settings, ...settings } }, sources).workflows;
  for (const [id, on] of Object.entries(flags.workflows)) {
    const state = after.find((workflow) => workflow.id === id);
    if (on && state && !state.active && state.reason) context.print(`${id} is on in your profile, but stays off: ${state.reason}.`);
  }
  return saveAndApply(context, { ...answers, settings }, staged ? "your packs and pack sources" : "your packs", readSettings);
}

/**
 * Checks the profile with the staged sources before anything is saved: packs
 * must not clash, each pack the change turns on or keeps must stay available,
 * and each setting a staged pack needs must have a value. Returns the setting
 * keys of the staged packs, which the change decides on.
 */
function checkStaged(context: ChangeContext, staged: StagedSources, sources: FetchedSource[], answers: Partial<ProfileFile>) {
  let plan: Plan;
  try {
    plan = context.preview(answers, sources);
  } catch (error) {
    if (error instanceof ResolveError) throw new FlagError(`${withoutUserinfo(error.message)}. Hedge changed nothing`);
    throw error;
  }
  for (const source of staged.fetched) context.print(`✓ ${source.ref.name} at ${source.ref.ref} has ${source.packs.map((pack) => pack.manifest.name).join(", ")}`);
  const wasAvailable = new Map(context.plan.packs.map((pack) => [pack.name, pack.available]));
  const lost = plan.packs.filter((pack) => !pack.available && wasAvailable.get(pack.name) !== false);
  if (lost.length) throw new FlagError(`${lost.map((pack) => `${pack.name} ${pack.reason ?? "is not available"}`).join("; ")}. Remove ${lost.length === 1 ? "it" : "them"} with --remove, or pick a ref that has ${lost.length === 1 ? "it" : "them"}. Hedge changed nothing`);
  const keys = staged.fetched.flatMap((source) => source.packs.flatMap((pack) => (pack.manifest.settings ?? []).map((setting) => setting.key)));
  const missing = plan.unanswered.filter((setting) => keys.includes(setting.key));
  if (missing.length) {
    throw new FlagError(`${missing.length === 1 ? "this setting has" : "these settings have"} no default and no value: ${missing.map((setting) => `${setting.key} (${setting.question})`).join(", ")}. Hedge changed nothing. Run the same command again with ${missing.map((setting) => `--set ${setting.key}=<value>`).join(" ")}`);
  }
  return keys;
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

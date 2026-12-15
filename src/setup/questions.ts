import { packAliases, packNamed, packsNamed } from "../pack/aliases.ts";
import type { AiPlan, AvailableSource, LoadedPack, PackManifest, PackSetting, ProfileFile, SettingValue } from "../pack/types.ts";
import { catalogOrder, defaultParts, isHidden, packCatalog, switchOf, type LegacyPreset } from "../catalog.ts";
import { keptWorkflows, workflowDefaults } from "../profile/profile.ts";
import { carriedPacks, keptPacks } from "../reconciler/resolve.ts";
import { settingText } from "../pack/entries.ts";
import { FlagError, hasPicks, parseSettingValue, type SetupFlags } from "./flags.ts";
import type { Step, StepOutcome } from "./runner.ts";
import { teamSources } from "./signins.ts";
import type { Terminal } from "./terminal.ts";
import { withLoopEntries } from "../profile/loop-entries.ts";

export type Draft = Partial<Pick<ProfileFile, "packs" | "plan" | "settings" | "workflows" | "sources">> & {
  inferred?: string[];
};

export function answered(draft: Draft, settings: Record<string, SettingValue>): Draft {
  return { settings: { ...draft.settings, ...settings }, inferred: draft.inferred?.filter((key) => !Object.hasOwn(settings, key)) };
}

export type Catalog = {
  /** The engine source first, then each team source. */
  sources: AvailableSource[];
  packs: LoadedPack[];
  /** Packs from team sources: setup offers them only to the team's members, and ticks them by default. */
  teamPacks: string[];
  /** True once GitHub sign-in has shown which team sources this person may use. */
  teamsKnown: boolean;
  add(source: AvailableSource): void;
};

/** Team sources that GitHub sign-in has yet to decide on: their packs may name more workflows and settings. */
function pendingTeams(catalog: Pick<Catalog, "sources" | "teamsKnown">) {
  return catalog.teamsKnown ? [] : teamSources.map(({ source }) => source.name).filter((name) => !catalog.sources.some((loaded) => loaded.ref.name === name));
}

const laterWorkflow = (catalog: Pick<Catalog, "sources" | "teamsKnown">) => pendingTeams(catalog).length > 0;
const laterSetting = (catalog: Pick<Catalog, "sources" | "teamsKnown">, key: string) => pendingTeams(catalog).some((name) => key.startsWith(`${name}.`));

/** True when some flag names a workflow or setting that only a team pack, still to be fetched, can have. */
export function waitsForTeams(flags: SetupFlags, catalog: Catalog) {
  const manifests = catalog.packs.map((pack) => pack.manifest);
  const known = workflowDefaults(manifests);
  const keys = new Set(manifests.flatMap((manifest) => (manifest.settings ?? []).map((setting) => setting.key)));
  return Object.keys(flags.workflows).some((id) => !Object.hasOwn(known, id) && laterWorkflow(catalog)) || Object.keys(flags.set).some((key) => !keys.has(key) && laterSetting(catalog, key));
}

export type QuestionContext = {
  terminal: Terminal;
  flags: SetupFlags;
  catalog: Catalog;
  draft: Draft;
  /** Saves answers to the machine file's draft before the step counts as done. */
  answer(fields: Draft): Promise<void>;
  defaultPlan: AiPlan;
  /** This machine's IANA time zone, such as Europe/Berlin, when it has one. */
  timeZone: string | undefined;
  draftMayBeBehind?: boolean;
};

/** The value of the longest prefix of the time zone in the setting's defaultByTimeZone. */
export function timeZoneDefault(setting: PackSetting, timeZone: string | undefined) {
  if (!timeZone) return undefined;
  const prefix = Object.keys(setting.defaultByTimeZone ?? {})
    .filter((key) => timeZone.startsWith(key))
    .sort((left, right) => right.length - left.length)[0];
  return prefix === undefined ? undefined : setting.defaultByTimeZone![prefix];
}

/** Settings that setup fills itself, so it never asks them. */
export const filledBySetup = new Set(["memory.repo"]);

const planLabels: Record<AiPlan, string> = { both: "Claude and ChatGPT", claude: "Claude", codex: "ChatGPT" };

export function packsStep(context: QuestionContext): Step {
  return { id: "packs", title: "Pick your packs", minutes: 1, kind: "question", run: () => askPacks(context) };
}

export function plansStep(context: QuestionContext): Step {
  return { id: "plans", title: "Your AI plans", minutes: 0.5, kind: "question", run: () => askPlan(context) };
}

export function settingSteps(context: QuestionContext, asked: PackSetting[]): Step[] {
  return asked
    .filter((setting) => !filledBySetup.has(setting.key))
    .map((setting) => ({ id: `setting:${setting.key}`, title: setting.question, minutes: 0.5, kind: "question" as const, run: () => askSetting(context, setting) }));
}

const recommended: LegacyPreset = { parts: defaultParts(), workflows: {} };

const presetWorkflows = (preset: LegacyPreset | undefined, saved: Draft) => ({ ...preset?.workflows, ...saved.workflows });

function presetPacks(preset: LegacyPreset, catalog: Catalog, removed: string[]) {
  const loaded = new Set(catalog.packs.map((pack) => pack.manifest.name));
  return [...new Set([...preset.parts.filter((name) => loaded.has(name)), ...teamPicks(catalog.teamPacks, catalog, removed)])];
}

export const catalogAliases = (catalog: Pick<Catalog, "packs">) => packAliases(catalog.packs.map((pack) => pack.manifest));

export function changedPacks(current: string[], add: string[], remove: string[]) {
  return [...new Set([...current, ...add])].filter((name) => !remove.includes(name));
}

export function choosablePacks(catalog: Pick<Catalog, "packs">) {
  const order = catalogOrder();
  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
  return catalog.packs
    .map((pack) => pack.manifest)
    .filter((manifest) => manifest.name !== "base")
    .sort((left, right) => rank(left.name) - rank(right.name));
}

/** Turns --add, --remove and --workflows into packs and workflow overrides, on top of the saved picks, or of the recommended parts on the first run, or of an old --preset. Checks every name. */
export function picksFrom(flags: SetupFlags, catalog: Catalog, saved: Draft = {}): Required<Pick<Draft, "packs" | "workflows">> {
  const preset = flags.preset === undefined ? recommended : Object.hasOwn(packCatalog.presets, flags.preset) ? packCatalog.presets[flags.preset] : undefined;
  if (!preset) throw new FlagError(`--preset ${flags.preset}: choose ${Object.keys(packCatalog.presets).join(", ")}, or leave it out for the recommended packs`);
  const kept = saved.packs && flags.preset === undefined;
  const aliases = catalogAliases(catalog);
  const names = new Set([...choosablePacks(catalog).map((manifest) => manifest.name), ...aliases.keys(), ...teamSources.map((team) => team.source.name)]);
  for (const name of [...flags.add, ...flags.remove]) {
    if (name === "base") throw new FlagError("the base pack is always on");
    if (!names.has(name)) throw new FlagError(`no pack named ${name}. Packs: ${[...names].join(", ")}`);
  }
  const packs = changedPacks(kept ? saved.packs! : presetPacks(preset, catalog, flags.remove), flags.add, flags.remove);
  const manifests = catalog.packs.map((pack) => pack.manifest);
  const known = workflowDefaults(manifests);
  for (const id of Object.keys(flags.workflows)) if (!Object.hasOwn(known, id) && !laterWorkflow(catalog)) throw new FlagError(`--workflows: no workflow named ${id}`);
  const workflows = keptWorkflows(saved.workflows ?? {}, { ...presetWorkflows(kept ? undefined : preset, saved), ...flags.workflows }, manifests);
  const [unmet] = unmetNeeds(packs, workflows, catalog);
  if (unmet) throw new FlagError(`${title(unmet.pack, catalog.packs)} needs ${unmet.needs.map((name) => title(name, catalog.packs)).join(", ")}. Add ${unmet.needs.join(", ")}, or remove ${unmet.pack}.`);
  refuseKeptRemoval(packs, workflows, flags.remove, catalog);
  return { packs, workflows };
}

const keptOff: Record<string, string> = { "mcp-gateway": "add --workflows mcp-gateway=off", coder: "keep Coder and stop its token grants with --workflows devbox-tokens=off alone" };

export function refuseKeptRemoval(listed: string[], workflows: Record<string, boolean>, removed: string[], catalog: Pick<Catalog, "packs">) {
  const aliases = catalogAliases(catalog);
  const [kept] = keptPacks({ packs: listed, workflows }).filter((move) => removed.some((name) => packNamed(aliases, name) === move.pack));
  if (kept) throw new FlagError(`${title(kept.pack, catalog.packs)} stays on while ${title(kept.by, catalog.packs)} is on. Remove ${kept.by} too, or ${keptOff[kept.pack]}.`);
}

export function teamPicks(names: string[], catalog: Pick<Catalog, "packs">, removed: string[]): string[] {
  const aliases = catalogAliases(catalog);
  const picked = names.filter((name) => !removed.includes(name));
  const carried = keptPacks({ packs: picked, workflows: {} }).map((move) => move.pack);
  const found = new Set<string>();
  const seen = new Set<string>(carried);
  const add = (name: string) => {
    if (name === "base" || seen.has(name)) return;
    seen.add(name);
    for (const required of catalog.packs.find((pack) => pack.manifest.name === packNamed(aliases, name))?.manifest.requires ?? []) add(required);
    found.add(name);
  };
  picked.forEach(add);
  return [...found].filter((name) => !removed.includes(name));
}

/** Picked packs whose required packs are not picked. */
export function unmetNeeds(listed: string[], workflows: Record<string, boolean>, catalog: Pick<Catalog, "packs">) {
  const aliases = catalogAliases(catalog);
  const packs = packsNamed(aliases, listed);
  const carried = carriedPacks({ packs: listed, workflows }, packs).map((item) => item.pack);
  const has = (name: string) => [...listed, ...carried].some((item) => item === name || item === packNamed(aliases, name));
  return catalog.packs
    .map((pack) => pack.manifest)
    .filter((manifest) => packs.includes(manifest.name))
    .map((manifest) => ({ pack: manifest.name, needs: (manifest.requires ?? []).filter((name) => name !== "base" && !has(name)) }))
    .filter((item) => item.needs.length);
}

export function settingsFrom(flags: SetupFlags, catalog: Pick<Catalog, "packs"> & Partial<Pick<Catalog, "sources" | "teamsKnown">>): Record<string, SettingValue> {
  const settings = catalog.packs.flatMap((pack) => pack.manifest.settings ?? []);
  const later = (key: string) => laterSetting({ sources: catalog.sources ?? [], teamsKnown: catalog.teamsKnown ?? true }, key);
  return Object.fromEntries(
    Object.entries(flags.set).flatMap(([key, raw]) => {
      const setting = settings.find((item) => item.key === key);
      if (!setting && later(key)) return [];
      if (!setting) throw new FlagError(`--set ${key}: no pack has this setting`);
      if (skipped(setting, raw)) return [];
      return [[key, parseSettingValue(setting, raw)]];
    }),
  );
}

async function askPacks(context: QuestionContext): Promise<StepOutcome> {
  const { terminal, flags, catalog, draft } = context;
  const last = draft.packs && !hasPicks(flags) ? { packs: draft.packs, workflows: draft.workflows ?? {} } : undefined;
  const picked = last ?? picksFrom(flags, catalog, draft);
  const show = (picks: typeof picked) => terminal.print(`  ✓ ${packList(picks.packs, catalog)}`);
  if (flags.nonInteractive) return context.answer(picked).then(() => show(picked));
  terminal.print("? Which packs do you want?");
  terminal.print("  A pack is a set of workflows. Base is always on. Read what each does on the explainer page.");
  if (last || hasPicks(flags)) {
    terminal.print(`  From your ${last ? "last answer" : "command"}: ${packList(picked.packs, catalog)}`);
    const changed = Object.entries(flags.workflows).map(([id, on]) => `${id} ${on ? "on" : "off"}`);
    if (changed.length) terminal.print(`  Workflows: ${changed.join(", ")}`);
    const reply = await askUntil(terminal, "Press ↵ to keep them, or e to change them: ", (text) => (text === "" ? "keep" : text.toLowerCase() === "e" ? "edit" : undefined));
    if (reply === "keep") return context.answer(picked).then(() => show(picked));
  }
  const index = await chooseFrom(terminal, [`Recommended  ${packList(presetPacks(recommended, catalog, []), catalog)}`, "One by one"], 0, "Recommended");
  const chosen = index === 0 ? { packs: presetPacks(recommended, catalog, []), workflows: keptWorkflows(draft.workflows ?? {}, presetWorkflows(recommended, draft), catalog.packs.map((pack) => pack.manifest)) } : await oneByOne(terminal, catalog, picked);
  await context.answer(chosen);
  show(chosen);
}

async function oneByOne(terminal: Terminal, catalog: Catalog, current: { packs: string[]; workflows: Record<string, boolean> }) {
  const aliases = catalogAliases(catalog);
  const carriedNow = carriedPacks(current, packsNamed(aliases, current.packs)).map((item) => item.pack);
  const packs: string[] = [];
  const wanted: string[] = [];
  const off: string[] = [];
  const chosen: string[] = [];
  for (const manifest of choosablePacks(catalog)) {
    const listed = current.packs.filter((name) => packNamed(aliases, name) === manifest.name);
    if (isHidden(manifest.name)) {
      packs.push(...listed);
      continue;
    }
    terminal.print(`  ${packTitle(manifest)}: ${manifest.summary}`);
    if (!(await yesNo(terminal, "  Turn it on?", listed.length > 0 || carriedNow.includes(manifest.name)))) off.push(manifest.name);
    else {
      chosen.push(manifest.name);
      if (listed.length) packs.push(...listed);
      else wanted.push(manifest.name);
    }
  }
  const workflows = { ...current.workflows };
  for (const name of chosen) {
    const workflow = switchOf(name)?.workflow;
    if (workflow && workflows[workflow] === false) workflows[workflow] = true;
  }
  const carried = () => carriedPacks({ packs, workflows }, packsNamed(aliases, packs));
  const carries = () => carriedPacks({ packs: [...packs, ...wanted], workflows }, []);
  const switchedOff = carries().flatMap((item) => (off.includes(item.pack) && switchOf(item.pack)?.workflow ? [{ ...item, workflow: switchOf(item.pack)!.workflow! }] : []));
  for (const item of switchedOff) workflows[item.workflow] = false;
  packs.push(...wanted.filter((name) => !carries().some((item) => item.pack === name)));
  for (const unmet of unmetNeeds(packs, workflows, catalog)) {
    terminal.print(`  ${title(unmet.pack, catalog.packs)} needs ${unmet.needs.map((name) => title(name, catalog.packs)).join(", ")}, so ${unmet.needs.length === 1 ? "it is" : "they are"} on too.`);
    for (const name of unmet.needs) {
      const turnedOff = switchedOff.find((item) => item.pack === name);
      if (turnedOff) workflows[turnedOff.workflow] = true;
      else if (!packs.includes(name)) packs.push(name);
    }
  }
  for (const item of carried()) terminal.print(`  ${title(item.pack, catalog.packs)} comes with ${title(item.by, catalog.packs)}, so it stays on while ${title(item.by, catalog.packs)} is on.`);
  for (const item of switchedOff.filter((entry) => workflows[entry.workflow] === false)) terminal.print(`  ${title(item.pack, catalog.packs)} comes with ${title(item.by, catalog.packs)}, so Hedge turns its ${item.workflow} workflow off.`);
  return { packs, workflows: keptWorkflows(current.workflows, workflows, catalog.packs.map((pack) => pack.manifest)) };
}

async function askPlan(context: QuestionContext): Promise<StepOutcome> {
  const { terminal, flags, draft } = context;
  const show = (plan: AiPlan) => terminal.print(`  ✓ ${planLabels[plan]}`);
  if (flags.plan) return context.answer({ plan: flags.plan }).then(() => show(flags.plan!));
  if (flags.nonInteractive) return show(draft.plan ?? context.defaultPlan);
  terminal.print("? Which AI plans do you pay for?");
  terminal.print("  You get only the sign-ins and model defaults that match.");
  const order: AiPlan[] = ["both", "claude", "codex"];
  const fallback = order.indexOf(draft.plan ?? context.defaultPlan);
  const index = await chooseFrom(terminal, order.map((plan) => planLabels[plan]), fallback, planLabels[order[fallback]!]);
  await context.answer({ plan: order[index] });
  show(order[index]!);
}

const skipped = (setting: PackSetting, raw: string) => skippable(setting) && raw.trim() === "";

export const skippable = (setting: Pick<PackSetting, "optional" | "ask">) => setting.optional === true && setting.ask === "setup";

async function askSetting(context: QuestionContext, setting: PackSetting): Promise<StepOutcome> {
  const { terminal, flags, draft } = context;
  const save = async (value: SettingValue, inferred = false) => {
    const answer = answered(draft, { [setting.key]: value });
    await context.answer(inferred ? { ...answer, inferred: [...(answer.inferred ?? []), setting.key] } : answer);
    terminal.print(`  ✓ ${acknowledged(setting, value)}`);
  };
  const given = flags.set[setting.key];
  if (given !== undefined && skipped(setting, given)) return terminal.print(`  ✓ Skipped. Set it later with hedge set ${setting.key}=<value>.`);
  if (given !== undefined) return save(parseSettingValue(setting, given));
  const derived = draft.settings?.[setting.key] === undefined ? (withLoopEntries(draft.settings ?? {}, [setting.key])[setting.key] as SettingValue | undefined) : undefined;
  if (derived !== undefined) return terminal.print(`  ✓ ${acknowledged(setting, derived)}`);
  const saved = draft.settings?.[setting.key];
  const zoned = timeZoneDefault(setting, context.timeZone);
  if (flags.nonInteractive) {
    if (saved === undefined && zoned !== undefined && !context.draftMayBeBehind) return save(zoned, true);
    const fallback = saved ?? setting.default;
    if (fallback !== undefined) return terminal.print(`  ✓ ${acknowledged(setting, fallback)}`);
    if (setting.optional && !(flags.chat && skippable(setting))) return terminal.print(`  ✓ Skipped. Set it later with hedge set ${setting.key}=<value>.`);
    return "unanswered";
  }
  const fallback = saved ?? zoned ?? setting.default;
  terminal.print(`? ${setting.question}`);
  if (setting.type === "choice" && setting.choices?.length) {
    const preferred = setting.choices.findIndex((choice) => choice.value === fallback);
    const skip = setting.optional && preferred < 0;
    const index = await chooseFrom(terminal, setting.choices.map((choice) => choice.label), preferred, preferred >= 0 ? setting.choices[preferred]!.label : undefined, skip);
    if (index < 0) return terminal.print(`  ✓ Skipped. Set it later with hedge set ${setting.key}=<value>.`);
    return save(setting.choices[index]!.value);
  }
  const hint = fallback !== undefined ? `Press ↵ for ${settingText(fallback)}, or type a value: ` : setting.optional ? `Press ↵ to skip, or type a value: ` : "Type a value: ";
  const value = await askUntil(terminal, hint, (text) => {
    if (text === "") return fallback ?? (setting.optional ? null : undefined);
    try {
      return parseSettingValue(setting, text);
    } catch (error) {
      terminal.print(`  ${(error as Error).message}.`);
      return undefined;
    }
  });
  if (value === null) return terminal.print(`  ✓ Skipped. Set it later with hedge set ${setting.key}=<value>.`);
  return save(value);
}

export async function chooseFrom(terminal: Terminal, lines: string[], fallback: number, fallbackLabel?: string, skip = false) {
  lines.forEach((line, index) => terminal.print(`  ${index + 1}) ${line}${index === fallback ? " (default)" : ""}`));
  const prompt = fallbackLabel ? `Press ↵ for ${fallbackLabel}, or type a number: ` : skip ? "Press ↵ to skip, or type a number: " : "Type a number: ";
  return askUntil(terminal, prompt, (text) => {
    if (text === "") return fallbackLabel ? fallback : skip ? -1 : undefined;
    const number = Number(text);
    return Number.isInteger(number) && number >= 1 && number <= lines.length ? number - 1 : undefined;
  });
}

export async function yesNo(terminal: Terminal, question: string, fallback: boolean) {
  return askUntil(terminal, `${question} ${fallback ? "(Y/n)" : "(y/N)"} `, (text) => {
    const answer = text.toLowerCase();
    return answer === "" ? fallback : ["y", "yes"].includes(answer) ? true : ["n", "no"].includes(answer) ? false : undefined;
  });
}

async function askUntil<T>(terminal: Terminal, prompt: string, read: (text: string) => T | undefined): Promise<T> {
  for (;;) {
    const value = read(await terminal.ask(prompt));
    if (value !== undefined) return value;
  }
}

function acknowledged(setting: PackSetting, value: SettingValue) {
  return skippable(setting) && !setting.choices?.length ? `Saved ${setting.key}` : label(setting, value);
}

function label(setting: PackSetting, value: SettingValue) {
  const choice = setting.choices?.find((item) => item.value === value);
  return choice ? choice.label : settingText(value);
}

export function packList(names: string[], catalog: Catalog) {
  const known = new Set(catalog.packs.map((pack) => pack.manifest.name));
  return names.length ? names.map((name) => (known.has(name) ? title(name, catalog.packs) : name)).join(", ") : "Base only";
}

export function packTitle(manifest: Pick<PackManifest, "name" | "title">) {
  return manifest.title ?? manifest.name.charAt(0).toUpperCase() + manifest.name.slice(1);
}

export function title(name: string, packs: Array<Pick<LoadedPack, "manifest">>) {
  return packTitle(packs.find((pack) => pack.manifest.name === name)?.manifest ?? { name });
}

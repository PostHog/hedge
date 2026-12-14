import { pendingUpgrade, type Upgrade } from "../catalog.ts";
import type { PackJob, PackManifest } from "../pack/types.ts";
import { saveAnswers } from "../profile/profile.ts";
import { FlagError } from "../setup/flags.ts";
import { memoryDestination, namedMemory } from "../setup/profile.ts";
import { catalogAliases, title, yesNo } from "../setup/questions.ts";
import { manifests, type ChangeContext } from "./change.ts";
import { packsCommand } from "./packs.ts";

const usage = "hedge packs --upgrade [accept [--memory yes|no] | decline]";
const upToDate = "Your packs follow the pack catalog. There is no upgrade to answer.";

export async function upgradeCommand(args: string[], context: ChangeContext): Promise<number> {
  const answer = parseAnswer(args);
  const aliases = catalogAliases(context);
  const upgrade = pendingUpgrade(context.profile, (name) => aliases.get(name)?.pack ?? name);
  if (!upgrade) return context.print(upToDate), 0;
  if (answer.kind === "decline") return decline(context, upgrade);
  if (answer.kind === "accept") {
    if (upgrade.memory && answer.memory === undefined) throw new FlagError(`Memory is part of this upgrade, so add --memory yes or --memory no. Usage: ${usage}`);
    return accept(context, upgrade, upgrade.adds, upgrade.memory && Boolean(answer.memory));
  }
  for (const line of await preview(context, upgrade)) context.print(line);
  if (!context.terminal) return printAnswers(context, upgrade), 0;
  const adds = upgrade.adds.length && (await yesNo(context.terminal, `Turn on ${spokenList(titles(upgrade.adds, context))}?`, false)) ? upgrade.adds : [];
  const memory = upgrade.memory && (await yesNo(context.terminal, "Turn on Memory?", false));
  return accept(context, upgrade, adds, memory);
}

type Answer = { kind: "show" } | { kind: "decline" } | { kind: "accept"; memory?: boolean };

function parseAnswer(args: string[]): Answer {
  if (!args.length) return { kind: "show" };
  if (args.length === 1 && args[0] === "decline") return { kind: "decline" };
  if (args[0] === "accept" && args.length === 1) return { kind: "accept" };
  if (args[0] === "accept" && args.length === 3 && args[1] === "--memory" && (args[2] === "yes" || args[2] === "no")) return { kind: "accept", memory: args[2] === "yes" };
  throw new FlagError(`usage: ${usage}`);
}

async function accept(context: ChangeContext, upgrade: Upgrade, adds: string[], memory: boolean) {
  const parts = [...adds, ...(memory ? ["memory"] : [])];
  if (!parts.length) return decline(context, upgrade);
  const off = Object.keys(keptOff(context, parts)).map((id) => `${id}=off`);
  const workflows = off.length ? ["--workflows", off.join(",")] : [];
  return packsCommand([...parts.flatMap((part) => ["--add", part]), ...workflows], context, { catalog: upgrade.revision });
}

function keptOff(context: ChangeContext, parts: string[]) {
  const workflows = parts.flatMap((part) => manifests(context).find((manifest) => manifest.name === part)?.workflows ?? []);
  return Object.fromEntries(workflows.filter((workflow) => !workflow.default && context.profile.workflows[workflow.id] === true).map((workflow) => [workflow.id, false]));
}

async function decline(context: ChangeContext, upgrade: Upgrade) {
  await saveAnswers(context.profileDir, { catalog: upgrade.revision }, { push: true, decidedOn: { profile: context.profile, keys: ["packs", "workflows"] } });
  context.print("✓ Kept your packs as they are. Hedge asks again only when the pack catalog changes.");
  return 0;
}

async function preview(context: ChangeContext, upgrade: Upgrade) {
  const lines = ["A pack upgrade waits for your answer."];
  if (upgrade.adds.length) lines.push(`Accepting turns on ${spokenList(titles(upgrade.adds, context))}.`);
  const timers = upgrade.adds.flatMap((part) => timersOf(manifests(context).find((manifest) => manifest.name === part)));
  if (timers.length) lines.push(`Timers that come with them: ${spokenList(timers.map((timer) => `${timer.id} every ${timer.every}`))}.`);
  if (upgrade.memory) lines.push(await memoryLine(context));
  lines.push("Nothing turns off, and no scheduled agent run turns on. Declining keeps every pack as it is, Security included.");
  return lines;
}

async function memoryLine(context: ChangeContext) {
  const memory = manifests(context).find((manifest) => manifest.name === "memory");
  const chosen = await chosenMemorySettings(context);
  const plan = chosen && context.preview({ packs: [...context.profile.packs, "memory"], workflows: { ...context.profile.workflows, ...keptOff(context, ["memory"]) }, settings: { ...context.profile.settings, ...chosen } });
  const jobs = plan ? plan.jobs.filter((job) => job.pack === "memory") : (memory?.jobs ?? []).filter((job) => workflowOn(memory, job.workflow));
  const timers = timersFrom(jobs);
  if (!timers.length) return "Memory is a separate answer. Your profile keeps its syncs off, so it adds no timer on this machine.";
  const intervals = [...new Set(timers.map((timer) => timer.every))];
  const repos = plan ? [...new Set(jobs.flatMap((job) => repoKeys(memory, job.workflow)).map((key) => plan.settings[key]).filter((repo): repo is string => typeof repo === "string" && repo !== ""))] : [];
  const where = repos.length ? spokenList(repos) : "your hedge-memory repo when you have one, else your profile repo when it is private, or else a new private repo";
  const [noun, run, sync] = timers.length === 1 ? ["timer", "runs", "syncs"] : ["timers", "run", "sync"];
  return `Memory is a separate answer. Its ${noun} ${spokenList(timers.map((timer) => timer.id))} ${run} every ${spokenList(intervals)} on this machine and ${sync} ${where}.`;
}

async function chosenMemorySettings(context: ChangeContext) {
  if (namedMemory(context.profile.settings).named !== undefined) return {};
  return await memoryDestination(context.machine, context.profileDir, context.profile.settings).then(
    (destination) => destination.settings,
    () => undefined,
  );
}

function repoKeys(manifest: PackManifest | undefined, workflow: string | undefined) {
  const keys = (manifest?.workflows ?? []).find((item) => item.id === workflow)?.settings ?? [];
  return (manifest?.settings ?? []).filter((setting) => keys.includes(setting.key) && setting.fromContext?.value === "{repo}").map((setting) => setting.key);
}

function printAnswers(context: ChangeContext, upgrade: Upgrade) {
  context.print("Answer with one of:");
  for (const memory of upgrade.memory ? [" --memory yes", " --memory no"] : [""]) context.print(`  hedge packs --upgrade accept${memory}`);
  context.print("  hedge packs --upgrade decline");
}

const spokenEvery: Record<string, string> = { "5m": "5 minutes", "15m": "15 minutes", "1h": "hour", "1d": "day", "1w": "week" };

function timersOf(manifest: PackManifest | undefined) {
  return timersFrom((manifest?.jobs ?? []).filter((job) => workflowOn(manifest, job.workflow)));
}

function workflowOn(manifest: PackManifest | undefined, workflow: string | undefined) {
  return !workflow || (manifest?.workflows ?? []).find((item) => item.id === workflow)?.default !== false;
}

function timersFrom(jobs: PackJob[]) {
  return jobs.flatMap((job) => (job.runner !== "t3" && job.schedule.every !== "always" ? [{ id: job.id, every: spokenEvery[job.schedule.every] ?? job.schedule.every }] : []));
}

const titles = (parts: string[], context: ChangeContext) => parts.map((part) => title(part, context.packs));

function spokenList(items: string[]) {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

import { pendingUpgrade, type Upgrade } from "../catalog.ts";
import type { PackManifest } from "../pack/types.ts";
import { saveAnswers } from "../profile/profile.ts";
import { contextRepoSetting } from "../reconciler/resolve.ts";
import { FlagError } from "../setup/flags.ts";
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
  for (const line of preview(context, upgrade)) context.print(line);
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
  const keptOff = parts.flatMap((part) => (manifests(context).find((manifest) => manifest.name === part)?.workflows ?? []).filter((workflow) => !workflow.default && context.profile.workflows[workflow.id] === true).map((workflow) => `${workflow.id}=off`));
  const workflows = keptOff.length ? ["--workflows", keptOff.join(",")] : [];
  return packsCommand([...parts.flatMap((part) => ["--add", part]), ...workflows], context, { catalog: upgrade.revision });
}

async function decline(context: ChangeContext, upgrade: Upgrade) {
  await saveAnswers(context.profileDir, { catalog: upgrade.revision }, { push: true, decidedOn: { profile: context.profile, keys: ["packs", "workflows"] } });
  context.print("✓ Kept your packs as they are. Hedge asks again only when the pack catalog changes.");
  return 0;
}

function preview(context: ChangeContext, upgrade: Upgrade) {
  const lines = ["A pack upgrade waits for your answer."];
  if (upgrade.adds.length) lines.push(`Accepting turns on ${spokenList(titles(upgrade.adds, context))}.`);
  const timers = upgrade.adds.flatMap((part) => timersOf(manifests(context).find((manifest) => manifest.name === part)));
  if (timers.length) lines.push(`Timers that come with them: ${spokenList(timers.map((timer) => `${timer.id} every ${timer.every}`))}.`);
  if (upgrade.memory) lines.push(memoryLine(context));
  lines.push("Nothing turns off, and no scheduled agent run turns on. Declining keeps every pack as it is, Security included.");
  return lines;
}

function memoryLine(context: ChangeContext) {
  const memory = manifests(context).find((manifest) => manifest.name === "memory");
  const timers = timersOf(memory);
  const intervals = [...new Set(timers.map((timer) => timer.every))];
  const settings = context.profile.settings;
  const repoSettings = (memory?.settings ?? []).filter((setting) => setting.fromContext?.value === "{repo}");
  const repos = [...new Set(repoSettings.map((setting) => settings[setting.key] ?? settings[contextRepoSetting]).filter((repo): repo is string => typeof repo === "string" && repo !== ""))];
  const where = repos.length ? spokenList(repos) : "your profile repo when it is private, or else a new private repo";
  return `Memory is a separate answer. Its timers ${spokenList(timers.map((timer) => timer.id))} run every ${spokenList(intervals)} on this machine and sync ${where}.`;
}

function printAnswers(context: ChangeContext, upgrade: Upgrade) {
  context.print("Answer with one of:");
  for (const memory of upgrade.memory ? [" --memory yes", " --memory no"] : [""]) context.print(`  hedge packs --upgrade accept${memory}`);
  context.print("  hedge packs --upgrade decline");
}

const spokenEvery: Record<string, string> = { "5m": "5 minutes", "15m": "15 minutes", "1h": "hour", "1d": "day", "1w": "week" };

function timersOf(manifest: PackManifest | undefined) {
  if (!manifest) return [];
  const on = (workflow: string | undefined) => !workflow || (manifest.workflows ?? []).find((item) => item.id === workflow)?.default !== false;
  return (manifest.jobs ?? []).flatMap((job) => (job.runner !== "t3" && job.schedule.every !== "always" && on(job.workflow) ? [{ id: job.id, every: spokenEvery[job.schedule.every] ?? job.schedule.every }] : []));
}

const titles = (parts: string[], context: ChangeContext) => parts.map((part) => title(part, context.packs));

function spokenList(items: string[]) {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

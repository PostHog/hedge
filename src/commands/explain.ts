import { packAliases } from "../pack/aliases.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { LoadedPack } from "../pack/types.ts";
import { FlagError } from "../setup/flags.ts";
import { explainerCard } from "../explain/card.ts";
import type { Explainer } from "../explain/explainer.ts";
import { hubExplainer } from "../explain/hub.ts";
import { packExplainer } from "../explain/pack.ts";
import { packsExplainer, profileExplainer } from "../explain/packs.ts";
import { explainerText } from "../explain/text.ts";
import { explainTopics } from "../explain/topics.ts";

const usage = "hedge explain packs [<pack>...] | profile [--profile <owner/repo>] | pack <pack> | hub, each with [--card]";

export type ExplainOptions = { engineRoot: string; color: boolean; print: (text: string) => void; fail: (text: string) => void };

type ExplainFlags = { topic: string; names: string[]; profile?: string; card: boolean };

function profileRepo(value: string | undefined) {
  if (!value || !/^[\w.-]+\/[\w.-]+$/.test(value) || /\/\.{1,2}$/.test(value)) throw new FlagError(`--profile <owner/repo> names your profile repo. usage: ${usage}`);
  return value;
}

function parseFlags(args: string[]) {
  const [topic, ...rest] = args;
  if (!topic || !explainTopics.includes(topic)) throw new FlagError(`usage: ${usage}`);
  const flags: ExplainFlags = { topic, names: [], card: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--profile" && topic === "profile") flags.profile = profileRepo(rest[++index]);
    else if (arg === "--card") flags.card = true;
    else if (arg.startsWith("-") || topic === "profile" || topic === "hub") throw new FlagError(`unknown option ${arg}. usage: ${usage}`);
    else flags.names.push(arg);
  }
  if (topic === "pack" && flags.names.length !== 1) throw new FlagError(`name one pack. usage: ${usage}`);
  return flags;
}

function picked(packs: LoadedPack[], names: string[]) {
  const choosable = packs.filter((pack) => pack.manifest.name !== "base");
  const found = names.map((name) => choosable.find((pack) => pack.manifest.name === name) ?? name);
  const unknown = found.filter((pick) => typeof pick === "string");
  if (unknown.length) throw new FlagError(`no pack named ${unknown.join(", ")}. Packs: ${choosable.map((pack) => pack.manifest.name).join(", ")}`);
  return [...new Set(found.filter((pick) => typeof pick !== "string"))];
}

async function explainer({ topic, names, profile }: ExplainFlags, engineRoot: string): Promise<Explainer> {
  if (topic === "profile") return profileExplainer(profile);
  if (topic === "hub") return hubExplainer();
  const packs = await loadPacks(engineRoot);
  if (topic === "pack") return packExplainer(picked(packs, names)[0]!);
  const aliases = packAliases(packs.map((pack) => pack.manifest));
  return packsExplainer(picked(packs, names.filter((name) => name !== "base" && !aliases.has(name))).map((pack) => pack.manifest));
}

export async function explainCommand(args: string[], options: ExplainOptions): Promise<number> {
  try {
    const flags = parseFlags(args);
    const shown = await explainer(flags, options.engineRoot);
    options.print(flags.card ? explainerCard(shown, options.engineRoot) : explainerText(shown, options.color));
    return 0;
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    options.fail(`hedge explain: ${error.message}`);
    return 2;
  }
}

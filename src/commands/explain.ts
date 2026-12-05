import { packAliases } from "../pack/aliases.ts";
import { loadPacks } from "../pack/manifest.ts";
import { FlagError } from "../setup/flags.ts";
import { explainerCard } from "../explain/card.ts";
import { hubExplainer } from "../explain/hub.ts";
import { packsExplainer } from "../explain/packs.ts";
import { explainerText } from "../explain/text.ts";

const usage = "hedge explain packs [<pack>...] --profile <owner/repo> [--card], or hedge explain hub [--card]";

export type ExplainOptions = { engineRoot: string; color: boolean; print: (text: string) => void };

type ExplainFlags = { packs: string[]; profile?: string; card: boolean };

function profileRepo(value: string | undefined) {
  if (!value || !/^[\w.-]+\/[\w.-]+$/.test(value) || /\/\.{1,2}$/.test(value)) throw new FlagError(`--profile <owner/repo> names your profile repo. usage: ${usage}`);
  return value;
}

function parseFlags(rest: string[]) {
  const flags: ExplainFlags = { packs: [], card: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--profile") flags.profile = profileRepo(rest[++index]);
    else if (arg === "--card") flags.card = true;
    else if (arg.startsWith("-")) throw new FlagError(`unknown option ${arg}. usage: ${usage}`);
    else flags.packs.push(arg);
  }
  if (!flags.profile) throw new FlagError(`--profile <owner/repo> names your profile repo. usage: ${usage}`);
  return { ...flags, profile: flags.profile };
}

function hubFlags(rest: string[]) {
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--card")) throw new FlagError(`unknown option ${rest.find((arg) => arg !== "--card") ?? rest.join(" ")}. usage: ${usage}`);
  return { card: rest.length === 1 };
}

export async function explainCommand(args: string[], options: ExplainOptions): Promise<number> {
  try {
    const [topic, ...rest] = args;
    if (topic === "hub") {
      const { card } = hubFlags(rest);
      options.print(card ? explainerCard(hubExplainer(), options.engineRoot) : explainerText(hubExplainer(), options.color));
      return 0;
    }
    if (topic !== "packs") throw new FlagError(`usage: ${usage}`);
    const { packs, profile, card } = parseFlags(rest);
    const manifests = (await loadPacks(options.engineRoot)).map((pack) => pack.manifest);
    const aliases = packAliases(manifests);
    const names = [...new Set(packs)].filter((name) => name !== "base" && !aliases.has(name));
    const picked = names.map((name) => manifests.find((manifest) => manifest.name === name) ?? name);
    const unknown = picked.filter((pick) => typeof pick === "string");
    if (unknown.length) throw new FlagError(`no pack named ${unknown.join(", ")}. Packs: ${manifests.map((manifest) => manifest.name).filter((name) => name !== "base").join(", ")}`);
    const explainer = packsExplainer(picked.filter((pick) => typeof pick !== "string"), profile);
    options.print(card ? explainerCard(explainer, options.engineRoot) : explainerText(explainer, options.color));
    return 0;
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    options.print(`hedge explain: ${error.message}`);
    return 2;
  }
}

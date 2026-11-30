import { loadPacks } from "../pack/manifest.ts";
import { explainerCard } from "../explain/card.ts";
import { packsExplainer } from "../explain/packs.ts";
import { explainerText } from "../explain/text.ts";

export const explainUsage = "hedge explain packs <pack>... --profile <owner/repo> [--card]";

export type ExplainOptions = { engineRoot: string; color: boolean; print: (text: string) => void };

class ExplainError extends Error {}

function parse(args: string[]) {
  const [topic, ...rest] = args;
  if (topic !== "packs") throw new ExplainError(`usage: ${explainUsage}`);
  const at = rest.indexOf("--profile");
  const profile = at === -1 ? undefined : rest[at + 1];
  if (!profile || !/^[\w.-]+\/[\w.-]+$/.test(profile)) throw new ExplainError(`--profile <owner/repo> names your profile repo. usage: ${explainUsage}`);
  const card = rest.includes("--card");
  const packs = rest.filter((arg, index) => index !== at && index !== at + 1 && arg !== "--card");
  const flag = packs.find((arg) => arg.startsWith("-"));
  if (flag) throw new ExplainError(`unknown flag ${flag}. usage: ${explainUsage}`);
  if (!packs.length) throw new ExplainError(`name at least one pack. usage: ${explainUsage}`);
  return { packs, profile, card };
}

export async function explainCommand(args: string[], options: ExplainOptions): Promise<number> {
  try {
    const { packs, profile, card } = parse(args);
    const manifests = (await loadPacks(options.engineRoot)).map((pack) => pack.manifest);
    const unknown = packs.filter((name) => !manifests.some((manifest) => manifest.name === name));
    if (unknown.length) throw new ExplainError(`no pack named ${unknown.join(", ")}. Packs: ${manifests.map((manifest) => manifest.name).join(", ")}`);
    const explainer = packsExplainer(packs.map((name) => manifests.find((manifest) => manifest.name === name)!), profile);
    options.print(card ? explainerCard(explainer, options.engineRoot) : explainerText(explainer, options.color));
    return 0;
  } catch (error) {
    if (!(error instanceof ExplainError)) throw error;
    options.print(`hedge explain: ${error.message}`);
    return 2;
  }
}

import { commandsIn, type Command } from "../../base/lib/shell-words.ts";

export const levelChainReason = (person: string) => "Hedge blocked this command: it runs `hedge proof level set` and `hedge proof review` or `review-start` in one call. "
  + "When `level set` refuses, the review still runs and pins the level the PR had before, and no later `level set` changes a pinned level. "
  + `Run \`hedge proof level set\` in a call of its own, check that it exits 0, then start the review in a call of its own. If you are not sure, stop and ask ${person}.`;

const proofCommand = /(?:^|\/)proof(?:\.[cm]?[jt]s)?$/;
const builtAtRunTime = /[$`*?[{~]/;

function proofWords({ name, args }: Command): string[] | undefined {
  const words = [name, ...args];
  const at = words.findIndex((word) => proofCommand.test(word));
  return at < 0 ? undefined : words.slice(at + 1);
}

const fits = (word: string | undefined, step: RegExp) => word !== undefined && (step.test(word) || builtAtRunTime.test(word));
function operands(words: string[]): string[] {
  const found: string[] = [];
  for (let at = 0; at < words.length; at++) {
    if (words[at]!.startsWith("-")) at++;
    else found.push(words[at]!);
  }
  return found;
}
const setsLevel = (words: string[]) => (words[0] === "level" && fits(operands(words.slice(1))[0], /^set$/)) || (fits(words[0], /^level$/) && words[0] !== "level");
const startsReview = (words: string[]) => fits(words[0], /^review(?:-start)?$/);

export function levelChainRisk(command: string, person: string): string | undefined {
  const steps = commandsIn(command).flatMap((found) => { const words = proofWords(found); return words ? [words] : []; });
  const chained = steps.some((setter, at) => setsLevel(setter) && steps.some((review, index) => index !== at && startsReview(review)));
  return chained ? levelChainReason(person) : undefined;
}

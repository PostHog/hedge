import { basename } from "node:path";
import { commandsIn, type Command } from "./shell-words.ts";

export const aloneReason = "Hedge blocked this command: `hedge pr merge` runs only alone and spelled out, as `hedge pr merge <owner/repo#number> --head <full head sha>`, with no wrapper, variable, quote, redirect, pipe, shell or other command around it, and nothing after it.";
const canonicalMerge = /^hedge pr merge [\w./-]+#\d+ --head [0-9a-f]{40}$/;
const engineName = (word: string) => ["hedge", "fleet"].includes(basename(word));
const spelled = [engineName, (word: string) => word === "pr", (word: string) => word === "merge"];
const fits = (word: string | undefined, index: number) => word === undefined ? 0 : spelled[index]!(word) ? 2 : /[$`]/.test(word) ? 1 : 0;
const runsEngineMerge = ({ name, args }: Command) => [name, ...args].some((_, start, words) => {
  const marks = [0, 1, 2].map((index) => fits(words[start + index], index));
  return marks.every((mark) => mark > 0) && marks.includes(2);
});
export const splitString = /(?:^|[\s;&|(/])env\b[^\n;&|]*\s(?:-[a-zA-Z]*S|--split-string)/;
const namesEngineMerge = /\b(?:hedge|fleet)\b[\s\S]*\bpr\s+merge\b/;

export function aloneRisk(command: string): string | undefined {
  if (splitString.test(command) && namesEngineMerge.test(command)) return aloneReason;
  let commands: Command[];
  try { commands = commandsIn(command); }
  catch { return namesEngineMerge.test(command) ? aloneReason : undefined; }
  return commands.some(runsEngineMerge) && !canonicalMerge.test(command.trim()) ? aloneReason : undefined;
}

import { basename } from "node:path";
import { commandsIn, type Command } from "./shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger and this machine's saved reads of it, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const isLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some((word) => basename(word) === "decisions.jsonl" || word.split("/").includes("mode-ledger"));
const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const writesLedger = ({ name, args, writes, chdir }: Command) => writes.some(isLedger) || (!readers.has(basename(name)) && [...args, chdir ?? ""].some(isLedger));
const launchers = new Set(["hedge", "fleet"]);
const hedgeEntries = new Set(["hedge", "fleet", "cli.ts"]);
const wordsOf = ({ name, args }: Command) => [name, ...args].flatMap((text) => text.split(/[\s;&|<>'"`()=]+/)).filter(Boolean);
const appendsRaw = (command: Command) => wordsOf(command).some((word, index, words) =>
  (basename(word) === "decision.ts" && words[index + 1] === "append")
  || (hedgeEntries.has(basename(word)) && words[index + 1] === "decision" && words[index + 2] === "append"));
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || appendsRaw(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

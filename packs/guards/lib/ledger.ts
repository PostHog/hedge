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
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

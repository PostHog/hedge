import { basename } from "node:path";
import { commandsIn, type Command } from "./shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const fileTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const isLedger = (path: string) => basename(path) === "decisions.jsonl";
const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);

const writesLedger = ({ name, args, writes }: Command) => writes.some(isLedger) || (!readers.has(basename(name)) && args.some(isLedger));
const changesGuard = ({ name, args }: Command) => basename(name) === "hedge" && args.some(setsGuard);

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

export function ledgerToolRisk(tool: string, input: Record<string, unknown>, person: string): string | undefined {
  const path = input.file_path ?? input.notebook_path;
  if (fileTools.has(tool) && typeof path === "string" && isLedger(path)) return ledgerReason(person);
  const patch = input.input ?? input.patch;
  return tool === "apply_patch" && typeof patch === "string" && /^\*\*\* (?:Add|Update|Delete) File: .*decisions\.jsonl\s*$/m.test(patch) ? ledgerReason(person) : undefined;
}

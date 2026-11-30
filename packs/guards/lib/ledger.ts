import { basename, normalize } from "node:path";
import { commandsIn, type Command } from "./shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const isLedger = (path: string) => /^(?:\.\.\/)*decisions\.jsonl$|(?:^|\/)\.?(?:hedge|fleet)\/decisions\.jsonl$/.test(normalize(path));
const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const copiers = new Set(["cp", "mv", "install", "rsync", "scp"]);
const copiesInto = ({ name, args }: Command) => copiers.has(basename(name)) && args.some((arg) => basename(arg) === "decisions.jsonl") && args.some((arg) => /(?:^|\/)\.?(?:hedge|fleet)\/?$/.test(normalize(arg)));
const writesLedger = (command: Command) => command.writes.some(isLedger) || (!readers.has(basename(command.name)) && command.args.some(isLedger)) || copiesInto(command);
const launchers = new Set(["hedge", "fleet"]);
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

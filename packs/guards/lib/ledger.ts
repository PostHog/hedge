import { basename } from "node:path";
import { writesLedger } from "../../base/lib/ledger-guard.ts";
import { commandsIn, type Command } from "../../base/lib/shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger, the approvals ledger, and this machine's saved reads of them, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const launchers = new Set(["hedge", "fleet"]);
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

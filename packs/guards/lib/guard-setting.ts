import { basename } from "node:path";
import { commandsIn, type Command } from "../../base/lib/shell-words.ts";

export const guardSettingReason = (person: string) => `Hedge blocked this command: only ${person} changes a guards. setting. Stop and ask ${person}.`;

const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const launchers = new Set(["hedge", "fleet"]);
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function guardSettingRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some(changesGuard) ? guardSettingReason(person) : undefined;
}

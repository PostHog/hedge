import { basename } from "node:path";
import { commandsIn, type Command } from "./shell-words.ts";

export const guardSettingReason = (person: string) => `Hedge blocked this command: only ${person} changes a guards. setting. Stop and ask ${person}.`;

const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const launchers = new Set(["hedge", "fleet"]);
export function changesGuard({ name, args }: Command, key?: string) {
  const tool = basename(name);
  // The CLI resolves the profile. Running the writer directly trusts caller-supplied settings.
  if (tool === "settings-snapshot.ts" || (tool === "bun" && args.some(arg => basename(arg) === "settings-snapshot.ts"))) return true;
  return launchers.has(tool) && args.some((arg, index) =>
    (key ? arg.startsWith(key + "=") : setsGuard(arg)) && (args[0] === "set" || args[index - 1] === "--set"));
}

export function guardSettingRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some(call => changesGuard(call)) ? guardSettingReason(person) : undefined;
}

import { basename } from "node:path";
import { commandsIn, shellInput, type Command } from "./shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger and this machine's saved reads of it, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const isLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some((word) => basename(word) === "decisions.jsonl" || basename(word) === "decisions.lock" || word.split("/").includes("mode-ledger"));
const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const writesLedger = ({ name, args, writes, chdir }: Command) => writes.some(isLedger) || (!readers.has(basename(name)) && [...args, chdir ?? ""].some(isLedger));
const launchers = new Set(["hedge", "fleet"]);
const sshValueOptions = new Set("BbcDEeFIiJLlmOoPpQRSWw");
type Words = { args: string[]; loose: (index: number) => boolean };

function sshRemote(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return args.slice(index + 2).join(" ");
    if (!/^-./.test(arg)) return args.slice(index + 1).join(" ");
    const valueAt = [...arg.slice(1)].findIndex((letter) => sshValueOptions.has(letter));
    if (valueAt >= 0 && valueAt === arg.length - 2) index++;
  }
  return undefined;
}

function hedgeWords(command: Command): { cli?: Words; decision?: Words } {
  const loose = (offset: number) => (index: number) => command.argExpands[offset + index] === true || (command.argSubstitutions[offset + index]?.length ?? 0) > 0;
  const from = (offset: number) => ({ args: command.args.slice(offset), loose: loose(offset) });
  if (launchers.has(command.name)) return { cli: from(0) };
  const input = shellInput(command);
  if (input && "script" in input && launchers.has(basename(input.script))) return { cli: from(input.index + 1) };
  if (command.name !== "bun" && command.name !== "node") return {};
  const script = command.args.findIndex((arg, index) => !arg.startsWith("-") && !(arg === "run" && index === 0));
  const name = basename(command.args[script] ?? "");
  return name === "cli.ts" ? { cli: from(script + 1) } : name === "decision.ts" ? { decision: from(script + 1) } : {};
}

const appendsAt = ({ args, loose }: Words, at: number) => args[at] === "append" || (at < args.length && loose(at));

function appendsRaw(command: Command, depth = 0): boolean {
  if (command.name === "ssh") {
    const remote = sshRemote(command.args);
    return remote !== undefined && depth < 4 && commandsIn(remote).some((each) => appendsRaw(each, depth + 1));
  }
  const { cli, decision } = hedgeWords(command);
  if (decision) return appendsAt(decision, 0);
  return cli !== undefined && (cli.args[0] === "decision" || cli.loose(0)) && appendsAt(cli, 1);
}
const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || appendsRaw(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

import { basename } from "node:path";
import { commandsIn, shellInput, type Command } from "./shell-words.ts";

export const ledgerReason = (person: string) => "Hedge blocked this command: only Hedge's own commands write the decision ledger and this machine's saved reads of it, "
  + "such as hedge mode set and hedge decision record, and only the person changes a guards. setting. "
  + `Run the hedge command that records what you need, or stop and ask ${person}.`;

const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const isLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some((word) => basename(word) === "decisions.jsonl" || basename(word) === "decisions.lock" || word.split("/").includes("mode-ledger"));
const setsGuard = (arg: string) => /^guards\.[^=\s]*=/.test(arg);
const launchers = new Set(["hedge", "fleet"]);
const proseOptions = new Map([
  ["record", new Set(["--question", "--answer", "--rejected", "--reason", "--words", "--message", "--condition"])],
  ["reverse", new Set(["--words", "--message"])],
  ["void", new Set(["--reason"])],
]);
const sshValueOptions = new Set("BbcDEeFIiJLlmOoPpQRSWw");
const remoteDepth = 4;
type Words = { args: string[]; loose: (index: number) => boolean };

function sshParts(args: string[]): { local: string[]; remote?: string } {
  let host: number | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { local: args.slice(0, index), remote: args.slice(host === undefined ? index + 2 : index + 1).join(" ") };
    if (/^-./.test(arg)) {
      const valueAt = [...arg.slice(1)].findIndex((letter) => sshValueOptions.has(letter));
      if (valueAt >= 0 && valueAt === arg.length - 2) index++;
    } else if (host === undefined) host = index;
    else return { local: args.slice(0, index).filter((_, at) => at !== host), remote: args.slice(index).join(" ") };
  }
  return { local: args.filter((_, at) => at !== host) };
}

function remoteCommands(command: Command, depth: number): Command[] | undefined {
  const remote = command.name === "ssh" ? sshParts(command.args).remote : undefined;
  if (remote === undefined) return [];
  if (depth >= remoteDepth) return undefined;
  try { return commandsIn(remote); } catch { return undefined; }
}

function hedgeWords(command: Command): { cli?: Words; decision?: Words } {
  const loose = (offset: number) => (index: number) => command.argExpands[offset + index] === true || (command.argSubstitutions[offset + index]?.length ?? 0) > 0;
  const from = (offset: number) => ({ args: command.args.slice(offset), loose: loose(offset) });
  if (launchers.has(command.name)) return { cli: from(0) };
  const input = shellInput(command);
  if (input && "script" in input && (launchers.has(basename(input.script)) || loose(0)(input.index))) return { cli: from(input.index + 1) };
  if (command.name !== "bun" && command.name !== "node") return {};
  const script = command.args.findIndex((arg) => ["cli.ts", "decision.ts"].includes(basename(arg)));
  if (script < 0) return {};
  return basename(command.args[script]) === "cli.ts" ? { cli: from(script + 1) } : { decision: from(script + 1) };
}

function operands(command: Command): string[] {
  const { cli, decision } = hedgeWords(command);
  const verbAt = cli?.args[0] === "decision" ? 1 : decision ? 0 : undefined;
  const words = cli ?? decision;
  if (!words || verbAt === undefined) return command.args;
  const prose = proseOptions.get(words.args[verbAt]);
  if (!prose) return command.args;
  const start = command.args.length - words.args.length + verbAt + 1;
  return command.args.filter((_, index) => index < start || !prose.has(command.args[index - 1]));
}

const appendsAt = ({ args, loose }: Words, at: number) => args[at] === "append" || (at < args.length && loose(at));

function appendsRaw(command: Command, depth = 0): boolean {
  const remote = remoteCommands(command, depth);
  if (remote === undefined) return true;
  if (remote.some((each) => appendsRaw(each, depth + 1))) return true;
  const { cli, decision } = hedgeWords(command);
  if (decision) return appendsAt(decision, 0);
  return cli !== undefined && (cli.args[0] === "decision" || cli.loose(0)) && appendsAt(cli, 1);
}

function writesLedger(command: Command, depth = 0): boolean {
  const { name, args, writes, chdir } = command;
  if (writes.some(isLedger)) return true;
  if (name === "ssh") {
    const remote = remoteCommands(command, depth);
    return remote === undefined ? args.some(isLedger) : sshParts(args).local.some(isLedger) || remote.some((each) => writesLedger(each, depth + 1));
  }
  return !readers.has(basename(name)) && (isLedger(chdir ?? "") || operands(command).some(isLedger));
}

const changesGuard = ({ name, args }: Command) => launchers.has(basename(name)) && args.some((arg, index) => setsGuard(arg) && (args[0] === "set" || args[index - 1] === "--set"));

export function ledgerRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some((each) => writesLedger(each) || appendsRaw(each) || changesGuard(each)) ? ledgerReason(person) : undefined;
}

import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandsIn, shellCommand, shellTools, type Command, type Scope } from "./shell-words.ts";

export type ToolCall = { tool_name: string; tool_input: Record<string, unknown>; cwd?: string };

const stateFolder = ".local/state/hedge";
const ledgerFiles = new Set(["decisions.jsonl", "approved-sources.jsonl", "approved-sources.lock"]);
const modeReadsFolder = "mode-ledger";
const modeReads = `logs/${modeReadsFolder}`;
const statePattern = /(?:^|\/)\.local\/state\/hedge\/(?:decisions\.jsonl|approved-sources\.(?:jsonl|lock)|logs\/mode-ledger(?:\/.*)?)$/;
const readers = new Set(["cat", "head", "tail", "grep", "jq", "wc", "diff", "stat", "ls"]);
const removers = new Set(["rm", "rmdir", "mv", "unlink", "shred"]);
const editPathField: Record<string, string> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
const patchTools = new Set(["apply_patch", "applypatch"]);
const patchStart = "*** Begin Patch";
const patchHeader = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;
const patchMarkers = new Set(["*** Begin Patch", "*** End Patch", "*** End of File"]);
const linkHops = 40;

const machinePerson = "the person who runs this machine";
const ledgerWriters = "only Hedge's own commands write the decision ledger, the approvals ledger, and this machine's saved mode reads";
export const commandReason = `Hedge blocked this command: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const editReason = `Hedge blocked this edit: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const unreadableReason = `Hedge blocked this call: the ledger guard could not read this call, because the hook input is not a tool call it knows. Stop and ask ${machinePerson}.`;
export const unseenPatchReason = `Hedge blocked this patch: the ledger guard cannot see which files it changes. Stop and ask ${machinePerson}.`;
export const uncheckedReason = (error: unknown) => `Hedge blocked this command: the ledger guard could not read it (${error instanceof Error ? error.message : String(error)}). `
  + `Stop and report this to ${machinePerson}.`;

const namesLedger = (word: string) => ledgerFiles.has(basename(word)) || word.split("/").includes(modeReadsFolder);
const mentionsLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some(namesLedger);

function resolvedPath(path: string, hops = 0): string {
  try {
    return realpathSync.native(path);
  } catch {}
  try {
    const target = readlinkSync(path);
    if (hops < linkHops) return resolvedPath(isAbsolute(target) ? target : `${dirname(path)}/${target}`, hops + 1);
  } catch {}
  const parent = dirname(path);
  return parent === path ? path : join(resolvedPath(parent, hops), basename(path));
}

const inside = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest) ? rest : undefined;
};
const isLedgerEntry = (rest: string | undefined) => rest !== undefined && (ledgerFiles.has(rest) || rest === modeReads || rest.startsWith(`${modeReads}/`));

function stateRoots(home: string) {
  const root = join(home, stateFolder);
  return [...new Set([root, resolvedPath(root)])];
}

const formsOf = (path: string) => [...new Set([path, resolve(path), resolvedPath(path)])];

function isLedgerPath(path: string, home: string): boolean {
  return formsOf(path).some((form) => statePattern.test(form) || stateRoots(home).some((root) => isLedgerEntry(inside(root, form))));
}

const ledgerPaths = (home: string) => stateRoots(home).flatMap((root) => [...ledgerFiles, modeReads].map((entry) => join(root, entry)));

function holdsLedger(path: string, home: string): boolean {
  return formsOf(path).some((form) => ledgerPaths(home).some((ledger) => ledger === form || inside(form, ledger) !== undefined));
}

const expanded = (word: string, home: string) => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
const joined = (base: string, path: string) => (isAbsolute(path) ? path : `${base.replace(/\/+$/, "")}/${path}`);
const located = (word: string, base: string, home: string) => joined(base, expanded(word, home));
const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));
const namesTarget = (args: string[]) => args.some((arg) => /^(?:-t|--target-directory)/.test(arg));
const removed = (name: string, args: string[]) => (name === "mv" && !namesTarget(args) ? operands(args).slice(0, -1) : operands(args));
const findActions = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;
const reads = ({ name, args }: Command) => readers.has(basename(name)) || (basename(name) === "find" && !args.some((arg) => findActions.test(arg)));
const changesFolder = new Set(["cd", "pushd", "popd"]);
const stateWord = /(?:^|[\/=])\.local\/state(?:\/+hedge(?:\/|$)|\/*$)/;
const namesStateFolder = (word: string, home: string) => stateWord.test(expanded(word, home));
const stateHolder = /(?:^|[\/=])\.local\/state(?:\/+hedge(?:\/+logs)?)?(?:\/+\.?)?$/;
const insideState = (folder: string, home: string) => formsOf(folder).some((form) => stateWord.test(form) || stateRoots(home).some((root) => form === root || inside(root, form) !== undefined));

function baseOf({ chdir }: Command, cwd: string, home: string) {
  return chdir ? located(chdir, cwd, home) : cwd;
}

export const writesLedger = (command: Command) =>
  [...command.writes, ...command.rawPrefix].some(mentionsLedger) || (!reads(command) && [...command.args, command.chdir ?? ""].some(mentionsLedger));

function writesLedgerAt(command: Command, cwd: string, home: string): boolean {
  const base = baseOf(command, cwd, home);
  const name = basename(command.name);
  if (command.writes.some((target) => isLedgerPath(located(target, cwd, home), home))) return true;
  if (removers.has(name) && removed(name, command.args).some((arg) => holdsLedger(located(arg, base, home), home))) return true;
  if (reads(command) || changesFolder.has(name)) return false;
  return [...command.args, command.chdir ?? ""]
    .flatMap((arg) => [arg, arg.slice(arg.indexOf("=") + 1)])
    .some((arg) => stateHolder.test(arg) || isLedgerPath(located(arg, base, home), home));
}

const entersState = (command: Command, cwd: string, home: string) =>
  [command.chdir ?? "", ...(changesFolder.has(basename(command.name)) ? command.args : [])]
    .filter(Boolean)
    .some((word) => namesStateFolder(word, home) || insideState(located(word, cwd, home), home));
const runsSomething = (command: Command) => command.name !== "" && !reads(command) && !changesFolder.has(basename(command.name));
const within = (scope: Scope, outer: Scope): boolean => scope === outer || (scope.parent !== undefined && within(scope.parent, outer));

const blank = /[\s\u0085]/u;

function trimmed(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end && blank.test(line[start]!)) start++;
  while (end > start && blank.test(line[end - 1]!)) end--;
  return line.slice(start, end);
}

function patchTargets(text: string): string[] | undefined {
  const targets: string[] = [];
  for (const line of text.split("\n")) {
    const words = trimmed(line);
    if (!words.startsWith("***") || patchMarkers.has(words)) continue;
    const target = patchHeader.exec(words)?.[1]?.trim();
    if (target) targets.push(target);
    else if (!line.startsWith(" ")) return undefined;
  }
  return targets.length > 0 ? targets : undefined;
}

function patchRisk(patch: string, base: string, home: string): string | undefined {
  const targets = patchTargets(patch);
  if (!targets) return unseenPatchReason;
  return targets.some((target) => isLedgerPath(joined(base, target), home)) ? editReason : undefined;
}

function shellPatchRisk(command: Command, cwd: string, home: string): string | undefined {
  if (!patchTools.has(basename(command.name))) return undefined;
  const texts = [...command.args, command.stdin?.body ?? ""].filter((text) => text.includes(patchStart));
  if (texts.length === 0) return unseenPatchReason;
  return texts.map((text) => patchRisk(text, baseOf(command, cwd, home), home)).find(Boolean);
}

function shellRisk(program: string, cwd: string, home: string): string | undefined {
  const commands = commandsIn(program);
  if (commands.some((command) => writesLedger(command) || writesLedgerAt(command, cwd, home))) return commandReason;
  const entered = commands.filter((command) => entersState(command, cwd, home)).map(({ scope }) => scope);
  const inState = (command: Command) => insideState(cwd, home) || entered.some((scope) => within(command.scope, scope));
  if (commands.some((command) => runsSomething(command) && inState(command))) return commandReason;
  return commands.map((command) => shellPatchRisk(command, cwd, home)).find(Boolean);
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

export function ledgerCallRisk({ tool_name, tool_input, cwd = "/" }: ToolCall, home: string): string | undefined {
  if (shellTools.has(tool_name)) {
    const program = shellCommand(tool_input);
    if (!program) return unreadableReason;
    try {
      return shellRisk(program, cwd, home);
    } catch (error) {
      return uncheckedReason(error);
    }
  }
  if (patchTools.has(tool_name)) {
    const patch = text(tool_input.command);
    if (!patch) return unreadableReason;
    return patchRisk(patch, cwd, home);
  }
  const field = editPathField[tool_name];
  if (!field) return undefined;
  const path = text(tool_input[field]);
  if (!path) return unreadableReason;
  const full = path.replace(/^~(?=\/|$)/, home);
  return isLedgerPath(isAbsolute(full) ? full : `${cwd.replace(/\/+$/, "")}/${full}`, home) ? editReason : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function readToolCall(input: string): ToolCall | undefined {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.tool_name !== "string") return undefined;
  const toolInput = value.tool_input ?? {};
  if (!isRecord(toolInput)) return undefined;
  return { tool_name: value.tool_name, tool_input: toolInput, ...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}) };
}

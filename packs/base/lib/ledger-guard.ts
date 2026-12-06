import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { commandsIn, shellCommand, shellTools, type Command } from "./shell-words.ts";

export type ToolCall = { tool_name: string; tool_input: Record<string, unknown>; cwd?: string };

const ledgerFiles = new Set(["decisions.jsonl", "approved-sources.jsonl", "approved-sources.lock"]);
const ledgerFolder = "mode-ledger";
const readers = new Set(["cat", "head", "tail", "less", "more", "grep", "rg", "jq", "wc", "diff", "stat", "ls"]);
const fileEditTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const patchTool = "apply_patch";
const pathFields = ["file_path", "path", "notebook_path"];
const patchHeader = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

const ledgerWriters = "only Hedge's own commands write the decision ledger, the approvals ledger, and this machine's saved reads of them, "
  + "such as hedge mode set, hedge decision record, and hedge source approve";
const machinePerson = "the person who runs this machine";

export const commandReason = `Hedge blocked this command: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const editReason = `Hedge blocked this edit: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const unreadableReason = `Hedge blocked this call: the ledger guard could not read this call, because the hook input is not a tool call it knows. Stop and ask ${machinePerson}.`;
export const uncheckedReason = (error: unknown) => `Hedge blocked this command: the ledger guard could not check this command (${error instanceof Error ? error.message : String(error)}). `
  + `Split it into simpler commands, or stop and ask ${machinePerson}.`;

const namesLedger = (path: string) => ledgerFiles.has(basename(path)) || path.split("/").includes(ledgerFolder);
const mentionsLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some(namesLedger);
const patchTargets = (text: string) => [...text.matchAll(patchHeader)].map((match) => match[1]!.trim());
const patchesLedger = (texts: string[]) => texts.flatMap(patchTargets).some(namesLedger);

export const writesLedger = ({ name, args, writes, chdir }: Command) =>
  writes.some(mentionsLedger) || (!readers.has(basename(name)) && [...args, chdir ?? ""].some(mentionsLedger));

const shellPatchesLedger = ({ name, args, stdin }: Command) => basename(name) === patchTool && patchesLedger([...args, stdin?.body ?? ""]);

const linkHops = 40;

function resolvedPath(path: string, hops = 0): string {
  try {
    return realpathSync(path);
  } catch {}
  try {
    if (hops < linkHops) return resolvedPath(resolve(dirname(path), readlinkSync(path)), hops + 1);
  } catch {}
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

function editedPaths(input: Record<string, unknown>, cwd: string): string[] | undefined {
  const paths = pathFields.map((field) => input[field]).filter((value): value is string => typeof value === "string" && value !== "");
  if (paths.length === 0) return undefined;
  return paths.flatMap((path) => [path, resolvedPath(isAbsolute(path) ? path : join(cwd, path))]);
}

const stringsIn = (input: Record<string, unknown>) => Object.values(input).filter((value): value is string => typeof value === "string");

function shellRisk(command: string): string | undefined {
  const commands = commandsIn(command);
  if (commands.some(writesLedger)) return commandReason;
  return commands.some(shellPatchesLedger) ? editReason : undefined;
}

export function ledgerCallRisk({ tool_name, tool_input, cwd = "/" }: ToolCall): string | undefined {
  if (shellTools.has(tool_name)) {
    try {
      return shellRisk(shellCommand(tool_input));
    } catch (error) {
      return uncheckedReason(error);
    }
  }
  if (tool_name === patchTool) return patchesLedger(stringsIn(tool_input)) ? editReason : undefined;
  if (!fileEditTools.has(tool_name)) return undefined;
  const paths = editedPaths(tool_input, cwd);
  if (!paths) return unreadableReason;
  return paths.some(namesLedger) ? editReason : undefined;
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

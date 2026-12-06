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
  try {
    return join(realpathSync.native(dirname(path)), basename(path));
  } catch {
    return path;
  }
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

type Folder = string | undefined;
type Where = { base: Folder; env: ReadonlyMap<string, string>; home: string };
type Check = "names" | "writes" | "holds";

const variable = /\$(?:\{(\w+)\}|(\w+))/g;
const freshFolder = /^\$\(\s*mktemp(?:\s+[\w./=-]+)*\s*\)$/;
const freshPath = "/dev/null/mktemp";
const substituted = /\$\(|`/;
const expansionDepth = 8;

function expandedWord(word: string, where: Where, depth = 0): string | undefined {
  let known = true;
  const text = word.replace(/^~(?=\/|$)/, where.home).replace(variable, (whole, braced?: string, bare?: string) => {
    const name = (braced ?? bare)!;
    if (name === "HOME") return where.home;
    if (name === "PWD" && where.base !== undefined) return where.base;
    const value = where.env.get(name);
    if (value === undefined) return whole;
    if (freshFolder.test(value.trim())) return freshPath;
    const inner = depth < expansionDepth && !substituted.test(value) ? expandedWord(value, where, depth + 1) : undefined;
    if (inner === undefined) known = false;
    return inner ?? whole;
  });
  return known && !substituted.test(text) ? text : undefined;
}

function changedFolder(start: Folder, target: string, where: Omit<Where, "base">): Folder {
  if (target === "-") return undefined;
  const path = expandedWord(target, { ...where, base: start });
  if (path === undefined || path.includes("$")) return undefined;
  if (isAbsolute(path)) return path;
  return start === undefined ? undefined : `${start.replace(/\/+$/, "")}/${path}`;
}

const ancestorsOf = (path: string) => {
  const found: string[] = [];
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    found.push(folder);
    if (folder === dirname(folder)) return found;
  }
};
const ledgerFolders = (home: string) => [...new Set(ledgerPaths(home).flatMap(ancestorsOf))];

const globChars = /[*?[]/;
const segmentsOf = (path: string) => path.split("/").filter(Boolean);

function segmentPattern(segment: string): RegExp | undefined {
  try {
    return new RegExp(`^${segment.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\[!/g, "[^")}$`);
  } catch {
    return undefined;
  }
}

function patternRisk(pattern: string, home: string, check: Check): boolean {
  const parts = segmentsOf(pattern).map(segmentPattern);
  if (parts.some((part) => part === undefined)) return true;
  const leads = (path: string) => segmentsOf(path).every((segment, index) => index >= parts.length || parts[index]!.test(segment));
  const fits = (path: string) => segmentsOf(path).length === parts.length && leads(path);
  const modeFolders = stateRoots(home).map((root) => join(root, modeReads));
  if (ledgerPaths(home).some(fits)) return true;
  if (modeFolders.some((folder) => segmentsOf(folder).length < parts.length && leads(folder))) return true;
  return check === "holds" && ledgerFolders(home).some(fits);
}

function pathRisk(path: string, home: string, check: Check): boolean {
  if (globChars.test(path)) {
    const literal = path.slice(0, path.search(globChars));
    const linked = literal.includes("/") ? `${resolvedPath(literal.slice(0, literal.lastIndexOf("/")) || "/")}${path.slice(literal.lastIndexOf("/"))}` : path;
    return [path, resolve(path), linked].some((form) => patternRisk(form, home, check));
  }
  return isLedgerPath(path, home) || (check === "holds" && holdsLedger(path, home));
}

function wordRisk(word: string, where: Where, check: Check): boolean {
  const path = expandedWord(word, where);
  if (path === undefined) return check !== "names";
  if (isAbsolute(path)) return pathRisk(path, where.home, check);
  const bases = where.base === undefined ? ledgerFolders(where.home) : [where.base];
  return bases.some((base) => pathRisk(`${base.replace(/\/+$/, "")}/${path}`, where.home, check));
}

const optionValues = (args: string[]) => args.flatMap((arg) => (/^--[\w-]+=/.test(arg) ? [arg.slice(arg.indexOf("=") + 1)] : []));
const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-"));

function valueOf(args: string[], short: string, long: string): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === `--${long}` || arg === `-${short}`) return args[index + 1];
    if (arg.startsWith(`--${long}=`)) return arg.slice(long.length + 3);
    if (/^-[^-]/.test(arg) && arg.includes(short)) return arg.endsWith(short) ? args[index + 1] : arg.slice(arg.indexOf(short) + 1);
  }
  return undefined;
}

function sourcesAndDestination(args: string[]): { sources: string[]; destination?: string } {
  const destination = valueOf(args, "t", "target-directory");
  const words = operands(args);
  if (destination === undefined) return { sources: words.slice(0, -1), destination: words.at(-1) };
  return { sources: words.filter((word) => word !== destination), destination };
}

const findActions = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const recursiveCopy = (args: string[]) => args.some((arg) => arg === "--recursive" || arg === "--archive" || /^-[^-]*[rRa]/.test(arg));
const extracts = (name: string, args: string[]) => name === "unzip" || ((name === "tar" || name === "bsdtar") && args.some((arg) => arg === "--extract" || arg === "--get" || /^-?[A-Za-wyz]*x/.test(arg)));

function changedTrees(name: string, args: string[]): Array<[string, Check]> {
  if (removers.has(name) && name !== "mv") return operands(args).map((word) => [word, "holds"]);
  if (name === "mv") {
    const { sources, destination } = sourcesAndDestination(args);
    return [...sources.map((word): [string, Check] => [word, "holds"]), ...(destination === undefined ? [] : [[destination, "writes"] as [string, Check]])];
  }
  if (name === "cp" || name === "rsync" || name === "install") {
    const { destination } = sourcesAndDestination(args);
    return destination === undefined ? [] : [[destination, name === "rsync" || recursiveCopy(args) ? "holds" : "writes"]];
  }
  if (name === "find") {
    if (!args.some((arg) => findActions.has(arg))) return [];
    const roots = args.slice(0, args.findIndex((arg) => /^[-(!]/.test(arg)) === -1 ? args.length : args.findIndex((arg) => /^[-(!]/.test(arg)));
    return roots.map((word) => [word, "holds"]);
  }
  if (extracts(name, args)) return [[(name === "unzip" ? valueOf(args, "d", "d") : valueOf(args, "C", "directory")) ?? ".", "holds"]];
  if (name === "tee" || name === "truncate") return operands(args).map((word) => [word, "writes"]);
  return [];
}

const readsOnly = (name: string, args: string[]) => readers.has(name) || (name === "find" && !args.some((arg) => findActions.has(arg)));

function commandRisk(command: Command, base: Folder, home: string): boolean {
  const where = { base, env: command.env, home };
  const name = basename(command.name);
  if (command.writes.some((target) => wordRisk(target, where, "writes"))) return true;
  if (readsOnly(name, command.args) || changesFolder.has(name)) return false;
  if (changedTrees(name, command.args).some(([word, check]) => wordRisk(word, where, check))) return true;
  return [...command.args, ...optionValues(command.args)].some((word) => wordRisk(word, where, "names"));
}

export const writesLedger = ({ name, args, writes, chdir }: Command) =>
  writes.some(mentionsLedger) || (!readers.has(basename(name)) && [...args, chdir ?? ""].some(mentionsLedger));

function patchTargets(text: string): string[] | undefined {
  const targets: string[] = [];
  for (const line of text.split("\n")) {
    const words = line.replace(/^[\s\u0085]+/u, "").replace(/[\s\u0085]+$/u, "");
    if (!words.startsWith("***") || patchMarkers.has(words)) continue;
    const target = patchHeader.exec(words)?.[1]?.trim();
    if (target) targets.push(target);
    else if (!line.startsWith(" ")) return undefined;
  }
  return targets.length > 0 ? targets : undefined;
}

function patchRisk(patch: string, base: Folder, home: string): string | undefined {
  const targets = patchTargets(patch);
  if (!targets) return unseenPatchReason;
  const where = { base, env: new Map<string, string>(), home };
  return targets.some((target) => wordRisk(target, where, "writes")) ? editReason : undefined;
}

function shellPatchRisk(command: Command, base: Folder, home: string): string | undefined {
  if (!patchTools.has(basename(command.name))) return undefined;
  const texts = [...command.args, command.stdin?.body ?? ""].filter((text) => text.includes(patchStart));
  if (texts.length === 0) return unseenPatchReason;
  return texts.map((text) => patchRisk(text, base, home)).find(Boolean);
}

const changesFolder = new Set(["cd", "pushd", "popd"]);

function shellRisk(program: string, cwd: string, home: string): string | undefined {
  const folders = new Map<Scope, Folder>();
  const folderOf = (scope: Scope): Folder => {
    if (!folders.has(scope)) {
      const start = scope.parent ? folderOf(scope.parent) : cwd;
      folders.set(scope, scope.chdir === undefined ? start : changedFolder(start, scope.chdir, { env: new Map(), home }));
    }
    return folders.get(scope);
  };
  const risks: string[] = [];
  for (const command of commandsIn(program)) {
    const scoped = folderOf(command.scope);
    const base = command.chdir === undefined ? scoped : changedFolder(scoped, command.chdir, { env: command.env, home });
    if (writesLedger(command) || commandRisk(command, base, home)) return commandReason;
    const risk = shellPatchRisk(command, base, home);
    if (risk) risks.push(risk);
    const name = basename(command.name);
    if (name === "popd") folders.set(command.scope, undefined);
    else if (changesFolder.has(name)) folders.set(command.scope, changedFolder(scoped, command.args.find((arg) => !/^-[LPe@]+$/.test(arg)) ?? "~", { env: command.env, home }));
  }
  return risks[0];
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

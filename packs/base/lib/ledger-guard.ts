import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandsIn, shellCommand, shellInput, shellTools, type Command, type Scope } from "./shell-words.ts";

export type ToolCall = { tool_name: string; tool_input: Record<string, unknown>; cwd?: string };

const stateFolder = ".local/state/hedge";
const configFolder = ".config/hedge";
const machineFile = "machine.json";
const ledgerFiles = new Set(["decisions.jsonl", "approved-sources.jsonl", "approved-sources.lock"]);
const hubMirror = /^approved-sources\.[0-9a-f]{64}\.jsonl(?:\.lock)?$/;
const isLedgerFile = (name: string) => ledgerFiles.has(name) || hubMirror.test(name);
const guardedFolders = ["logs/mode-ledger", "source-inspections"];
const guardedFolderNames = new Set(guardedFolders.map((folder) => basename(folder)));
const machinePattern = /(?:^|\/)\.config\/+hedge\/+machine\.json$/;
const statePattern = /(?:^|\/)(?:\.local\/state\/hedge\/(?:decisions\.jsonl|approved-sources\.(?:jsonl|lock)|approved-sources\.[0-9a-f]{64}\.jsonl(?:\.lock)?|logs\/mode-ledger(?:\/.*)?|source-inspections(?:\/.*)?)|\.config\/hedge\/machine\.json)$/;
const readers = new Set(["cat", "head", "tail", "grep", "jq", "wc", "diff", "stat", "ls"]);
const removers = new Set(["rm", "rmdir", "mv", "unlink", "shred"]);
const editPathField: Record<string, string> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };
const patchTools = new Set(["apply_patch", "applypatch"]);
const patchStart = "*** Begin Patch";
const patchHeader = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/s;
const patchEnvHeader = /^\*\*\* Environment ID: .+$/s;
const patchMarkers = new Set(["*** Begin Patch", "*** End Patch", "*** End of File"]);
const linkHops = 40;
const maxPathBytes = 4096;
const maxResolveProbes = 16_384;
type ResolveState = { cache: Map<string, string>; probes: number };
const newResolveState = (): ResolveState => ({ cache: new Map(), probes: 0 });

const machinePerson = "the person who runs this machine";
const ledgerWriters = "only Hedge's own commands write the decision ledger, the approvals ledger, the pack source inspections, and this machine's saved mode reads";
export const commandReason = `Hedge blocked this command: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const editReason = `Hedge blocked this edit: ${ledgerWriters}. Run the hedge command that records what you need, or stop and ask ${machinePerson}.`;
export const unreadableReason = `Hedge blocked this call: the ledger guard could not read this call, because the hook input is not a tool call it knows. Stop and ask ${machinePerson}.`;
export const unseenPatchReason = `Hedge blocked this patch: the ledger guard cannot see which files it changes. Stop and ask ${machinePerson}.`;
export const uncheckedReason = (error: unknown) => `Hedge blocked this command: the ledger guard could not read it (${error instanceof Error ? error.message : String(error)}). `
  + `Stop and report this to ${machinePerson}.`;

const ledgerAppendCall = "--ledger-append";
const namesLedger = (word: string) =>
  word === ledgerAppendCall || isLedgerFile(basename(word)) || word.split("/").some((part) => guardedFolderNames.has(part)) || machinePattern.test(word);
const mentionsLedger = (text: string) => text.split(/[\s;&|<>'"`()=]+/).some(namesLedger);

function compact(path: string): string {
  const parts = path.split("/");
  const kept = parts.filter((part, index) => index === 0 || (part !== "" && part !== "."));
  return kept.length === 1 && kept[0] === "" ? "/" : kept.join("/") || ".";
}

function resolvedPath(path: string, state: ResolveState, hops = 0): string {
  const cached = state.cache.get(path);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(path);
  if (path.includes("\0") || bytes > maxPathBytes * 2) return path;
  if (++state.probes > maxResolveProbes) throw new Error("too many paths to resolve");
  let out: string | undefined;
  try {
    out = realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG" && bytes <= maxPathBytes) return path;
  }
  if (out === undefined) {
    try {
      const target = readlinkSync(path);
      if (hops < linkHops) out = resolvedPath(compact(isAbsolute(target) ? target : `${dirname(path)}/${target}`), state, hops + 1);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG" && bytes <= maxPathBytes) return path;
    }
  }
  if (out === undefined) {
    const parent = dirname(path);
    out = parent === path ? path : join(resolvedPath(parent, state, hops), basename(path));
  }
  state.cache.set(path, out);
  return out;
}

const inside = (root: string, path: string) => {
  const rest = relative(root, path);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest) ? rest : undefined;
};
const isLedgerEntry = (rest: string | undefined) => rest !== undefined && (isLedgerFile(rest) || guardedFolders.some((folder) => rest === folder || rest.startsWith(`${folder}/`)));

function stateRoots(home: string, state: ResolveState) {
  const root = join(home, stateFolder);
  return [...new Set([root, resolvedPath(root, state)])];
}

function configRoots(home: string, state: ResolveState) {
  const root = join(home, configFolder);
  return [...new Set([root, resolvedPath(root, state)])];
}

const formsOf = (path: string, state: ResolveState) => [...new Set([path, resolve(path), resolvedPath(path, state)])];

function isLedgerPath(path: string, home: string, state: ResolveState): boolean {
  return formsOf(path, state).some(
    (form) =>
      statePattern.test(form) ||
      stateRoots(home, state).some((root) => isLedgerEntry(inside(root, form))) ||
      configRoots(home, state).some((root) => inside(root, form) === machineFile),
  );
}

const ledgerPaths = (home: string, state: ResolveState) => [
  ...stateRoots(home, state).flatMap((root) => [...ledgerFiles, ...guardedFolders].map((entry) => join(root, entry))),
  ...configRoots(home, state).map((root) => join(root, machineFile)),
];

function holdsLedger(path: string, home: string, state: ResolveState): boolean {
  return formsOf(path, state).some((form) => ledgerPaths(home, state).some((ledger) => ledger === form || inside(form, ledger) !== undefined));
}

const expanded = (word: string, home: string) => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
const joined = (base: string, path: string) => (isAbsolute(path) ? path : `${base.replace(/\/+$/, "")}/${path}`);
const overPathLimit = (path: string) => Buffer.byteLength(compact(path)) > maxPathBytes;
const located = (word: string, base: string, home: string) => compact(joined(base, expanded(word, home)));

function operands(args: string[]): string[] {
  const separator = args.indexOf("--");
  const before = separator < 0 ? args : args.slice(0, separator);
  const after = separator < 0 ? [] : args.slice(separator + 1);
  return [...before.filter((arg) => !arg.startsWith("-")), ...after];
}

function namesTarget(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg.startsWith("--t") && "--target-directory".startsWith(arg.split("=")[0]!)) return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("t")) return true;
  }
  return false;
}

const removed = (name: string, args: string[]) => (name === "mv" && !namesTarget(args) ? operands(args).slice(0, -1) : operands(args));
const findActions = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;
const emptySet: ReadonlySet<string> = new Set();
const unquote = (word: string) =>
  word.length >= 2 && ((word[0] === '"' && word.at(-1) === '"') || (word[0] === "'" && word.at(-1) === "'")) ? word.slice(1, -1) : word;
const isTimeOutputFlag = (raw: string) => {
  const word = unquote(raw);
  return (word.startsWith("--o") && "--output".startsWith(word.split("=")[0]!)) || (word.startsWith("-") && !word.startsWith("--") && word.includes("o"));
};
const hasWritingWrapper = ({ wrappers = [], rawPrefix }: Command) =>
  wrappers.includes("nohup") || (wrappers.includes("time") && rawPrefix.some(isTimeOutputFlag));
const reads = (command: Command, shadowed: ReadonlySet<string> = emptySet) => {
  const name = basename(command.name);
  return !hasWritingWrapper(command) && !shadowed.has(name) && (readers.has(name) || (name === "find" && !command.args.some((arg) => findActions.test(arg))));
};
const changesFolder = new Set(["cd", "pushd", "popd"]);
const stateWord = /(?:^|[\/=])\.local\/state(?:\/+hedge(?:\/|$)|\/*$)/;
const namesStateFolder = (word: string, home: string) => stateWord.test(expanded(word, home));
const configDirWord = /(?:^|[\/=])\.config\/+hedge\/*$/;
const stateHolder = /(?:^|[\/=])(?:\.local\/state(?:\/+hedge(?:\/+logs)?)?|\.config(?:\/+hedge)?)(?:\/+\.?)?$/;
const insideState = (folder: string, home: string, state: ResolveState) =>
  formsOf(folder, state).some(
    (form) =>
      stateWord.test(form) ||
      configDirWord.test(form) ||
      stateRoots(home, state).some((root) => form === root || inside(root, form) !== undefined) ||
      configRoots(home, state).some((root) => form === root),
  );
const pointsIntoState = (word: string, cwd: string, home: string, state: ResolveState) =>
  overPathLimit(expanded(word, home)) || namesStateFolder(word, home) || insideState(located(word, cwd, home), home, state);

function definedFunctions(commands: Command[]): Set<string> {
  const names = new Set<string>();
  for (const command of commands) {
    if (command.definesFunction) names.add(basename(command.name));
    else if (command.name === "function" && command.args[0]) names.add(basename(command.args[0]));
  }
  return names;
}

function prefixValues(command: Command): string[] {
  const out: string[] = [];
  for (const raw of command.rawPrefix) {
    const clean = unquote(raw);
    out.push(clean);
    const eq = clean.indexOf("=");
    if (eq >= 0) out.push(unquote(clean.slice(eq + 1)));
    const attached = /^-(?:[^-o]*o|[CD])(.+)$/.exec(clean);
    if (attached) out.push(unquote(attached[1]!));
  }
  return out;
}

const nonChdirWrappers = new Set(["doas", "nice", "ionice", "timeout", "time", "exec", "stdbuf", "caffeinate", "nohup", "setsid", "command", "builtin", "hedge", "fleet", "flox"]);

function nonChdirPrefix(command: Command, shadowed: ReadonlySet<string>): string[] {
  if (!reads(command, shadowed) || !command.chdir) return command.rawPrefix;
  const kept: string[] = [];
  let wrapper: "env" | "sudo" | undefined;
  for (let i = 0; i < command.rawPrefix.length; i++) {
    const raw = command.rawPrefix[i]!;
    const word = command.prefix[i] ?? "";
    if (word === "env" || word === "sudo") {
      wrapper = word;
      kept.push(raw);
      continue;
    }
    if (nonChdirWrappers.has(word)) wrapper = undefined;
    const flag = wrapper === "env" ? "-C" : wrapper === "sudo" ? "-D" : undefined;
    if (flag && (word === flag || word === "--chdir")) {
      i++;
      continue;
    }
    if (flag && (raw.startsWith(flag) || raw.startsWith("--chdir="))) continue;
    kept.push(raw);
  }
  return kept;
}

function baseOf({ chdir }: Command, cwd: string, home: string) {
  return chdir ? located(chdir, cwd, home) : cwd;
}

export const writesLedger = (command: Command, shadowed: ReadonlySet<string> = emptySet) =>
  [...command.writes, ...nonChdirPrefix(command, shadowed)].some(mentionsLedger) || (!reads(command, shadowed) && [...command.args, command.chdir ?? ""].some(mentionsLedger));

function writesLedgerAt(command: Command, cwd: string, home: string, state: ResolveState, shadowed: ReadonlySet<string>): boolean {
  const base = baseOf(command, cwd, home);
  const name = basename(command.name);
  if (command.writes.some((target) => overPathLimit(expanded(target, home)) || isLedgerPath(located(target, cwd, home), home, state))) return true;
  if (hasWritingWrapper(command) && prefixValues(command).some((arg) =>
    stateHolder.test(arg)
    || isLedgerPath(located(arg, cwd, home), home, state)
    || isLedgerPath(located(arg, base, home), home, state)
    || pointsIntoState(arg, cwd, home, state),
  )) return true;
  if (removers.has(name) && removed(name, command.args).some((arg) => overPathLimit(expanded(arg, home)) || holdsLedger(located(arg, base, home), home, state))) return true;
  if (reads(command, shadowed) || changesFolder.has(name)) return false;
  return [...command.args, command.chdir ?? ""]
    .flatMap((arg) => [arg, arg.slice(arg.indexOf("=") + 1)])
    .some((arg) => stateHolder.test(arg) || isLedgerPath(located(arg, base, home), home, state));
}

const entersScopeState = (command: Command, cwd: string, home: string, state: ResolveState) =>
  changesFolder.has(basename(command.name)) && command.args.filter(Boolean).some((word) => pointsIntoState(word, cwd, home, state));
const writesRelativeFile = (command: Command) => command.writes.some((target) => !isAbsolute(target));
const runsSomething = (command: Command, shadowed: ReadonlySet<string>) => command.name !== "" && !reads(command, shadowed) && !changesFolder.has(basename(command.name));
const within = (scope: Scope, outer: Scope): boolean => scope === outer || (scope.parent !== undefined && within(scope.parent, outer));

const blank = /[\s\u0085]/u;

function trimBounds(line: string): [number, number] {
  let start = 0;
  let end = line.length;
  while (start < end && blank.test(line[start]!)) start++;
  while (end > start && blank.test(line[end - 1]!)) end--;
  return [start, end];
}

function patchTargets(text: string): string[] | undefined {
  const targets: string[] = [];
  let expectEnv = false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const [start, end] = trimBounds(line);
    const words = line.slice(start, end);
    const afterBegin = expectEnv;
    expectEnv = words === patchStart;
    if (!words.startsWith("***") || patchMarkers.has(words)) continue;
    if (afterBegin && patchEnvHeader.test(words)) continue;
    const target = patchHeader.exec(words)?.[1];
    const untrimmed = patchHeader.exec(line.slice(start))?.[1];
    if (target || untrimmed) {
      if (target) targets.push(target);
      if (untrimmed && untrimmed !== target) targets.push(untrimmed);
    } else if (!rawLine.startsWith(" ")) return undefined;
  }
  return targets.length > 0 ? targets : undefined;
}

function patchRisk(patch: string, base: string, home: string, state: ResolveState): string | undefined {
  const targets = patchTargets(patch);
  if (!targets) return unseenPatchReason;
  return targets.some((target) => overPathLimit(target) || isLedgerPath(compact(joined(base, target)), home, state)) ? editReason : undefined;
}

function shellPatchRisk(command: Command, cwd: string, home: string, state: ResolveState): string | undefined {
  if (!patchTools.has(basename(command.name))) return undefined;
  const texts = [...command.args, command.stdin?.body ?? ""].filter((text) => text.includes(patchStart));
  if (texts.length === 0) return unseenPatchReason;
  return texts.map((text) => patchRisk(text, baseOf(command, cwd, home), home, state)).find(Boolean);
}

const sshValued = new Set("BbcDEeFIiJLlmOoPpQRSWw");
const maxRemoteDepth = 4;

function sshRemote(args: string[]): string | undefined {
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    const letters = arg.slice(1);
    const valuedAt = [...letters].findIndex((letter) => sshValued.has(letter));
    if (valuedAt === letters.length - 1) index++;
  }
  const remote = args.slice(index + 1);
  return remote.length ? remote.join(" ") : undefined;
}

function sshPrograms(command: Command): string[] {
  if (basename(command.name) !== "ssh") return [];
  const remote = sshRemote(command.args);
  const stdin = command.stdin?.body;
  const readsStdin = remote === undefined || commandsIn(remote).some((inner) => {
    const input = shellInput(inner);
    return input !== undefined && "stdin" in input;
  });
  return [...(remote === undefined ? [] : [remote]), ...(readsStdin && stdin !== undefined ? [stdin] : [])];
}

const expandsLedgerCall = (command: Command) => {
  const at = command.args.indexOf("source");
  return (basename(command.name) === "hedge" && command.argExpands[0] === true) || (at >= 0 && command.argExpands[at + 1] === true);
};

const remoteWritesLedger = (command: Command, depth = 0): boolean =>
  depth < maxRemoteDepth && sshPrograms(command).some((program) => commandsIn(program).some((remote) => writesLedger(remote) || expandsLedgerCall(remote) || remoteWritesLedger(remote, depth + 1)));

function shellRisk(program: string, cwd: string, home: string): string | undefined {
  const state = newResolveState();
  const commands = commandsIn(program);
  const shadowed = definedFunctions(commands);
  if (commands.some((command) => writesLedger(command, shadowed) || writesLedgerAt(command, cwd, home, state, shadowed))) return commandReason;
  if (commands.some((command) => expandsLedgerCall(command) || remoteWritesLedger(command))) return commandReason;
  const cwdInState = insideState(cwd, home, state);
  const entered = commands.flatMap((command, index) => (entersScopeState(command, cwd, home, state) ? [{ index, scope: command.scope, inLoop: command.inLoop }] : []));
  const scopeInState = (command: Command, index: number) =>
    cwdInState || entered.some((entry) => (entry.index < index || (entry.inLoop && command.inLoop)) && within(command.scope, entry.scope));
  const commandInState = (command: Command, index: number) =>
    scopeInState(command, index) || (command.chdir !== undefined && pointsIntoState(command.chdir, cwd, home, state));
  if (commands.some((command, index) => (runsSomething(command, shadowed) && commandInState(command, index)) || (writesRelativeFile(command) && scopeInState(command, index)))) return commandReason;
  return commands.map((command) => shellPatchRisk(command, cwd, home, state)).find(Boolean);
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
    try {
      return patchRisk(patch, cwd, home, newResolveState());
    } catch (error) {
      return uncheckedReason(error);
    }
  }
  const field = editPathField[tool_name];
  if (!field) return undefined;
  const path = text(tool_input[field]);
  if (!path) return unreadableReason;
  const full = path.replace(/^~(?=\/|$)/, home);
  return overPathLimit(full) || isLedgerPath(compact(joined(cwd, full)), home, newResolveState()) ? editReason : undefined;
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

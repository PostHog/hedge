import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandsIn, output, pipelinesIn, shellCommand, shellInput, shellTools, type Command, type Scope } from "./shell-words.ts";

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

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const posixClasses: Record<string, string> = {
  alpha: "A-Za-z",
  alnum: "A-Za-z0-9",
  ascii: "\\x00-\\x7f",
  blank: " \\t",
  digit: "0-9",
  graph: "\\x21-\\x7e",
  lower: "a-z",
  print: "\\x20-\\x7e",
  punct: "!-/:-@\\[-`{-~",
  space: "\\s",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};
const anyRegex = /^/;
const mirrorSamples = ["0", "a", "f"].flatMap((ch) => [`approved-sources.${ch.repeat(64)}.jsonl`, `approved-sources.${ch.repeat(64)}.jsonl.lock`]);
const maxTrackedDirs = 32;

function ancestorsOf(paths: string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    let cur = path;
    while (true) {
      out.add(cur);
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return [...out];
}

function globWriteTargets(home: string, state: ResolveState): string[] {
  const roots = stateRoots(home, state);
  return [...new Set([...ledgerPaths(home, state), ...roots, ...configRoots(home, state), ...roots.flatMap((root) => mirrorSamples.map((name) => join(root, name)))])];
}

function globDirTargets(home: string, state: ResolveState): string[] {
  return [...new Set(ancestorsOf(ledgerPaths(home, state)).filter((dir) => dir !== "/"))];
}

function afterUnquotedEquals(raw: string): string | undefined {
  let single = false;
  let double = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (single) {
      if (ch === "'") single = false;
      continue;
    }
    if (double) {
      if (ch === "\\") i++;
      else if (ch === '"') double = false;
      continue;
    }
    if (ch === "\\") i++;
    else if (ch === "'") single = true;
    else if (ch === '"') double = true;
    else if (ch === "=") return raw.slice(i + 1);
  }
  return undefined;
}

function parseBracket(raw: string, start: number): { end: number; re: string } | undefined {
  let i = start + 1;
  if (i >= raw.length) return undefined;
  let negate = false;
  if (raw[i] === "!" || raw[i] === "^") {
    negate = true;
    i++;
  }
  let body = "";
  let first = true;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "]" && !first) return { end: i, re: `(?!/)[${negate ? "^" : ""}${body}]` };
    first = false;
    if (ch === "[" && raw[i + 1] === ":") {
      const close = raw.indexOf(":]", i + 2);
      if (close > i + 2) {
        const mapped = posixClasses[raw.slice(i + 2, close)];
        if (!mapped) return { end: raw.length, re: "" };
        body += mapped;
        i = close + 2;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < raw.length) {
      body += escapeRegex(raw[i + 1]!);
      i += 2;
      continue;
    }
    body += ch === "]" || ch === "\\" ? `\\${ch}` : ch;
    i++;
  }
  return undefined;
}

function globToRegExp(raw: string, base: string, home: string): RegExp | undefined {
  if (!raw || !/[*?[]/.test(raw)) return undefined;
  const tooLong = Buffer.byteLength(raw) > maxPathBytes;
  type Segment = { re: string; literal?: string; star?: true };
  const segments: Segment[] = [];
  let curRe = "";
  let curLit: string | undefined = "";
  let curStar = false;
  let hasGlob = false;
  let started = false;
  let absolute = false;
  let single = false;
  let double = false;
  const pushLiteralText = (text: string) => {
    for (const part of text.split("/")) {
      if (part === "") {
        if (!started) absolute = true;
        else if (curRe !== "" || curStar) flush();
      } else {
        if (curRe !== "" || curStar) flush();
        curRe = escapeRegex(part);
        curLit = part;
      }
      started = true;
    }
  };
  const flush = () => {
    if (curStar) segments.push({ re: ".*", star: true });
    else if (curLit === ".") {
    } else if (curLit === ".." && segments.length > 0 && segments.at(-1)!.literal !== undefined && segments.at(-1)!.literal !== "..") segments.pop();
    else if (curRe !== "") segments.push(curLit === undefined ? { re: curRe } : { re: curRe, literal: curLit });
    curRe = "";
    curLit = "";
    curStar = false;
  };
  const addLit = (ch: string) => {
    if (ch === "/") {
      if (!started) absolute = true;
      else flush();
      started = true;
      return;
    }
    curRe += escapeRegex(ch);
    if (curLit !== undefined) curLit += ch;
    curStar = false;
    started = true;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!started && !single) {
      if (!double && ch === "~" && (i + 1 === raw.length || raw[i + 1] === "/")) {
        pushLiteralText(home);
        continue;
      }
      if (raw.startsWith("${HOME}", i)) {
        pushLiteralText(home);
        i += 6;
        continue;
      }
      if (raw.startsWith("$HOME", i) && (i + 5 === raw.length || !/[A-Za-z0-9_]/.test(raw[i + 5]!))) {
        pushLiteralText(home);
        i += 4;
        continue;
      }
    }
    if (single) {
      if (ch === "'") single = false;
      else addLit(ch);
      continue;
    }
    if (double) {
      if (ch === '"') double = false;
      else if (ch === "\\" && i + 1 < raw.length && '"\\$`'.includes(raw[i + 1]!)) addLit(raw[++i]!);
      else addLit(ch);
      continue;
    }
    if (ch === "'") single = true;
    else if (ch === '"') double = true;
    else if (ch === "\\" && i + 1 < raw.length) addLit(raw[++i]!);
    else if (ch === "*") {
      hasGlob = true;
      started = true;
      if (raw[i + 1] === "*") {
        while (raw[i + 1] === "*") i++;
        if (curRe === "" && (i + 1 === raw.length || raw[i + 1] === "/")) curStar = true;
        else curRe += ".*";
      } else {
        curRe += "[^/]*";
      }
      curLit = undefined;
    } else if (ch === "?") {
      hasGlob = true;
      started = true;
      curRe += "[^/]";
      curLit = undefined;
    } else if (ch === "[") {
      const bracket = parseBracket(raw, i);
      if (!bracket) addLit(ch);
      else if (bracket.re === "") return anyRegex;
      else {
        hasGlob = true;
        started = true;
        curRe += bracket.re;
        curLit = undefined;
        i = bracket.end;
      }
    } else {
      addLit(ch);
    }
  }
  flush();
  if (!hasGlob) return undefined;
  if (tooLong) return anyRegex;
  const prefix = absolute ? [] : compact(base).split("/").filter(Boolean).map((part) => ({ re: escapeRegex(part), literal: part }) as Segment);
  const all: Segment[] = [...prefix];
  for (const seg of segments) {
    if (seg.literal === ".." && all.length > 0 && all.at(-1)!.literal !== undefined) all.pop();
    else all.push(seg);
  }
  let source = "^";
  for (const seg of all) source += seg.star ? "(?:/+.*)?" : `/+${seg.re}`;
  source += "/?$";
  try {
    return new RegExp(source);
  } catch {
    return anyRegex;
  }
}

function globMatches(raw: string, base: string, home: string, targets: string[]): boolean {
  const after = afterUnquotedEquals(raw);
  const parts = after === undefined ? [raw] : [raw, after];
  return parts.some((part) => {
    const re = globToRegExp(part, base, home);
    return re !== undefined && targets.some((target) => re.test(target));
  });
}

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
  if (removers.has(name)) {
    if (removed(name, command.args).some((arg) => overPathLimit(expanded(arg, home)) || holdsLedger(located(arg, base, home), home, state))) return true;
    const rawRemoved = removed(name, command.rawArgs);
    if (rawRemoved.length && rawRemoved.some((raw) => globMatches(raw, base, home, ancestorsOf(ledgerPaths(home, state))))) return true;
  }
  if (reads(command, shadowed) || changesFolder.has(name)) return false;
  if ([...command.args, command.chdir ?? ""]
    .flatMap((arg) => [arg, arg.slice(arg.indexOf("=") + 1)])
    .some((arg) => stateHolder.test(arg) || isLedgerPath(located(arg, base, home), home, state))) return true;
  const targets = globWriteTargets(home, state);
  return command.rawArgs.some((raw) => globMatches(raw, base, home, targets));
}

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

const sshClients: Record<string, string> = { ssh: "BbcDEeFIiJLlmOoPpQRSWw", autossh: "BbcDEeFIiJLlMmOoPpQRSWw" };
const maxRemoteDepth = 4;
const remoteCommandOption = /^\s*remotecommand(?:\s*=\s*|\s+)(.*)$/is;
const optionKey = /^\s*([A-Za-z]+)\s*[=\s]/;

type SshCall = { programs: string[]; hidden: boolean };

function remoteCommandOf(value: string, expands: boolean): { program?: string; hidden: boolean } {
  const key = optionKey.exec(value)?.[1];
  if (key === undefined || key.toLowerCase() === "remotecommand") {
    const program = remoteCommandOption.exec(value)?.[1]?.trim();
    return program === undefined || program.toLowerCase() === "none" ? { hidden: expands } : { program, hidden: false };
  }
  return { hidden: false };
}

function sshCall(command: Command): SshCall | undefined {
  const valued = sshClients[basename(command.name)];
  if (valued === undefined) return undefined;
  const { args, argExpands } = command;
  const programs: string[] = [];
  let hidden = false;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      index++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    const letters = arg.slice(1);
    const valuedAt = [...letters].findIndex((letter) => valued.includes(letter));
    if (valuedAt < 0) continue;
    const separate = valuedAt === letters.length - 1;
    const value = separate ? args[index + 1] : letters.slice(valuedAt + 1);
    const expands = argExpands[separate ? index + 1 : index] === true;
    if (separate) index++;
    if (letters[valuedAt] !== "o" || value === undefined) continue;
    const option = remoteCommandOf(value, expands);
    if (option.program !== undefined) programs.push(option.program);
    hidden ||= option.hidden;
  }
  const remote = args.slice(index + 1);
  return { programs: remote.length ? [remote.join(" "), ...programs] : programs, hidden };
}

const stdinFile = /^0?<(?!<)/;

function sshStdin(pipeline: Command[], index: number): { text?: string; unknown: boolean } {
  const command = pipeline[index]!;
  if (command.stdin) return { text: command.stdin.body, unknown: false };
  if (command.redirects.some((redirect) => stdinFile.test(redirect))) return { unknown: true };
  if (index === 0) return { unknown: false };
  const piped = output(pipeline, index - 1);
  return piped === undefined ? { unknown: true } : { text: piped, unknown: false };
}

const runsShellOnStdin = (program: string) => commandsIn(program).some((inner) => {
  const input = shellInput(inner);
  return input !== undefined && "stdin" in input;
});

const dynamicName = (command: Command) => /[$`]/.test(command.name);

function remoteWritesLedger(pipeline: Command[], index: number, depth = 0): boolean {
  const call = sshCall(pipeline[index]!);
  if (!call) return false;
  if (depth >= maxRemoteDepth) throw new Error(`it nests more than ${maxRemoteDepth} ssh calls`);
  if (call.hidden) return true;
  const programs = [...call.programs];
  if (!programs.length || programs.some(runsShellOnStdin)) {
    const stdin = sshStdin(pipeline, index);
    if (stdin.unknown) return true;
    if (stdin.text !== undefined) programs.push(stdin.text);
  }
  return programs.some((program) => pipelinesIn(program).some((inner) => inner.some((remote, at) =>
    writesLedger(remote) || expandsLedgerCall(remote) || dynamicName(remote) || remoteWritesLedger(inner, at, depth + 1))));
}

const hedgeCommands = new Set(["hedge", "fleet"]);

function unquotedPattern(raw: string): boolean {
  let quote = "";
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    if (quote === "'") {
      if (char === "'") quote = "";
    } else if (char === "\\") index++;
    else if (quote === '"') {
      if (char === '"') quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if ("*?[{".includes(char)) return true;
  }
  return false;
}

const dynamicArg = (command: Command, at: number) => command.argExpands[at] === true || unquotedPattern(command.rawArgs[at] ?? "");

const expandsLedgerCall = (command: Command) =>
  hedgeCommands.has(basename(command.name)) && (dynamicArg(command, 0) || (command.args[0] === "source" && dynamicArg(command, 1)));

function shellRisk(program: string, cwd: string, home: string): string | undefined {
  const state = newResolveState();
  const pipelines = pipelinesIn(program);
  const commands = pipelines.flat();
  const shadowed = definedFunctions(commands);
  const dirEntries: Array<{ index: number; scope: Scope; inLoop: boolean; dir: string }> = [];
  const seenDirs = new Set<string>([cwd]);
  const addDir = (entry: { index: number; scope: Scope; inLoop: boolean; dir: string }) => {
    if (!seenDirs.has(entry.dir)) {
      if (seenDirs.size >= maxTrackedDirs) throw new Error("too many directory changes");
      seenDirs.add(entry.dir);
    }
    dirEntries.push(entry);
  };
  const basesFor = (command: Command, index: number) => {
    const out = new Set<string>([cwd]);
    for (const entry of dirEntries) {
      if ((entry.index < index || (entry.inLoop && command.inLoop)) && within(command.scope, entry.scope)) out.add(entry.dir);
    }
    return [...out];
  };
  const dirTargets = globDirTargets(home, state);
  const entered: Array<{ index: number; scope: Scope; inLoop: boolean }> = [];
  for (let index = 0; index < commands.length; index++) {
    const command = commands[index]!;
    if (!changesFolder.has(basename(command.name))) continue;
    const bases = basesFor(command, index);
    const words = operands(command.args).filter(Boolean);
    const rawWords = operands(command.rawArgs).filter(Boolean);
    if (!words.length && basename(command.name) === "cd") {
      addDir({ index, scope: command.scope, inLoop: command.inLoop, dir: home });
      continue;
    }
    for (const base of bases) {
      for (const word of words) {
        if (pointsIntoState(word, base, home, state)) entered.push({ index, scope: command.scope, inLoop: command.inLoop });
        else if (word !== "-") addDir({ index, scope: command.scope, inLoop: command.inLoop, dir: located(word, base, home) });
      }
      for (const raw of rawWords) {
        const re = globToRegExp(raw, base, home);
        if (!re) continue;
        for (const target of dirTargets) {
          if (!re.test(target)) continue;
          if (insideState(target, home, state)) entered.push({ index, scope: command.scope, inLoop: command.inLoop });
          else addDir({ index, scope: command.scope, inLoop: command.inLoop, dir: target });
        }
      }
    }
  }
  if (commands.some((command, index) => writesLedger(command, shadowed) || basesFor(command, index).some((base) => writesLedgerAt(command, base, home, state, shadowed)))) return commandReason;
  if (pipelines.some((pipeline) => pipeline.some((command, index) => expandsLedgerCall(command) || remoteWritesLedger(pipeline, index)))) return commandReason;
  const cwdInState = insideState(cwd, home, state);
  const scopeInState = (command: Command, index: number) =>
    cwdInState || entered.some((entry) => (entry.index < index || (entry.inLoop && command.inLoop)) && within(command.scope, entry.scope));
  const commandInState = (command: Command, index: number) =>
    scopeInState(command, index) || (command.chdir !== undefined && basesFor(command, index).some((base) => pointsIntoState(command.chdir!, base, home, state)));
  if (commands.some((command, index) => (runsSomething(command, shadowed) && commandInState(command, index)) || (writesRelativeFile(command) && scopeInState(command, index)))) return commandReason;
  return commands.flatMap((command, index) => basesFor(command, index).map((base) => shellPatchRisk(command, base, home, state))).find(Boolean);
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

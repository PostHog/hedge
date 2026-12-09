import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { editPathField, expanded as expandHome, findActions, newResolveState, patchTargets, resolvedPath } from "../../base/lib/ledger-guard.ts";
import { commandsIn, type Command } from "../../base/lib/shell-words.ts";
import { withDirectories } from "./directories.ts";

type Env = Record<string, string | undefined>;

export const t3AuthReason = (person: string) => "Hedge blocked this command: `t3 auth` and `t3 pair` mint T3 sessions and pairing tokens, "
  + "and T3 counts a client session's answer as a person's answer. Agents may only list them, such as `t3 auth session list`. "
  + `Stop and ask ${person}.`;

export const t3WorkflowsReason = (person: string) => "Hedge blocked this call: T3 runs each file in its workflows folder as server code, "
  + `outside every Hedge hook, so only ${person} writes there. You may read the folder. Otherwise stop and ask ${person}.`;

const readers = new Set(["echo", "printf", "cat", "head", "tail", "grep", "wc", "diff", "stat", "ls", "readlink", "realpath", "jq", "du", "find", "cd", "pushd", "popd"]);
const isRead = ({ name, args, argExpands }: Command) => readers.has(basename(name))
  && !(basename(name) === "find" && args.some((arg, at) => findActions.test(arg) || argExpands[at]));

const t3Entry = /^(?:t3(?:@.*)?|bin\.mjs)$/;
const launchers = new Set(["npx", "bunx", "pnpx", "node", "bun", "deno", "xargs", "parallel"]);
const launcherValued = new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]);
const launcherVerbs = new Set(["run", "x", "exec"]);
const feeders = new Set(["xargs", "parallel"]);
const globalValued = new Set(["--base-dir", "--log-level", "--port", "--host", "--mode", "--dev-url", "--bootstrap-fd", "--tailscale-serve-port"]);
const authGroups = new Set(["session", "pairing", "connect-device"]);
const mintText = /\bt3\s+(?:pair\b|auth\s+(?:session|pairing|connect-device)\s+(?!list\b)\S)/;

function mints({ name, args, argExpands }: Command): boolean {
  const words = [name, ...args];
  const expands = [/[$`]/.test(name), ...argExpands];
  const after = (from: number) => words.map((_, at) => at).filter((at) => at > from && !words[at]!.startsWith("-") && !globalValued.has(words[at - 1]!));
  const positions = after(-1);
  const auth = positions.findIndex((at, index) => words[at] === "auth" && authGroups.has(words[positions[index + 1] ?? -1] ?? ""));
  const action = positions[auth + 2];
  if ((auth >= 0 && action !== undefined && words[action] !== "list") || words.includes("--wizard") || words[positions[1] ?? -1] === "pair") return true;
  const literal = words.findIndex((word) => t3Entry.test(basename(word)));
  const program = words.findIndex((word, at) => at > 0 && !word.startsWith("-") && !launcherValued.has(words[at - 1]!) && !launcherVerbs.has(word));
  const entry = literal >= 0 ? literal : expands[0] ? 0 : launchers.has(basename(name)) && expands[program] ? program : -1;
  if (entry < 0) return false;
  const [top, group, verb] = after(entry);
  if (top === undefined) return feeders.has(basename(name));
  if (expands[top] || words[top] === "pair") return true;
  return words[top] === "auth" && group !== undefined && (expands[group] || words[verb ?? -1] !== "list");
}

export function t3AuthRisk(command: string, person: string): string | undefined {
  const spelled = (each: Command) => basename(each.name) !== "grep" && [each.args.join(" "), ...each.args, each.stdin?.body ?? ""].some((text) => mintText.test(text));
  return commandsIn(command).some((each) => (!isRead(each) && mints(each)) || spelled(each)) ? t3AuthReason(person) : undefined;
}

const folderText = /\.t3\/+(?:\.\/+)*workflows\b/;
const t3Variable = /\$\{?T3CODE_(?:WORKFLOWS|HOME)|\bT3CODE_(?:WORKFLOWS|HOME)=/;
const globChars = /[*?[{$`]/;
const unknown = /[$`]/;

const inside = (folder: string, path: string) => {
  const rest = relative(folder, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};

function t3WorkflowFolders(home: string, env: Env): string[] {
  const configured = (value: string | undefined) => (value?.trim() ? resolve(home, expandHome(value.trim(), home)) : undefined);
  const listed = [join(home, ".t3/workflows"), join(configured(env.T3CODE_HOME) ?? join(home, ".t3"), "workflows"), configured(env.T3CODE_WORKFLOWS)];
  const state = newResolveState();
  return [...new Set(listed.filter((folder) => folder !== undefined).flatMap((folder) => [folder, resolvedPath(folder, state)]))];
}

const formsOf = (path: string) => [resolve(path), resolvedPath(path, newResolveState())];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function globSource(pattern: string): string {
  return pattern.replace(/\[[^\]]*\]|\{[^}]*\}|[*?]|[^*?[{]+|./g, (part) => part === "*" ? "[^/]*" : part === "?" || /^\[./.test(part) ? "."
    : /^\{./.test(part) ? `(?:${part.slice(1, -1).split(",").map(globSource).join("|")})` : escaped(part));
}

const segmentMatches = (pattern: string, segment: string) =>
  pattern === segment || new RegExp(`^${/^[*?[]/.test(pattern) ? "(?!\\.)" : ""}${globSource(pattern)}$`).test(segment);

function reaches(path: string[], folder: string[]): boolean {
  for (const [at, pattern] of path.slice(0, folder.length).entries()) {
    if (unknown.test(pattern) || (at === folder.length - 1 && globChars.test(pattern))) return true;
    if (!segmentMatches(pattern, folder[at]!)) return false;
  }
  return true;
}

function landsIn(word: string, directory: string | undefined, home: string, folders: string[]): boolean {
  const path = expandHome(word, home);
  if (!isAbsolute(path) && (directory === undefined || unknown.test(path.split("/")[0]!))) return false;
  return formsOf(isAbsolute(path) ? path : `${directory}/${path}`).some((form) =>
    folders.some((folder) => reaches(form === "/" ? [""] : form.split("/"), folder.split("/"))));
}

function writesFolder(command: Command, directory: string | undefined, home: string, folders: string[]): boolean {
  const read = isRead(command);
  const always = [...command.writes, ...command.rawPrefix];
  const patches = [...command.args, command.stdin?.body ?? ""].flatMap((text) => patchTargets(text) ?? []);
  const words = read ? always : [...always, command.name, ...command.args, ...patches];
  const texts = read ? always : [...words, command.stdin?.body ?? ""];
  if (texts.some((text) => folderText.test(text) || t3Variable.test(text) || folders.some((folder) => text.includes(folder)))) return true;
  return words.flatMap((word) => [word, ...word.slice(word.indexOf("=") + 1).split(":")]).some((word) => word !== "" && landsIn(word, directory, home, folders));
}

export function t3WorkflowsShellRisk(command: string, cwd: string, home: string, env: Env, person: string): string | undefined {
  const folders = t3WorkflowFolders(home, env);
  const physical = (word: string) => (isAbsolute(word) ? resolvedPath(word, newResolveState()) : word);
  const physicalMove = (each: Command) => ["cd", "pushd"].includes(basename(each.name)) && each.args.includes("-P");
  const commands = commandsIn(command).map((each) => ({ ...each,
    args: each.args.map((arg) => (physicalMove(each) ? physical(expandHome(arg, home)) : expandHome(arg, home))),
    chdir: each.chdir && physical(expandHome(each.chdir, home)) }));
  let entered = false;
  for (const [each, directory] of withDirectories(commands, cwd)) {
    const into = directory !== undefined && formsOf(directory).some((form) => folders.some((folder) => inside(folder, form) || form === dirname(folder)));
    entered ||= into || (isRead(each) && each.args.some((arg) => t3Variable.test(arg) || (/[$`]/.test(arg) && arg.includes(".t3"))));
    if ((entered && !isRead(each)) || writesFolder(each, directory, home, folders)) return t3WorkflowsReason(person);
  }
  return undefined;
}

export function t3WorkflowsEditRisk(tool: string, input: Record<string, unknown>, cwd: string, home: string, env: Env, person: string): string | undefined {
  const field = editPathField[tool];
  const paths = field ? [String(input[field] ?? "")] : patchTargets(String(input.command ?? "")) ?? [];
  const folders = t3WorkflowFolders(home, env);
  return paths.some((path) => path !== "" && (folderText.test(path) || landsIn(path, cwd, home, folders))) ? t3WorkflowsReason(person) : undefined;
}

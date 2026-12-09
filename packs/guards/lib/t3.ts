import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { editPathField, patchTargets, patchTools } from "../../base/lib/ledger-guard.ts";
import { commandsIn, type Command } from "../../base/lib/shell-words.ts";
import { withDirectories } from "./directories.ts";

export const t3AuthReason = (person: string) => "Hedge blocked this command: `t3 auth` and `t3 pair` mint T3 sessions and pairing tokens, "
  + "and T3 counts a client session's answer as a person's answer. Agents may only list them, such as `t3 auth session list`. "
  + `Stop and ask ${person}.`;

export const t3WorkflowsReason = (person: string) => "Hedge blocked this call: T3 runs each file in its workflows folder as server code, "
  + `outside every Hedge hook, so only ${person} writes there. You may read the folder. Otherwise stop and ask ${person}.`;

const t3Entry = /^(?:t3(?:@.*)?|bin\.mjs)$/;
const globalValued = new Set(["--base-dir", "--log-level"]);

function mints({ name, args, argExpands }: Command): boolean {
  const words = [name, ...args];
  const entry = words.findIndex((word) => t3Entry.test(basename(word)));
  if (entry < 0) return false;
  const expands = [false, ...argExpands];
  const positions = words.map((_, at) => at).filter((at) => at > entry && !words[at]!.startsWith("-") && !globalValued.has(words[at - 1]!));
  const [top, group, action] = positions;
  if (top === undefined) return false;
  if (expands[top] || words[top] === "pair") return true;
  return words[top] === "auth" && group !== undefined && (action === undefined || expands[action] || words[action] !== "list");
}

export function t3AuthRisk(command: string, person: string): string | undefined {
  return commandsIn(command).some(mints) ? t3AuthReason(person) : undefined;
}

const readers = new Set(["cat", "head", "tail", "less", "grep", "rg", "wc", "diff", "stat", "ls", "file", "readlink", "realpath", "jq", "du", "tree", "find", "cd", "pushd", "popd"]);
const findWrites = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;
const namesFolderText = /\.t3\/+(?:\.\/+)*workflows\b/;
const namesT3Variable = /T3CODE_(?:WORKFLOWS|HOME)/;
const globChars = /[*?[{$`]/;

function physical(path: string, hops = 0): string {
  try {
    return realpathSync.native(path);
  } catch {}
  try {
    const target = readlinkSync(path);
    if (hops < 40) return physical(resolve(dirname(path), target), hops + 1);
  } catch {}
  const parent = dirname(path);
  return parent === path ? path : join(physical(parent, hops), basename(path));
}

const atOrInside = (folder: string, path: string) => {
  const rest = relative(folder, path);
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
};

type Folders = { folders: string[]; homes: string[] };

export function t3WorkflowFolders(home: string, env: Record<string, string | undefined>): Folders {
  const t3Home = env.T3CODE_HOME?.trim() ? resolve(home, env.T3CODE_HOME) : join(home, ".t3");
  const listed = [join(home, ".t3/workflows"), join(t3Home, "workflows"), ...(env.T3CODE_WORKFLOWS?.trim() ? [resolve(home, env.T3CODE_WORKFLOWS)] : [])];
  const folders = [...new Set(listed.flatMap((folder) => [folder, physical(folder)]))];
  return { folders, homes: [...new Set(folders.map((folder) => dirname(folder)))] };
}

const expandHome = (word: string, home: string) => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);

function landsIn(word: string, directory: string | undefined, home: string, { folders, homes }: Folders): boolean {
  const expanded = expandHome(word, home);
  if (!isAbsolute(expanded) && directory === undefined) return false;
  const path = resolve(directory ?? "/", expanded);
  if (globChars.test(expanded)) {
    const literal = expanded.slice(0, expanded.search(globChars));
    const parent = resolve(directory ?? "/", literal.endsWith("/") ? literal : dirname(literal) || ".");
    return [parent, physical(parent)].some((form) => homes.includes(form) || folders.some((folder) => atOrInside(folder, form) || (/workflow/.test(expanded) && atOrInside(form, folder))));
  }
  return [path, physical(path)].some((form) => homes.includes(form) || folders.some((folder) => atOrInside(folder, form)));
}

const isRead = (command: Command) => readers.has(basename(command.name)) && command.writes.length === 0 && !command.wrappers?.includes("nohup")
  && !(basename(command.name) === "find" &&command.args.some((arg) => findWrites.test(arg)));

function shellPatchWords(command: Command): string[] {
  if (!patchTools.has(basename(command.name))) return [];
  return [...command.args, command.stdin?.body ?? ""].flatMap((text) => patchTargets(text) ?? []);
}

function writesFolder(command: Command, directory: string | undefined, home: string, folders: Folders): boolean {
  const read = isRead(command);
  const always = [...command.writes, ...command.rawPrefix];
  const words = read ? always : [...always, command.name, ...command.args, command.chdir ?? "", ...shellPatchWords(command)];
  const texts = read ? words : [...words, command.stdin?.body ?? ""];
  if (texts.some((text) => namesFolderText.test(text)) || [...always, ...command.args].some((word) => namesT3Variable.test(word))) return true;
  if (words.flatMap((word) => [word, word.slice(word.indexOf("=") + 1)]).some((word) => word !== "" && landsIn(word, directory, home, folders))) return true;
  return !read && directory !== undefined && folders.folders.some((folder) => atOrInside(folder, directory) || atOrInside(folder, physical(directory)));
}

export function t3WorkflowsShellRisk(command: string, cwd: string, home: string, folders: Folders, person: string): string | undefined {
  const expanded = commandsIn(command).map((each) => ({ ...each, args: each.args.map((arg) => expandHome(arg, home)), ...(each.chdir && { chdir: expandHome(each.chdir, home) }) }));
  for (const [each, directory] of withDirectories(expanded, cwd)) {
    if (writesFolder(each, directory, home, folders)) return t3WorkflowsReason(person);
  }
  return undefined;
}

export function t3WorkflowsEditRisk(tool: string, input: Record<string, unknown>, cwd: string, home: string, folders: Folders, person: string): string | undefined {
  const field = editPathField[tool];
  const patch = patchTools.has(tool) ? String(input.command ?? "") : "";
  const paths = field ? [String(input[field] ?? "")] : patchTargets(patch) ?? [];
  const named = namesFolderText.test(patch) || paths.some((path) => namesFolderText.test(path) || landsIn(path, cwd, home, folders));
  return named ? t3WorkflowsReason(person) : undefined;
}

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
const isRead = ({ name, args }: Command) => readers.has(basename(name)) && !(basename(name) === "find" && args.some((arg) => findActions.test(arg)));

const t3Entry = /^(?:t3(?:@.*)?|bin\.mjs)$/;
const launchers = new Set(["npx", "bunx", "pnpx", "node", "bun", "deno", "xargs"]);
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
  if (auth >= 0 && action !== undefined && words[action] !== "list") return true;
  const entry = t3Entry.test(basename(name)) || expands[0] ? 0 : launchers.has(basename(name)) ? words.findIndex((word, at) => at > 0 && (t3Entry.test(basename(word)) || expands[at])) : -1;
  if (entry < 0) return false;
  if (words.slice(entry).includes("--wizard")) return true;
  const [top, group, verb] = after(entry);
  if (top === undefined) return entry > 0;
  if (expands[top] || words[top] === "pair") return true;
  return words[top] === "auth" && group !== undefined && (expands[group] || words[verb ?? -1] !== "list");
}

export function t3AuthRisk(command: string, person: string): string | undefined {
  const spelled = (each: Command) => [...each.args, each.stdin?.body ?? ""].some((text) => mintText.test(text));
  return commandsIn(command).some((each) => !isRead(each) && (mints(each) || spelled(each))) ? t3AuthReason(person) : undefined;
}

const folderText = /\.t3\/workflows\b/;
const t3Variable = /\$\{?T3CODE_(?:WORKFLOWS|HOME)/;
const globChars = /[*?[{$`]/;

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

function landsIn(word: string, directory: string | undefined, home: string, folders: string[]): boolean {
  return word.split(":").filter(Boolean).some((part) => {
    const path = expandHome(part, home);
    if (!isAbsolute(path) && directory === undefined) return false;
    const cut = path.search(globChars);
    if (cut >= 0 && !path.slice(0, cut).includes("/")) return false;
    const literal = cut < 0 ? path : dirname(`${path.slice(0, cut)}x`);
    return formsOf(isAbsolute(literal) ? literal : `${directory}/${literal}`).some((form) => folders.some((folder) => inside(folder, form) || inside(form, folder)));
  });
}

function writesFolder(command: Command, directory: string | undefined, home: string, folders: string[]): boolean {
  const read = isRead(command);
  const always = [...command.writes, ...command.rawPrefix];
  const patches = [...command.args, command.stdin?.body ?? ""].flatMap((text) => patchTargets(text) ?? []);
  const words = read ? always : [...always, command.name, ...command.args, ...patches];
  const texts = read ? always : [...words, command.stdin?.body ?? ""];
  if (texts.some((text) => folderText.test(text) || t3Variable.test(text) || folders.some((folder) => text.includes(folder)))) return true;
  return words.flatMap((word) => [word, word.slice(word.indexOf("=") + 1)]).some((word) => landsIn(word, directory, home, folders));
}

export function t3WorkflowsShellRisk(command: string, cwd: string, home: string, env: Env, person: string): string | undefined {
  const folders = t3WorkflowFolders(home, env);
  const commands = commandsIn(command).map((each) => ({ ...each, args: each.args.map((arg) => expandHome(arg, home)) }));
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
  return paths.some((path) => folderText.test(path) || landsIn(path, cwd, home, folders)) ? t3WorkflowsReason(person) : undefined;
}

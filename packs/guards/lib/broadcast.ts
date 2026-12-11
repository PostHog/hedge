import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { commandsIn, shellCommand, shellTools, type Command, type Scope } from "../../base/lib/shell-words.ts";
import type { ToolCall } from "../hooks/guards.ts";

export type Target = { repository: string; pr: number };
export type Broadcast = { kind: "none" } | { kind: "targets"; targets: Target[] } | { kind: "unclear"; why: string };

export const broadcastChoice = "Broadcast it";
export const keepQuietChoice = "Don't broadcast (Recommended)";
export const broadcastQuestion = ({ repository, pr }: Target) => `Broadcast [${repository}#${pr}](https://github.com/${repository}/pull/${pr}) to people for approval now?`;

const flag = /allow[-_]broadcast/i;
const readableBytes = 1 << 20;
const repositoryName = /^[\w.-]+\/[\w.-]+$/;
const pullUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)\/?(?:[#?].*)?$/;
const commentPath = /^\/?repos\/([\w.-]+\/[\w.-]+)\/(?:issues|pulls)\/(\d+)\/(?:comments|reviews)\/?$/;
const execCall = /^\s*call\s+(?:--\S+\s+)*(\S+)\s+(\{[\s\S]*\})\s*$/;
const stampTool = /approvals?-runs-create$/;
const ghValued = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "-f", "--raw-field", "--field", "-X", "--method", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname"]);
const curlData = new Set(["-d", "--data", "--data-binary", "--data-ascii", "--data-raw", "--data-urlencode", "--json"]);
const curlValued = new Set(["-H", "--header", "-X", "--request", "-o", "--output", "-u", "--user", "-A", "--user-agent", "-e", "--referer", "--url"]);
const curlForms = new Set(["-F", "--form"]);
const uploads = new Set(["-T", "--upload-file", "--post-file", "--body-file"]);
const senders = new Set(["gh", "curl", "wget"]);
const sendsMaybe = /(?<![\w.-])(?:gh|curl|wget)(?![\w.-])/;

const none: Broadcast = { kind: "none" };
const unclear = (why: string): Broadcast => ({ kind: "unclear", why });
const expandHome = (path: string) => path.replace(/^~(?=$|\/)/, homedir());

function pullOf(repository: unknown, pr: unknown): Target | undefined {
  const number = typeof pr === "string" && /^\d+$/.test(pr) ? Number(pr) : pr;
  return typeof repository === "string" && repositoryName.test(repository) && typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? { repository, pr: number } : undefined;
}

function mcpBroadcast(tool: string, input: Record<string, unknown>): Broadcast {
  const exec = typeof input.command === "string" ? execCall.exec(input.command) : null;
  let request: unknown = input;
  if (exec) try { request = JSON.parse(exec[2]!); } catch { request = undefined; }
  if (!flag.test(JSON.stringify(input)) && !flag.test(JSON.stringify(request ?? null))) return none;
  if (!stampTool.test(exec ? exec[1]! : tool) || typeof request !== "object" || request === null) return unclear("it is not a stamp request the guard can read");
  const fields = request as Record<string, unknown>;
  if (Object.keys(fields).some((key) => flag.test(key) && key !== "allow_broadcast")) return unclear("it spells the option's field in another way");
  if (fields.allow_broadcast === undefined || fields.allow_broadcast === false) return none;
  const target = pullOf(fields.repository, fields.pr_number);
  return target ? { kind: "targets", targets: [target] } : unclear("its repository or pr_number is missing or not plain");
}

type Gh = { positional: string[]; values: Map<string, string[]> };

function parseGh(args: string[]): Gh {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const add = (name: string, value: string) => values.set(name, [...(values.get(name) ?? []), value]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const long = /^(--[^=]+)=(.*)$/s.exec(arg);
    if (long) add(long[1]!, long[2]!);
    else if (ghValued.has(arg)) add(arg, args[++index] ?? "");
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  return { positional, values };
}

const commentsOn = (group?: string, action?: string) => (group === "pr" && (action === "comment" || action === "review")) || (group === "issue" && action === "comment");

function postsText(command: Command): boolean {
  if (basename(command.name) !== "gh") return true;
  const [group, action] = parseGh(command.args).positional;
  return group === "api" || commentsOn(group, action);
}

function ghTarget(args: string[]): Target | undefined {
  const { positional: [group, action, operand], values } = parseGh(args);
  if (group === "api") {
    const path = action ? commentPath.exec(action) : null;
    return path ? pullOf(path[1], path[2]) : undefined;
  }
  if (!commentsOn(group, action) || !operand) return undefined;
  const url = pullUrl.exec(operand);
  if (url) return pullOf(url[1], url[2]);
  const repositories = [...values.get("-R") ?? [], ...values.get("--repo") ?? []];
  return repositories.length === 1 ? pullOf(repositories[0], operand) : undefined;
}

const optionOf = (arg: string): [string, string | undefined] =>
  arg.startsWith("--") ? [arg.split("=")[0]!, arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : undefined] : /^-\w./s.test(arg) ? [arg.slice(0, 2), arg.slice(2)] : [arg, undefined];

function ghPayloadFiles(args: string[]): string[] {
  const api = parseGh(args).positional[0] === "api";
  const files: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const [option, inline] = optionOf(args[index]!);
    const value = () => inline ?? args[++index] ?? "";
    if (api && (option === "-F" || option === "--field")) { const field = /^[^=]*=@(.*)$/s.exec(value()); if (field) files.push(field[1]!); }
    else if (option === "--input" || (!api && (option === "-F" || option === "--body-file"))) files.push(value());
    else if (ghValued.has(option)) value();
  }
  return files;
}

function curlPayloadFiles(args: string[], valued: Set<string>): string[] {
  const files: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const [option, inline] = optionOf(args[index]!);
    const value = () => inline ?? args[++index] ?? "";
    if (curlData.has(option!)) { const data = value(); if (data.startsWith("@")) files.push(data.slice(1)); }
    else if (curlForms.has(option!)) { const form = /^[^=]*=[@<]([^;]*)/s.exec(value()); if (form) files.push(form[1]!); }
    else if (uploads.has(option!)) files.push(value());
    else if (valued.has(option)) value();
  }
  return files;
}

const redirectedFrom = (command: Command) => command.redirects.flatMap((redirect, index) => /^\d*<(?![<>&])/.test(redirect) ? [command.redirectTargets[index]!] : []);

function payloadFiles(command: Command): string[] {
  const named = basename(command.name) === "gh" ? ghPayloadFiles(command.args) : curlPayloadFiles(command.args, basename(command.name) === "curl" ? curlValued : new Set());
  return [...named.filter((file) => file !== "-"), ...redirectedFrom(command)];
}

function readPayload(file: string, dir: string): string | undefined {
  try {
    const path = resolve(dir, file);
    const stat = statSync(path);
    return stat.isFile() && stat.size <= readableBytes ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function directories(commands: Command[], cwd: string): { dirs: string[]; visited: Set<string> } {
  const dirs = new Map<Scope, string>();
  const visited = new Set([cwd]);
  const pushed = new Map<Scope, string[]>();
  const dirOf = (scope: Scope): string => dirs.get(scope) ?? resolve(scope.parent ? dirOf(scope.parent) : cwd, scope.chdir ?? ".");
  const all = commands.map((command) => {
    const here = resolve(dirOf(command.scope), command.chdir ?? ".");
    const name = basename(command.name);
    const target = () => { const dir = resolve(here, expandHome(command.args.find((arg) => !arg.startsWith("-")) ?? "~")); visited.add(dir); return dir; };
    visited.add(here);
    if (name === "cd") dirs.set(command.scope, target());
    if (name === "pushd") pushed.set(command.scope, [...pushed.get(command.scope) ?? [], here]), dirs.set(command.scope, target());
    if (name === "popd") dirs.set(command.scope, pushed.get(command.scope)?.pop() ?? here);
    return here;
  });
  return { dirs: all, visited };
}

const fileNames = (word: string) => [word, expandHome(word), word.slice(word.indexOf("=") + 1), word.slice(2)].flatMap((name) => [name, name.replace(/^[@<]/, ""), name.replace(/^[@<]/, "").split(";")[0]!]);

function shellBroadcast(program: string, cwd: string): Broadcast {
  let commands: Command[];
  try { commands = commandsIn(program); }
  catch { return flag.test(program) || sendsMaybe.test(program) ? unclear("the guard cannot read the command") : none; }
  const { dirs, visited } = directories(commands, cwd);
  const sending = commands.flatMap((command, index) => senders.has(basename(command.name)) ? [{ command, dir: dirs[index]! }] : []);
  const unread = sending.flatMap(({ command, dir }) => postsText(command) ? payloadFiles(command).filter((file) => readPayload(expandHome(file), dir) === undefined) : [])[0];
  const named = sending.length ? new Set(commands.flatMap((command) => [...command.args, ...redirectedFrom(command)]).flatMap(fileNames).filter(Boolean)) : new Set<string>();
  const scanned = [...named].flatMap((name) => [...visited].flatMap((dir) => readPayload(name, dir) ?? []));
  const words = [program, ...commands.flatMap((command) => [command.name, ...command.args]), ...scanned];
  if (unread !== undefined) return unclear(`it sends the file ${unread}, which the guard cannot read`);
  if (!flag.test(words.join("\n"))) return none;
  const targets = sending.map(({ command }) => basename(command.name) === "gh" ? ghTarget(command.args) : undefined);
  return targets.length && targets.every((target) => target !== undefined) ? { kind: "targets", targets: targets as Target[] } : unclear("not every command in it names one pull request the guard can read");
}

export function broadcastIn(call: ToolCall): Broadcast {
  const tool = call.tool_name ?? "";
  if (shellTools.has(tool)) return shellBroadcast(shellCommand(call.tool_input), call.cwd ?? "/");
  if (tool.startsWith("mcp__")) return mcpBroadcast(tool, call.tool_input ?? {});
  return none;
}

const rule = (person: string) => `A broadcast pages teammates, so it goes out only on ${person}'s yes for that pull request on a question card in this thread, in every mode, mode full included. No mode, grant, or lane prompt counts.`;

export const unclearReason = (person: string, why: string) => `Hedge blocked this call: it may ask the approval bot to broadcast a pull request to people for approval, and ${why}, so the broadcast gate cannot tell which pull request it would page people for. ${rule(person)} `
  + "Send a broadcast as a call of its own: the MCP stamp request with its repository and pr_number, or one gh pr comment with the pull request number, --repo owner/repo, and the body inline. "
  + "When the call only writes about the option, such as a pull request description, write it without the option's name, and run gh, curl or wget in a command of its own, apart from commands that name files holding the option's name.";

export const cardReason = (person: string, target: Target, why: string) => `Hedge blocked this call: it asks the approval bot to broadcast ${target.repository}#${target.pr} to people for approval, and ${why}. ${rule(person)} `
  + `Ask only for a critical, time-sensitive pull request that needs a person's approval now: ask ${person} with your question tool one single-select question, exactly "${broadcastQuestion(target)}", `
  + `with exactly the options "${keepQuietChoice}" first and "${broadcastChoice}", and no custom answer. Call again only after they choose "${broadcastChoice}". A yes counts for 24 hours, and their latest answer to that question wins.`;

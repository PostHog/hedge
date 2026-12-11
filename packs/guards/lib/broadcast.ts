import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { commandsIn, shellCommand, shellTools } from "../../base/lib/shell-words.ts";
import type { ThreadWord } from "../../base/lib/t3/index.ts";

export type ToolCall = { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };

export const broadcastChoice = "Broadcast it";
export const keepQuietChoice = "Don't broadcast";
export const broadcastQuestion = (repository: string, pr: number) => `Broadcast [${repository}#${pr}](https://github.com/${repository}/pull/${pr}) to people for approval now?`;

const flag = /allow[-_]broadcast/gi;
const turnedOff = /^allow[-_]broadcast\W{0,6}false\b/i;
const questionShape = /^Broadcast \[([^\s\]#]+\/[^\s\]#]+)#(\d+)\]\(https:\/\/github\.com\/([^\s)]+)\/pull\/(\d+)\) to people for approval now\?/;
const senders = new Set(["gh", "curl", "wget", "http", "xh"]);
const readableBytes = 1 << 20;

export const asksBroadcast = (text: string) => [...text.matchAll(flag)].some((match) => !turnedOff.test(text.slice(match.index)));

function namedFile(word: string, cwd: string): string | undefined {
  for (const candidate of new Set([word, word.replace(/^@/, ""), word.replace(/^[^=]*=@?/, "")])) {
    const path = resolve(cwd, candidate);
    if (candidate && existsSync(path) && statSync(path).isFile() && statSync(path).size <= readableBytes) return readFileSync(path, "utf8");
  }
  return undefined;
}

function parsed(program: string) {
  try { return commandsIn(program); }
  catch { return []; }
}

function shellText(program: string, cwd: string): string {
  const commands = parsed(program);
  if (!commands.some((command) => senders.has(basename(command.name)))) return program;
  const files = commands.flatMap((command) => command.args.flatMap((word) => namedFile(word, cwd) ?? []));
  return [program, ...files].join("\n");
}

export function callText(call: ToolCall): string {
  const tool = call.tool_name ?? "";
  if (shellTools.has(tool)) return shellText(shellCommand(call.tool_input), call.cwd ?? "/");
  if (tool.startsWith("mcp__")) return JSON.stringify(call.tool_input ?? {});
  return "";
}

type Approval = { repository: string; pr: number; yes: boolean; at: number };

function approvalOf(word: ThreadWord): Approval | undefined {
  const shape = word.source === "question" ? questionShape.exec(word.answered) : null;
  if (!shape || shape[1].toLowerCase() !== shape[3].toLowerCase() || shape[2] !== shape[4]) return undefined;
  const choice = word.text.trim().replace(/\s*\(Recommended\)$/i, "").toLowerCase();
  return { repository: shape[1].toLowerCase(), pr: Number(shape[2]), yes: choice === broadcastChoice.toLowerCase(), at: Date.parse(word.at) || 0 };
}

export function approvedIn(words: ThreadWord[]): Approval[] {
  const latest = new Map<string, Approval>();
  for (const approval of words.flatMap((word) => approvalOf(word) ?? [])) {
    const key = `${approval.repository}#${approval.pr}`;
    if ((latest.get(key)?.at ?? -1) <= approval.at) latest.set(key, approval);
  }
  return [...latest.values()].filter((approval) => approval.yes);
}

export const namesPull = (text: string, { repository, pr }: Approval) =>
  text.toLowerCase().includes(repository) && new RegExp(`(?<![\\w.])${pr}(?!\\w)`).test(text);

export const broadcastReason = (person: string, why: string) => `Hedge blocked this call: it asks the approval bot to broadcast a pull request to people for approval (the allow-broadcast option), and ${why}. `
  + `A broadcast pages teammates, so it goes out only on ${person}'s yes for that pull request in this thread, in every mode, mode full included. No mode, grant, or lane prompt counts. `
  + `Ask only for a critical, time-sensitive pull request that needs a person's approval now: ask ${person} with your question tool, with exactly the question "Broadcast [<owner/repo>#<n>](https://github.com/<owner/repo>/pull/<n>) to people for approval now?", `
  + `and the options "${keepQuietChoice} (Recommended)" and "${broadcastChoice}". Call again only after they choose "${broadcastChoice}", and name the repository as owner/repo and the pull request number in the call. `
  + "When this call only writes about the option, such as a pull request description, write it without the option's name.";

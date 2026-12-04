import { quiet, runHook, type Hook } from "../../base/lib/hook.ts";
import { recordSession, sessionPlace, type SessionRow } from "../../base/lib/cost-log.ts";

type Input = { hook_event_name?: unknown; session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_input?: { skill?: unknown; cmd?: unknown; command?: unknown } };
type Env = Record<string, string | undefined>;

const skillName = /^[A-Za-z0-9._:-]{1,100}$/;
const codexShells = new Set(["Bash", "exec_command", "shell", "shell_command", "local_shell"]);

const readers = new Set(["cat", "sed", "head", "nl", "less", "bat"]);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const installedSkill = (home: string) => new RegExp(`(?:^|\\s|["'])(?:${escaped(home)}|~|\\$HOME)/\\.(?:agents|codex)/skills/(?:\\.system/)?([A-Za-z0-9._-]{1,100})/SKILL\\.md(?=$|\\s|["'])`, "g");

function shellText(input: Input["tool_input"]): string {
  const command = input?.cmd ?? input?.command;
  return typeof command === "string" ? command : Array.isArray(command) && typeof command.at(-1) === "string" ? command.at(-1) : "";
}

function skillReads(text: string, home: string): string[] {
  const reads = text.split(/&&|\|\||[;|\n]/).map((part) => part.trim()).filter((part) => readers.has(part.split(/\s+/)[0]!) && !/\s-i/.test(part));
  return reads.flatMap((part) => [...part.matchAll(installedSkill(home))].map((match) => match[1]!));
}

function skillsOf(provider: string, input: Input, home: string): string[] {
  if (provider === "claude") return input.tool_name === "Skill" && typeof input.tool_input?.skill === "string" && skillName.test(input.tool_input.skill) ? [input.tool_input.skill] : [];
  if (!codexShells.has(String(input.tool_name))) return [];
  return [...new Set(skillReads(shellText(input.tool_input), home))];
}

function rowsOf(provider: string, input: Input, env: Env, home: string, at: number): SessionRow[] {
  if (typeof input.session_id !== "string" || !input.session_id) return [];
  const skills = input.hook_event_name === "PostToolUse" ? skillsOf(provider, input, home) : [];
  const starts = input.hook_event_name === "SessionStart" || input.hook_event_name === "UserPromptSubmit";
  if (!starts && !skills.length) return [];
  const row = { at, provider, session: input.session_id, ...sessionPlace(typeof input.cwd === "string" ? input.cwd : undefined, env) };
  if (input.hook_event_name === "SessionStart") return [row];
  if (input.hook_event_name === "UserPromptSubmit") return [{ ...row, prompt: true }];
  return skills.map((skill) => ({ ...row, skill }));
}

export const costSessionHook = (env: Env = process.env, now: () => number = Date.now): Hook => async (provider, readInput, home) => {
  if (provider !== "claude" && provider !== "codex") return quiet;
  try {
    for (const row of rowsOf(provider, JSON.parse(await readInput()) as Input, env, home, now())) recordSession(home, env, row);
  } catch {}
  return quiet;
};

export const hedgeHook = costSessionHook();

if (import.meta.main) await runHook(hedgeHook);

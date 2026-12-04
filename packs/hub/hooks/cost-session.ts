import { quiet, runHook, type Hook } from "../../base/lib/hook.ts";
import { recordSession, sessionPlace, type SessionRow } from "../../base/lib/cost-log.ts";

type Input = { hook_event_name?: unknown; session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_input?: { skill?: unknown } };
type Env = Record<string, string | undefined>;

const skillName = /^[A-Za-z0-9._:-]{1,100}$/;
const skillFile = /skills\/([A-Za-z0-9._-]{1,100})\/SKILL\.md/g;
const codexShells = new Set(["Bash", "exec_command", "shell", "shell_command", "local_shell"]);

function skillOf(provider: string, input: Input): string | undefined {
  if (provider === "claude") return input.tool_name === "Skill" && typeof input.tool_input?.skill === "string" && skillName.test(input.tool_input.skill) ? input.tool_input.skill : undefined;
  return codexShells.has(String(input.tool_name)) ? [...JSON.stringify(input.tool_input ?? null).matchAll(skillFile)].at(-1)?.[1] : undefined;
}

function rowOf(provider: string, input: Input, env: Env, at: number): SessionRow | undefined {
  if (typeof input.session_id !== "string" || !input.session_id) return undefined;
  const row = { at, provider, session: input.session_id };
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  if (input.hook_event_name === "SessionStart") return { ...row, ...sessionPlace(cwd, env) };
  if (input.hook_event_name === "UserPromptSubmit") return { ...row, ...sessionPlace(cwd, env), prompt: true };
  const skill = input.hook_event_name === "PostToolUse" ? skillOf(provider, input) : undefined;
  return skill ? { ...row, skill } : undefined;
}

export const costSessionHook = (env: Env = process.env, now: () => number = Date.now): Hook => async (provider, readInput, home) => {
  if (provider !== "claude" && provider !== "codex") return quiet;
  try {
    const row = rowOf(provider, JSON.parse(await readInput()) as Input, env, now());
    if (row) recordSession(home, env, row);
  } catch {}
  return quiet;
};

export const hedgeHook = costSessionHook();

if (import.meta.main) await runHook(hedgeHook);

import { quiet, runHook, type Hook } from "../../base/lib/hook.ts";
import { recordSession, sessionPlace, type SessionRow } from "../../base/lib/cost-log.ts";

type Input = { hook_event_name?: unknown; session_id?: unknown; cwd?: unknown; tool_name?: unknown; tool_input?: { skill?: unknown } };
type Env = Record<string, string | undefined>;

const skillName = /^[A-Za-z0-9._:-]{1,100}$/;

function skillsOf(provider: string, input: Input): string[] {
  return provider === "claude" && input.tool_name === "Skill" && typeof input.tool_input?.skill === "string" && skillName.test(input.tool_input.skill) ? [input.tool_input.skill] : [];
}

function rowsOf(provider: string, input: Input, env: Env, at: number): SessionRow[] {
  if (typeof input.session_id !== "string" || !input.session_id) return [];
  const skills = input.hook_event_name === "PostToolUse" ? skillsOf(provider, input) : [];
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
    for (const row of rowsOf(provider, JSON.parse(await readInput()) as Input, env, now())) recordSession(home, env, row);
  } catch {}
  return quiet;
};

export const hedgeHook = costSessionHook();

if (import.meta.main) await runHook(hedgeHook);

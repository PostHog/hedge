import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Hook, printing, quiet } from "../../base/lib/hook.ts";

export type Provider = "claude" | "codex";
export type HookInput = { session_id?: string; agent_id?: string; cwd?: string; source?: string; tool_name?: string; tool_input?: unknown };
export type Shown = { at: string; event: "memoryShown"; session: string; agent?: string; via: "index" | "guide"; note: string };

export const memoryRoot = (home: string) => join(home, ".agents/memory");
export const stateDir = (home: string) => join(home, ".local/state/hedge/memory");
export const indexLimit = 16_000;
export const repoIndexPath = (repo: string) => `projects/${repo}/INDEX.md`;

const shownFile = (home: string, session: string) => join(stateDir(home), "shown", `${session.replace(/[^\w-]/g, "")}.jsonl`);

async function gitOutput(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 ? text.trim() : "";
}

export async function repoOf(cwd: string): Promise<string | undefined> {
  if (!existsSync(cwd)) return undefined;
  const origin = await gitOutput(cwd, ["remote", "get-url", "origin"]);
  if (origin) return origin.replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() || undefined;
  const common = await gitOutput(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common ? basename(dirname(common)) : undefined;
}

export function logShown(home: string, shown: Omit<Shown, "at" | "event">) {
  mkdirSync(join(stateDir(home), "shown"), { recursive: true, mode: 0o700 });
  appendFileSync(shownFile(home, shown.session), `${JSON.stringify({ at: new Date().toISOString(), event: "memoryShown", ...shown })}\n`, { mode: 0o600 });
}

export function indexesShown(home: string, session: string): string[] | undefined {
  let text = "";
  try {
    text = readFileSync(shownFile(home, session), "utf8");
  } catch {
    return undefined;
  }
  const notes = text.split("\n").flatMap((line) => {
    try {
      const shown = JSON.parse(line) as Partial<Shown>;
      return shown.event === "memoryShown" && shown.via === "index" && typeof shown.note === "string" ? [shown.note] : [];
    } catch {
      return [];
    }
  });
  return notes.length ? [...new Set(notes)] : undefined;
}

const shownKeepDays = 30;

export function forgetOldShown(home: string, now = Date.now()) {
  const dir = join(stateDir(home), "shown");
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir)) if (now - statSync(join(dir, file)).mtimeMs > shownKeepDays * 24 * 3600 * 1000) rmSync(join(dir, file), { force: true });
}

export function clip(text: string, limit: number) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[… open the file for the rest]`;
}

export function contextHook(event: string, answer: (input: HookInput, provider: Provider, home: string) => Promise<string | undefined>): Hook {
  return async (provider, readInput, home) => {
    if (provider !== "claude" && provider !== "codex") return quiet;
    try {
      const context = await answer(JSON.parse(await readInput()) as HookInput, provider, home);
      return printing(context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : undefined);
    } catch {
      return quiet;
    }
  };
}

import { homedir } from "node:os";

export type HookResult = { code: number; stdout: string; stderr: string };
export type ReadInput = () => Promise<string>;
export type Hook = (provider: string, readInput: ReadInput, home: string) => HookResult | Promise<HookResult>;

export const t3CodexHook = (provider: string) => provider === "codex" && Bun.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === "T3 Code" && !Bun.env.T3CODE_THREAD_ID;

const newSessions = new Set(["startup", "clear", "fork"]);
export const startsNewSession = (source: unknown, env: Record<string, string | undefined>) => env.HEDGE_HEADLESS !== "1" && typeof source === "string" && newSessions.has(source);

export const quiet: HookResult = { code: 0, stdout: "", stderr: "" };
export const printing = (answer: object | undefined): HookResult => (answer ? { ...quiet, stdout: `${JSON.stringify(answer)}\n` } : quiet);
export const blocking = (reason: string | undefined): HookResult => (reason ? { code: 2, stdout: "", stderr: `${reason}\n` } : quiet);

export async function runHook(hook: Hook, { exitOnAnswer = false } = {}) {
  const result = await hook(process.argv[2] ?? "", () => Bun.stdin.text(), process.env.HOME ?? homedir());
  if (!exitOnAnswer) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.code;
    return;
  }
  await Bun.write(Bun.stdout, result.stdout);
  await Bun.write(Bun.stderr, result.stderr);
  process.exit(result.code);
}

export function contextHook<Input>(event: string, answer: (input: Input, provider: "claude" | "codex", home: string) => Promise<string | undefined>): Hook {
  return async (provider, readInput, home) => {
    if (provider !== "claude" && provider !== "codex") return quiet;
    try {
      const context = await answer(JSON.parse(await readInput()) as Input, provider, home);
      return printing(context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : undefined);
    } catch {
      return quiet;
    }
  };
}

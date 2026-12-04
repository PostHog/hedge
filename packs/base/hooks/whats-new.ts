import { printing, quiet, runHook, type Hook } from "../lib/hook.ts";
import { takeWhatsNew } from "../../../src/whats-new.ts";

const laterTurnsOfOneSession = new Set(["resume", "compact"]);

export const hedgeHook: Hook = async (provider, readInput, home) => {
  if (provider !== "claude" && provider !== "codex") return quiet;
  try {
    const { source } = JSON.parse(await readInput()) as { source?: string };
    if (laterTurnsOfOneSession.has(source ?? "")) return quiet;
    const context = await takeWhatsNew(home);
    return printing(context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : undefined);
  } catch {
    return quiet;
  }
};

if (import.meta.main) await runHook(hedgeHook);

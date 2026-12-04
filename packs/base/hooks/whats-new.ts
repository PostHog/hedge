import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { printing, quiet, runHook, type Hook } from "../lib/hook.ts";
import { takeWhatsNew } from "../../../src/whats-new.ts";

const laterStartsOfOneSession = new Set(["resume", "compact"]);

export const whatsNewHook =
  (engineDir: string): Hook =>
  async (provider, readInput, home) => {
    if (provider !== "claude" && provider !== "codex") return quiet;
    try {
      const { source } = JSON.parse(await readInput()) as { source?: string };
      if (laterStartsOfOneSession.has(source ?? "")) return quiet;
      const context = await takeWhatsNew(home, engineDir);
      return printing(context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : undefined);
    } catch {
      return quiet;
    }
  };

export const hedgeHook = whatsNewHook(resolve(realpathSync(import.meta.dir), "../../.."));

if (import.meta.main) await runHook(hedgeHook);

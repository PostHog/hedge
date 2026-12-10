import { contextHook, runHook } from "../lib/hook.ts";
import { takeShareUsageAsk } from "../../../src/usage/ask.ts";

const newSessions = new Set(["startup", "clear", "fork"]);

export const shareUsageHook = (env: Record<string, string | undefined> = process.env, now = () => new Date()) =>
  contextHook<{ source?: unknown }>("SessionStart", async ({ source }, _provider, home) => {
    if (env.HEDGE_HEADLESS === "1" || typeof source !== "string" || !newSessions.has(source)) return undefined;
    return await takeShareUsageAsk(home, env, process.platform, now());
  });

if (import.meta.main) await runHook(shareUsageHook());

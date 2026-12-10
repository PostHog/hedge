import { contextHook, runHook, startsNewSession } from "../lib/hook.ts";
import { takeShareUsageAsk } from "../../../src/usage/ask.ts";

export const shareUsageHook = (env: Record<string, string | undefined> = process.env) =>
  contextHook<{ source?: unknown }>("SessionStart", async ({ source }, _provider, home) => {
    if (!startsNewSession(source, env)) return undefined;
    return await takeShareUsageAsk(home, env, process.platform, new Date());
  });

if (import.meta.main) await runHook(shareUsageHook());

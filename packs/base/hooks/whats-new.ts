import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { contextHook, runHook } from "../lib/hook.ts";
import { takeWhatsNew } from "../../../src/whats-new.ts";

const newSessions = new Set(["startup", "clear", "fork"]);

export const whatsNewHook = (engineDir: string, env: Record<string, string | undefined> = process.env) =>
  contextHook<{ source?: unknown }>("SessionStart", async ({ source }, _provider, home) => {
    if (env.HEDGE_HEADLESS === "1" || typeof source !== "string" || !newSessions.has(source)) return undefined;
    return await takeWhatsNew(home, engineDir);
  });

export const hedgeHook = whatsNewHook(resolve(realpathSync(import.meta.dir), "../../.."));

if (import.meta.main) await runHook(hedgeHook);

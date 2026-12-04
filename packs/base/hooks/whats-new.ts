import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { contextHook, runHook } from "../lib/hook.ts";
import { takeWhatsNew } from "../../../src/whats-new.ts";

const laterStartsOfOneSession = new Set(["resume", "compact"]);

export const whatsNewHook = (engineDir: string, env: Record<string, string | undefined> = process.env) =>
  contextHook<{ source?: string }>("SessionStart", async ({ source }, _provider, home) => {
    if (env.HEDGE_HEADLESS === "1" || laterStartsOfOneSession.has(source ?? "")) return undefined;
    return await takeWhatsNew(home, engineDir);
  });

export const hedgeHook = whatsNewHook(resolve(realpathSync(import.meta.dir), "../../.."));

if (import.meta.main) await runHook(hedgeHook);

import { expect, test } from "bun:test";
import { join } from "node:path";
import { dropInherited } from "./inherited-env.ts";

test("drops the Hedge, Fleet and Claude config variables a test would inherit, and keeps the rest", () => {
  const env: Record<string, string | undefined> = { HEDGE_SETTINGS: "/real", FLEET_PROFILE_DIR: "/real", CLAUDE_CONFIG_DIR: "/real", HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" };
  dropInherited(env);
  expect(env).toEqual({ HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" });
});

test("the test preload drops them before any test code runs", () => {
  const seen = Bun.spawnSync([process.execPath, "--preload", join(import.meta.dir, "preload.ts"), "-e", "console.log(Object.keys(process.env).filter((name) => /HEDGE|FLEET|CLAUDE/.test(name)).join())"], {
    env: { PATH: process.env.PATH, HEDGE_SETTINGS: "/real", FLEET_PROFILE_DIR: "/real", CLAUDE_CONFIG_DIR: "/real", HEDGEHOG: "kept" },
  });
  expect(seen.stdout.toString().trim()).toBe("HEDGEHOG");
});

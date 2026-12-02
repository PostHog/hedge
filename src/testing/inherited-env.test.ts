import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "./git.ts";
import { dropInherited } from "./inherited-env.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("drops the Hedge, Fleet and Claude config variables a test would inherit, and keeps the rest", () => {
  const env: Record<string, string | undefined> = { HEDGE_SETTINGS: "/real", FLEET_PROFILE_DIR: "/real", CLAUDE_CONFIG_DIR: "/real", HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" };
  dropInherited(env);
  expect(env).toEqual({ HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" });
});

test("bun test, run from the repository root, drops them before any test code runs", () => {
  const probe = join(temp.make("probe-"), "probe.test.ts");
  writeFileSync(probe, `import { test } from "bun:test";\ntest("probe", () => console.log("seen:" + Object.keys(process.env).filter((name) => /HEDGE|FLEET|CLAUDE/.test(name)).join()));\n`);
  const run = Bun.spawnSync([process.execPath, "test", probe], {
    cwd: join(import.meta.dir, "../.."),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, HEDGE_SETTINGS: "/real", FLEET_PROFILE_DIR: "/real", CLAUDE_CONFIG_DIR: "/real", HEDGEHOG: "kept" },
  });
  expect(`${run.stdout}${run.stderr}`).toContain("seen:HEDGEHOG\n");
});

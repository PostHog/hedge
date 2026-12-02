import { expect, test } from "bun:test";
import { dropInherited } from "./inherited-env.ts";

const inherited = (env: Record<string, string | undefined>) => Object.keys(env).filter((name) => /^(HEDGE_|FLEET_)/.test(name) || name === "CLAUDE_CONFIG_DIR");

test("drops the Hedge, Fleet and Claude config variables a test would inherit, and keeps the rest", () => {
  const env: Record<string, string | undefined> = { HEDGE_SETTINGS: "/real", FLEET_PROFILE_DIR: "/real", CLAUDE_CONFIG_DIR: "/real", HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" };
  dropInherited(env);
  expect(env).toEqual({ HEDGEHOG: "kept", HOME: "/home", PATH: "/bin" });
});

test("the test preload runs every test without them", () => {
  expect(inherited(process.env)).toEqual([]);
});

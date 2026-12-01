import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { fakeMachine, hedgeSetup } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const secret = ["ghp", "s".repeat(30)].join("_");
const withPassword = `acme=https://hedge:${secret}@github.com/acme-corp/secret-pack@main`;

describe("hedge setup --source", () => {
  test.each([
    ["as two words", ["--source", withPassword]],
    ["joined with =", [`--source=${withPassword}`]],
  ])("is an unknown option %s: setup names only the option, runs no machine command, and writes no machine file", async (_, args) => {
    const home = temp.make("home-");
    const box = fakeMachine(home);
    const result = await hedgeSetup(home, args, [], box);
    expect([result.code, result.output.trim()]).toEqual([2, "hedge setup: unknown option --source"]);
    expect([box.calls, box.starts, box.runs]).toEqual([[], [], []]);
    expect(existsSync(join(home, ".config/hedge/machine.json"))).toBe(false);
  });

  test("keeps the value of --source, with its repository and password, out of setup's log", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--source", withPassword])).code).toBe(2);
    expect((await hedgeSetup(home, [`--source=${withPassword}`])).code).toBe(2);
    const logs = join(home, ".local/state/hedge/logs");
    const written = readdirSync(logs).map((file) => readFileSync(join(logs, file), "utf8")).join("\n");
    expect(written).toContain("=== hedge setup --source acme=<repository> at ");
    expect(written).toContain("=== hedge setup --source=<repository> at ");
    expect(written).not.toContain("secret-pack");
    expect(written).not.toContain(secret);
  });
});

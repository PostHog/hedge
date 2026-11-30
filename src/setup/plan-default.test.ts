import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { fakeMachine, githubRepo, hedgeSetup, pushedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const unattended = ["--non-interactive", "--preset", "starter", "--devbox", "skip"];

describe("the AI plan setup takes when nobody names one", () => {
  test("is Claude when Codex is not installed: the question offers it, and setup signs in to Claude only", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [], ["", "", ""], fakeMachine(home, {}, { missing: ["codex"] }));
    expect(result.code).toBe(0);
    expect(result.output).toContain("  2) Claude (default)");
    expect(result.output).not.toContain("Install Codex");
    expect(result.output).not.toContain("Sign in to ChatGPT");
    expect(await pushedAnswers(home)).toMatchObject({ plan: "claude" });
  });

  test("is Claude in an unattended setup without --plan when Codex is not installed", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, unattended, [], fakeMachine(home, {}, { missing: ["codex"] }));
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Claude\n");
    expect(result.output).not.toContain("Sign in to ChatGPT");
    expect(await pushedAnswers(home)).toMatchObject({ plan: "claude" });
  });

  test("is Claude and ChatGPT when Codex is installed", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, unattended);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Claude and ChatGPT\n");
    expect(await pushedAnswers(home)).toMatchObject({ plan: "both" });
  });

  test("stays the one setup started with, though Codex comes onto PATH once the profile repo exists on GitHub", async () => {
    const home = temp.make("home-");
    const options = { missing: ["codex"] };
    const box = fakeMachine(home, {}, options);
    const exec = box.machine.exec;
    box.machine.exec = (command, execOptions) => {
      if (existsSync(githubRepo(home, "nora/nora-hedge"))) options.missing = [];
      return exec(command, execOptions);
    };
    const result = await hedgeSetup(home, unattended, [], box);
    expect({ code: result.code, codexOnPath: box.machine.has("codex") }).toEqual({ code: 0, codexOnPath: true });
    expect(result.output).not.toContain("Sign in to ChatGPT");
    expect(await pushedAnswers(home)).toMatchObject({ plan: "claude" });
  });

  test("never replaces the plan a profile already has", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...unattended, "--plan", "codex"])).code).toBe(0);
    const rerun = await hedgeSetup(home, unattended, [], fakeMachine(home, {}, { missing: ["codex"] }));
    expect(rerun.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ plan: "codex" });
  });
});

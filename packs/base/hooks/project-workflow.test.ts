import { afterEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git, gitEnv, tempDirs } from "../../../src/testing/git.ts";
import { settingsSnapshotCommand } from "../lib/settings-snapshot.ts";
import { devbox, engineSource, resolveEngine, skillSources } from "../../../src/testing/packs.ts";

const homes = tempDirs();
afterEach(() => homes.cleanup());

async function project() {
  const home = homes.make();
  const repo = join(home, "dev/github.com/example/project");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "remote", "add", "origin", "https://github.com/example/project.git");
  const configure = (value: unknown) => settingsSnapshotCommand([], home, { "guards.workflow-off-repos": value });
  await configure("example/project");
  const event = (cwd: string, name = "SessionStart", fields = {}) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "run.ts"), "codex", name], {
      env: { ...gitEnv, HOME: home },
      stdin: Buffer.from(JSON.stringify({ cwd, hook_event_name: name, ...fields })),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString() || "{}");
  };
  return { home, repo, configure, event };
}

test("a new session learns that only this checkout skips Hedge's project workflow", async () => {
  const { home, repo, event } = await project();
  expect(event(repo).hookSpecificOutput?.additionalContext).toContain("Project workflow off for example/project");
  expect(event(repo).hookSpecificOutput?.additionalContext).toContain("Run each push to origin or merge on its own");
  expect(event(home)).toEqual({});
});

test("a malformed entry anywhere keeps the whole list inactive", async () => {
  const { repo, configure, event } = await project();
  for (const invalid of ["example/*", "example/project,other/*", "example/project,other/app=~/../elsewhere", "example/project,other/app=~/dev/github.com/example/project", ["example/project"]]) {
    await configure(invalid);
    expect(event(repo)).toEqual({});
  }
});

test("a changed origin, an unrelated host or a second destination restores the workflow", async () => {
  const { repo, event } = await project();
  for (const url of ["https://github.com/example/renamed", "https://mirror.example/github.com/example/project.git", "https://notgithub.com/example/project"]) {
    git(repo, "remote", "set-url", "origin", url);
    expect(event(repo)).toEqual({});
  }
  git(repo, "remote", "set-url", "origin", "git@github.com:Example/Project.git");
  expect(event(repo).hookSpecificOutput?.additionalContext).toContain("Project workflow off");
  git(repo, "remote", "set-url", "--add", "--push", "origin", "https://github.com/example/project.git");
  git(repo, "remote", "set-url", "--add", "--push", "origin", "https://github.com/example/other.git");
  expect(event(repo)).toEqual({});
});

test("the applied profile reaches a linked worktree and stops applying on the next snapshot", async () => {
  const { home, repo, event } = await project();
  const flat = join(home, "dev/flat");
  renameSync(repo, flat);
  git(flat, "commit", "-q", "--allow-empty", "-m", "first");
  const tree = join(home, "worktree");
  git(flat, "worktree", "add", "-q", "--detach", tree);
  expect(event(tree)).toEqual({});
  const engine = await engineSource();
  const sources = [engine, ...skillSources(homes.make(), engine)];
  const apply = (settings: Record<string, string>, workflows = {}) => settingsSnapshotCommand([], home, resolveEngine(sources, { packs: ["guards"], settings, workflows }, devbox).settings);
  await apply({ "guards.workflow-off-repos": "example/project=~/dev/flat" });
  expect(event(tree, "UserPromptSubmit").hookSpecificOutput?.additionalContext).toContain("Project workflow off for example/project");
  await apply({ "guards.workflow-off-repos": "example/project=~/dev/flat" }, { "shell-guards": false, "merge-gate": true });
  expect(event(tree).hookSpecificOutput?.additionalContext).toContain("Project workflow off for example/project");
  await apply({});
  expect(event(tree)).toEqual({});
});

test("an excluded project keeps the secret guard", async () => {
  const { home, repo, event } = await project();
  const hooks = join(home, ".config/hedge/hooks");
  mkdirSync(join(hooks, "UserPromptSubmit"), { recursive: true });
  symlinkSync(join(import.meta.dir, "secret-guard.ts"), join(hooks, "UserPromptSubmit/secret-guard.ts"));
  expect(event(repo, "UserPromptSubmit", { prompt: "gh" + "p_" + "x".repeat(36) }).decision).toBe("block");
});

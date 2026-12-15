import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceRef } from "./pack/types.ts";
import { defaultSources } from "./setup/defaults.ts";
import { teamSources } from "./setup/signins.ts";
import { serveSource } from "./testing/served-source.ts";
import { cliFixtures } from "./testing/cli.ts";
import { git, isolateGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
const { hedge, profileDir } = cliFixtures(temp);
const ssh = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT };
afterEach(() => {
  for (const [key, value] of Object.entries(ssh)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  temp.cleanup();
});

function machine() {
  const home = temp.make("home-");
  const profile = profileDir();
  const engine = temp.make("engine-");
  mkdirSync(join(engine, "packs/base"), { recursive: true });
  const apply = (source: SourceRef, skill: string, blocked = false) => {
    const file = join(profile, "hedge.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), sources: [source] }));
    const settings = blocked ? [{ key: "base.color", type: "string", question: "Which color?" }] : [];
    writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ schema: 1, name: "base", summary: "Base.", skills: [`${source.name}:${skill}`], settings }));
    return hedge(["apply", "--profile", profile], home, engine);
  };
  const links = (name: string) => [".agents", ".claude", ".gemini/config"].map((root) => join(home, root, "skills", name, "SKILL.md"));
  return { apply, links, doctor: () => hedge(["doctor"], home, engine) };
}

test("a reverted engine tells how to restore its default when setup saved a newer pin", async () => {
  const { apply } = machine();
  const current = defaultSources[0]!;
  const result = await apply({ ...current, ref: "f".repeat(40) }, "old");
  expect(result.output).toContain(current.ref);
  expect(result.output).toContain("hedge apply");
  expect(result.output).toContain("hedge update");
});

test("an unanswered setting leaves the previous skill readable until apply installs its replacement", async () => {
  const { apply, links, doctor } = machine();
  const root = temp.make("team-");
  const { work, env } = serveSource(root, { "skills/old/SKILL.md": "Notes" });
  const { repo } = teamSources[0]!.source;
  const remote = join(root, "github.com/git", repo + ".git");
  mkdirSync(join(remote, ".."), { recursive: true });
  symlinkSync(work, remote);
  git(work, "config", "uploadpack.allowReachableSHA1InWant", "true");
  Object.assign(process.env, { GIT_SSH_COMMAND: env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: env.GIT_SSH_VARIANT });
  const old = { name: "notes", repo: `git@github.com:${repo}.git`, ref: git(work, "rev-parse", "HEAD") };
  expect((await apply(old, "old")).code).toBe(0);
  git(work, "mv", "skills/old", "skills/new");
  git(work, "commit", "-qm", "rename");
  const source = { ...old, ref: git(work, "rev-parse", "HEAD") };
  const stopped = await apply(source, "new", true);
  expect(stopped.output).toContain("Which color?");
  for (const path of links("old")) expect(readFileSync(path, "utf8")).toBe("Notes");
  expect((await apply(source, "new")).code).toBe(0);
  for (const path of links("new")) expect(readFileSync(path, "utf8")).toBe("Notes");
  for (const path of links("old")) expect(existsSync(path)).toBe(false);
  expect((await doctor()).output).toContain("Everything matches your profile.");
  const held = await apply({ ...source, repo: "example/other" }, "new", true);
  expect(held.output).toContain("Hedge holds notes");
  for (const path of links("new")) expect(existsSync(path)).toBe(false);
  expect((await apply(old, "old")).code).toBe(0);
  for (const path of links("old")) expect(readFileSync(path, "utf8")).toBe("Notes");
});

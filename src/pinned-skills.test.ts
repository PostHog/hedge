import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceRef } from "./pack/types.ts";
import { defaultSources } from "./setup/defaults.ts";
import { cliFixtures } from "./testing/cli.ts";
import { git, isolateGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
const { hedge, profileDir } = cliFixtures(temp);
const defaults = defaultSources.length;
afterEach(() => {
  defaultSources.length = defaults;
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

function skills() {
  const repo = temp.make("source-");
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, "skills/old"), { recursive: true });
  writeFileSync(join(repo, "skills/old/SKILL.md"), "Notes");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "old");
  const source = { name: "notes", repo, ref: git(repo, "rev-parse", "HEAD") };
  defaultSources.push(source);
  return source;
}

test("an unanswered setting leaves the previous skill readable until apply installs its replacement", async () => {
  const { apply, links, doctor } = machine();
  const source = skills();
  const old = source.ref;
  expect((await apply(source, "old")).code).toBe(0);
  git(source.repo, "mv", "skills/old", "skills/new");
  git(source.repo, "commit", "-qm", "rename");
  source.ref = git(source.repo, "rev-parse", "HEAD");
  const stopped = await apply(source, "new", true);
  expect(stopped.output).toContain("Which color?");
  for (const path of links("old")) expect(readFileSync(path, "utf8")).toBe("Notes");
  expect((await apply(source, "new")).code).toBe(0);
  for (const path of links("new")) expect(readFileSync(path, "utf8")).toBe("Notes");
  for (const path of links("old")) expect(existsSync(path)).toBe(false);
  expect((await doctor()).output).toContain("Everything matches your profile.");
  const held = await apply({ ...source, ref: "f".repeat(40) }, "new", true);
  expect(held.output).toContain("Hedge holds notes");
  for (const path of links("new")) expect(existsSync(path)).toBe(false);
  source.ref = old;
  expect((await apply(source, "old")).code).toBe(0);
  for (const path of links("old")) expect(readFileSync(path, "utf8")).toBe("Notes");
});

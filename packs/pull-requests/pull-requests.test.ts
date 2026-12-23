import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { engineSource, skillSources, fileContent, resolveEngine } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const withPack = (fields = {}) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["pull-requests"], ...fields });

describe("the Pull requests pack", () => {
  test("adds its rules after Base and points at its guides", () => {
    const agents = fileContent(withPack(), ".agents/AGENTS.md");
    expect(agents.indexOf("# Pull requests")).toBeGreaterThan(agents.indexOf("## Model selection"));
    expect(agents.slice(agents.indexOf("# Pull requests"))).toMatchSnapshot();
  });

  test("writes both guides and its settings with their defaults", () => {
    const result = withPack();
    expect(result.files.map((file) => file.target)).toEqual(expect.arrayContaining([".agents/guides/pull-requests.md", ".agents/guides/standing-rules.md"]));
    expect(result.unanswered).toEqual([]);
    expect(fileContent(result, ".agents/guides/skill-settings.md")).toContain("- `pull-requests.mergeCommand`: not set. Which command merges a pull request when the repo names no merge method? Leave it empty to merge as the rollout skill says.");
    expect(result.settings).toMatchObject({ "pull-requests.reviewCeiling": 3, "pull-requests.reviewTimeoutMinutes": 20, "pull-requests.panelSlots": 3 });
  });

  test("links each pull-request skill, and tdd from the pinned third-party source, for Claude and for other agents", () => {
    const links = withPack().files.filter((file) => "source" in file && file.target.startsWith(".claude/skills/")).map((file) => file.target.split("/").pop());
    expect(links).toEqual(expect.arrayContaining(["mode-supervised", "mode-auto", "mode-full", "draft-pr", "ship-it", "stamp-pr", "babysit-pr", "pr-description", "qa-swarm", "merge-risk", "rollout", "tdd"]));
    expect(withPack().files.filter((file) => file.target.startsWith(".agents/skills/"))).toHaveLength(links.length);
  });

  test("gives the owning thread the handback procedure even without Orchestration", () => {
    const guide = fileContent(withPack(), ".agents/guides/t3.md");
    const handback = guide.split("## Hand back to me")[1]?.split("\n## ")[0] ?? "";
    const [card, prose] = handback.split("**Without a pending card.**");
    expect(card).toContain("Keep watches for independent work");
    expect(card).toContain("Register ordinary waits separately");
    expect(card).toContain("needsUserAction: true");
    expect(card).toContain("`matched`");
    expect(prose.split("`unwatch_pull_request`")[0]).toContain("**With a pending card**");
    for (const tool of ["list_thread_pull_requests", "unwatch_pull_request", "watch_pull_request"]) {
      expect(prose).toContain(`\`${tool}\``);
    }
  });

  test("links mode skills that send the driver to the triage rule and name no --agent or confirmation read", () => {
    const result = withPack();
    const guide = fileContent(result, ".agents/guides/pull-requests.md");
    expect(guide).toContain("## Review decisions");
    expect(guide).toContain("`hedge proof respond --help` for triage");
    const files = result.files;
    for (const name of ["mode-supervised", "mode-auto", "mode-full"]) {
      const link = files.find((file) => file.target === `.claude/skills/${name}`);
      const skill = readFileSync(join((link as { source: string }).source, "SKILL.md"), "utf8").replace(/\s+/g, " ");
      expect(skill).toContain("**Hand back to me** in `~/.agents/guides/t3.md`");
      expect(skill).toContain("**Review decisions**");
      expect(skill).toContain("~/.agents/guides/pull-requests.md");
      expect(skill).not.toContain("--agent");
      expect(skill).not.toMatch(/confirmation read|exempt read|scope-cut/);
    }
  });

  test("drops a workflow's setting when the workflow is off", () => {
    const result = withPack({ workflows: { "ship-words": false }, settings: { "pull-requests.mergeCommand": "gh pr merge --squash" } });
    expect(result.settings["pull-requests.mergeCommand"]).toBeUndefined();
    expect(result.workflows.find((workflow) => workflow.id === "ship-words")).toMatchObject({ active: false, reason: "turned off" });
  });

  test("installs the settle guard as a PreToolUse hook while PR owners is on, and drops it when it is off", () => {
    const target = ".config/hedge/hooks/PreToolUse/settle-guard.ts";
    expect(withPack().files.find((file) => file.target === target)).toMatchObject({ source: expect.stringMatching(/packs\/pull-requests\/hooks\/settle-guard\.ts$/) });
    expect(withPack({ workflows: { "pr-owners": false } }).files.map((file) => file.target)).not.toContain(target);
  });

  test("says which source it needs when the profile does not list agent-skills", () => {
    expect(() => resolveEngine([engine], { packs: ["pull-requests"] })).toThrow("pull-requests: skill agent-skills:pull-requests/draft-pr names unknown source agent-skills");
  });
});

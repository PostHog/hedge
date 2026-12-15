import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AiPlan, AvailableSource, Profile } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, fileContent, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
const read = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const settings = { "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" };
const weekly = { packs: ["posthog-self-driving"], workflows: { "self-driving-weekly": true }, settings };

function planFor(fields: Partial<Profile> & { plan?: AiPlan }) {
  const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { plan: "both", ...fields }, { ...devbox, name: "box" });
  const job = plan.jobs.find((item) => item.pack === "posthog-self-driving");
  const dropped = plan.dropped.filter((item) => item.pack === "posthog-self-driving").map((item) => `${item.item}: ${item.reason}`);
  return { plan, job, dropped };
}

describe("the self-driving Inbox", () => {
  test("daily and hourly reuse the one scheduled job and its repository", () => {
    for (const [cadence, schedule] of [["daily", { every: "1d", at: "06:00" }], ["hourly", { every: "1h" }]] as const) {
      const { plan } = planFor({ ...weekly, settings: { ...settings, "posthog-self-driving.cadence": cadence } });
      expect(plan.jobs.filter((item) => item.pack === "posthog-self-driving")).toEqual([
        expect.objectContaining({ id: "self-driving-weekly", schedule, task: expect.objectContaining({ project: "~/code/app" }) }),
      ]);
    }
  });

  test("runs one T3 thread a week in the repo, beside the step that signs Claude Code in to PostHog", () => {
    const { job, plan } = planFor(weekly);
    expect(job).toMatchObject({ id: "self-driving-weekly", runner: "t3", schedule: { every: "1w", weekday: "monday" } });
    expect(job?.task?.project).toBe("~/code/app");
    expect(job?.task?.prompt).toContain("posthog-self-driving skill");
    expect(plan.human.map((step) => step.id)).toContain("posthog-sign-in-claude");
  });

  test("the scheduled agent gets the configured priorities, scope and scan with the default draft limit", () => {
    const { plan } = planFor({ ...weekly, settings: { ...settings, "posthog-self-driving.priorities": "P0,P1,P2", "posthog-self-driving.scope": "app/", "posthog-self-driving.scan": "checkout latency" } });
    const guide = fileContent(plan, ".agents/guides/skill-settings.md");
    for (const [key, value] of Object.entries({ priorities: "P0,P1,P2", scope: "app/", scan: "checkout latency", limit: 1, delivery: "draft" })) {
      expect(guide).toContain(`\`posthog-self-driving.${key}\`: \`${value}\``);
    }
  });

  test("stays off until both settings are set, and on a Codex plan", () => {
    expect(planFor({ ...weekly, settings: { "posthog-self-driving.project": "12" } }).job).toBeUndefined();
    expect(planFor({ ...weekly, plan: "codex" }).dropped).toContain("job self-driving-weekly: not for plan codex");
  });

  test("still runs when the hub's gateway signs in to PostHog for every machine", () => {
    const { job, dropped } = planFor({ ...weekly, packs: ["hub", "posthog-self-driving"], hub: "box" });
    expect(dropped).toContain("human posthog-sign-in-claude: gives way to workflow posthog-hub");
    expect(job?.id).toBe("self-driving-weekly");
  });

  test("ships the inbox and writer agents to Claude Code only, and the skill on every plan", () => {
    const targets = [".claude/agents/posthog-inbox.md", ".claude/agents/posthog-inbox-writer.md"];
    expect(planFor({ packs: ["posthog-self-driving"], plan: "claude" }).plan.files.map((file) => file.target)).toEqual(expect.arrayContaining(targets));
    const codex = planFor({ packs: ["posthog-self-driving"], plan: "codex" });
    expect(codex.dropped).toEqual(expect.arrayContaining(targets.map((target) => `file ${target}: not for plan codex`)));
    expect(codex.plan.files.map((file) => file.target)).toContain(".agents/skills/posthog-self-driving");
  });

  test("keeps PostHog's tool for the inbox agent alone, and the skill starts both agents by name", () => {
    const tools = (agent: string) => /^tools: (.+)$/m.exec(read(`agents/${agent}.md`))![1]!.split(", ");
    expect(tools("posthog-inbox")).toEqual(["mcp__posthog__exec", "mcp__hedge-hub__posthog-exec"]);
    expect(tools("posthog-inbox-writer").filter((tool) => /posthog|^mcp__/.test(tool))).toEqual([]);
    const skill = read("skills/posthog-self-driving/SKILL.md");
    expect([skill.includes("The `posthog-inbox` agent"), skill.includes("Start the `posthog-inbox-writer` agent"), skill.includes("Start the `posthog-inbox` agent")]).toEqual([true, true, true]);
  });

  test("the setup note names the weekly workflow, its settings, and the draft pull requests it opens", () => {
    const manifest = JSON.parse(read("pack.json")) as { workflows: Array<{ id: string; settings?: string[] }> };
    const weekly = manifest.workflows.find((workflow) => workflow.id === "self-driving-weekly")!;
    const setup = read("SETUP.md");
    expect([weekly.id, ...weekly.settings!].filter((word) => !setup.includes(`\`${word}\``))).toEqual([]);
    expect(setup.split("## What this pack does for you")[1]).toContain("draft pull request");
  });
});

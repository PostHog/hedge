import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { AiPlan, AvailableSource, Profile } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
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

describe("the weekly Inbox fix", () => {
  test("runs one T3 thread a week in the repo, beside the step that signs Claude Code in to PostHog", () => {
    const { job, plan } = planFor(weekly);
    expect(job).toMatchObject({ id: "self-driving-weekly", runner: "t3", schedule: { every: "1w", weekday: "monday" } });
    expect(job?.task?.project).toBe("~/code/app");
    expect(job?.task?.prompt).toContain("posthog-self-driving skill");
    expect(plan.human.map((step) => step.id)).toContain("posthog-sign-in-claude");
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
});

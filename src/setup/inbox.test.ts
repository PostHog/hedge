import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { LoadedPack, Need, Plan } from "../pack/types.ts";
import { parseSetupFlags } from "./flags.ts";
import { inboxSteps } from "./inbox.ts";
import type { Catalog, Draft } from "./questions.ts";
import { git, isolateGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { engineRoot, fakeMachine, hedgeSetup, pushedAnswers, savedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

let packs: LoadedPack[];
beforeAll(async () => (packs = await loadPacks(engineRoot)));

const withPack: Pick<Plan, "ai" | "workflows"> = { ai: "claude", workflows: [{ id: "self-driving-weekly", pack: "posthog-self-driving", active: false, reason: "turned off" }] };
const alwaysOn = { "always-on devbox": true } as Record<Need, boolean>;
const noDevbox = { "always-on devbox": false } as Record<Need, boolean>;

function setup(replies: string[], { draft = {} as Draft, args = [] as string[] } = {}) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const terminal = { print: (line: string) => void lines.push(line), ask: async (prompt: string) => (prompts.push(prompt), replies.shift() ?? "") };
  const context = { terminal, flags: parseSetupFlags(args), catalog: { packs } as Catalog, draft, defaultPlan: "claude" as const, timeZone: "UTC", answer: async (fields: Draft) => void Object.assign(draft, fields) };
  const run = async (plan: Pick<Plan, "ai" | "workflows">, held: Record<Need, boolean>) => {
    const ran: string[] = [];
    const next = () => inboxSteps(context, plan, held).find((item) => !ran.includes(item.id));
    for (let step = next(); step; step = next()) ran.push(step.id), await step.run();
  };
  return { draft, prompts, output: () => lines.join("\n"), run };
}

describe("the PostHog pack asks how often to run", () => {
  test("changing the cadence updates the same job and keeps unrelated settings", async () => {
    const draft: Draft = { settings: { "other.key": "keep" } };
    for (const [choice, cadence] of [["3", "daily"], ["4", "hourly"], ["2", "weekly"]] as const) {
      const asked = setup([choice, "12", "~/code/app"], { draft });
      await asked.run(withPack, alwaysOn);
      expect(draft.workflows).toEqual({ "self-driving-weekly": true });
      expect(draft.settings).toMatchObject({ "other.key": "keep", "posthog-self-driving.cadence": cadence });
    }
  });

  test("says plainly what the loop does, and on demand names the skill to run by hand", async () => {
    const asked = setup([""]);
    await asked.run(withPack, alwaysOn);
    expect(asked.prompts).toEqual(["Press ↵ for On demand, or type a number: "]);
    expect(asked.output()).toContain("? How often should Claude Code work your PostHog Inbox?");
    expect(asked.output()).toContain("Claude Code claims unowned reports in priority order and opens one draft pull request at a time by default.");
    expect(asked.output()).toContain("  1) On demand  You ask Claude Code to run the posthog-self-driving skill. (default)");
    expect(asked.output()).toContain("  2) Weekly  Each Monday at 06:00.");
    expect(asked.output()).toContain("  ✓ On demand. To fix a report, ask Claude Code to run the posthog-self-driving skill.");
    expect(asked.draft.workflows ?? {}).toEqual({});
  });

  test("weekly turns on self-driving-weekly and asks the project and repo it runs on", async () => {
    const asked = setup(["2", "12", "~/code/app"]);
    await asked.run(withPack, alwaysOn);
    expect(asked.prompts).toEqual(["Press ↵ for On demand, or type a number: ", "Press ↵ to skip, or type a value: ", "Press ↵ to skip, or type a value: "]);
    expect(asked.output()).toContain("? Which PostHog project do Inbox fixes come from?");
    expect(asked.output()).toContain("? Which repo do Inbox fixes go to?");
    expect(asked.output()).toContain("  ✓ Weekly. It needs an always-on devbox or hub, which your Hedge has.");
    expect(asked.draft.workflows).toEqual({ "self-driving-weekly": true });
    expect(asked.draft.settings).toEqual({ "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app", "posthog-self-driving.cadence": "weekly" });
  });

  test("on demand turns weekly off again after an earlier weekly answer", async () => {
    const asked = setup(["1"], { draft: { workflows: { "self-driving-weekly": true } } });
    await asked.run(withPack, alwaysOn);
    expect(asked.prompts).toEqual(["Press ↵ for Weekly, or type a number: "]);
    expect(asked.draft.workflows).toEqual({ "self-driving-weekly": false });
  });

  test("does not offer weekly where no always-on machine can run it, and says why", async () => {
    const asked = setup([]);
    await asked.run(withPack, noDevbox);
    expect(asked.prompts).toEqual([]);
    expect(asked.output()).toContain("one draft pull request at a time by default");
    expect(asked.output()).toContain("  ✓ On demand. Scheduled runs need an always-on devbox or hub, and your Hedge has none. To fix a report, ask Claude Code to run the posthog-self-driving skill.");
    expect(asked.draft.workflows ?? {}).toEqual({});
  });

  test("takes the answer from --workflows without asking", async () => {
    const asked = setup([], { args: ["--workflows", "self-driving-weekly=on", "--set", "posthog-self-driving.project=12", "--set", "posthog-self-driving.repo=~/code/app"], draft: { workflows: { "self-driving-weekly": true } } });
    await asked.run(withPack, alwaysOn);
    expect(asked.prompts).toEqual([]);
    expect(asked.output()).toContain("  ✓ Weekly.");
    expect(asked.draft.settings).toEqual({ "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" });
  });

  test("with --non-interactive keeps the saved answer and asks nothing", async () => {
    const asked = setup([], { args: ["--non-interactive"] });
    await asked.run(withPack, alwaysOn);
    expect(asked.prompts).toEqual([]);
    expect(asked.output()).toContain("  ✓ On demand.");
    expect(asked.draft.workflows ?? {}).toEqual({});
  });

  test("asks nothing without the PostHog pack, or on a ChatGPT-only plan, since the loop needs Claude Code", async () => {
    for (const plan of [{ ai: "claude" as const, workflows: [] }, { ...withPack, ai: "codex" as const }]) {
      const asked = setup([]);
      await asked.run(plan, alwaysOn);
      expect(asked.output()).toBe("");
    }
  });
});

describe("hedge setup with the PostHog pack", () => {
  test("non-interactive setup shows the parsed cadence even when the flag contains spaces", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }));
    const result = await hedgeSetup(home, [
      "--non-interactive", "--add", "posthog-self-driving", "--plan", "claude", "--workflows", "self-driving-weekly=on",
      "--set", "posthog-self-driving.cadence= daily ", "--set", "posthog-self-driving.project=12", "--set", "posthog-self-driving.repo=~/code/app",
    ], []);
    expect(result.output).toContain("✓ Daily.");
    expect(savedAnswers(home).settings).toMatchObject({ "posthog-self-driving.cadence": "daily" });
  });

  test("on a devbox, asks weekly or on demand after the plans, and saves weekly with its project and repo", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }));
    const result = await hedgeSetup(home, ["--add", "posthog-self-driving", "--plan", "claude"], ["", "2", "12", "~/code/app", ""]);
    expect(result.prompts.slice(0, 4)).toEqual(["Press ↵ to keep them, or e to change them: ", "Press ↵ for On demand, or type a number: ", "Press ↵ to skip, or type a value: ", "Press ↵ to skip, or type a value: "]);
    expect(savedAnswers(home)).toMatchObject({ workflows: { "self-driving-weekly": true }, settings: { "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" } });
  });

  test("on a Linux machine without a devbox, says on demand and why, and asks nothing about it", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--add", "posthog-self-driving", "--plan", "claude"], ["", ""]);
    expect(result.prompts).not.toContain("Press ↵ for On demand, or type a number: ");
    expect(result.output).toContain("  ✓ On demand. Scheduled runs need an always-on devbox or hub, and your Hedge has none.");
    expect(savedAnswers(home).workflows).toEqual({ "context-library": true, "shell-guards": true, "package-age": true });
  });

  test("a machine that picks its devbox in this run says on demand once, and the next run asks and pushes weekly", async () => {
    const home = temp.make("home-");
    const first = await hedgeSetup(home, ["--add", "posthog-self-driving", "--plan", "claude", "--devbox", "node-1"], ["", "", "", "", ""], fakeMachine(home));
    expect(first.prompts).not.toContain("Press ↵ for On demand, or type a number: ");
    expect(first.output.split("Scheduled runs need an always-on devbox or hub, and your Hedge has none.").length).toBe(2);
    const again = await hedgeSetup(home, [], ["2", "12", "~/code/app", "", "", ""], fakeMachine(home));
    expect(again.prompts).toContain("Press ↵ for On demand, or type a number: ");
    expect(await pushedAnswers(home)).toMatchObject({ workflows: { "self-driving-weekly": true }, settings: { "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" } });
  });

  test("asks again once the saved Hedge lists a Linux devbox, also on a machine that set up before it had one", async () => {
    const home = temp.make("home-");
    const first = await hedgeSetup(home, ["--add", "posthog-self-driving", "--plan", "claude"], ["", ""]);
    expect(first.output).toContain("Scheduled runs need an always-on devbox or hub, and your Hedge has none.");
    const answers = join(profilePath(home), "hedge.json");
    writeFileSync(answers, JSON.stringify({ ...savedAnswers(home), devboxes: ["box1"], systems: { box1: "linux" } }, null, 2));
    git(profilePath(home), "commit", "-q", "-am", "add a devbox");
    const result = await hedgeSetup(home, [], ["2", "12", "~/code/app", ""]);
    expect(result.prompts).toContain("Press ↵ for On demand, or type a number: ");
    expect(result.output).toContain("  ✓ Weekly. It needs an always-on devbox or hub, which your Hedge has.");
    expect(savedAnswers(home)).toMatchObject({ workflows: { "self-driving-weekly": true }, settings: { "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" } });
  });
});

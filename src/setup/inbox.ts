import type { Need, Plan } from "../pack/types.ts";
import { keptWorkflows } from "../profile/profile.ts";
import { chooseFrom, settingSteps, type QuestionContext } from "./questions.ts";
import type { Step, StepOutcome } from "./runner.ts";

const pack = "posthog-self-driving";
const weekly = "self-driving-weekly";
const byHand = `To fix a report, ask Claude Code to run the ${pack} skill.`;
const choices = [`On demand  You ask Claude Code to run the ${pack} skill.`, "Weekly  Each Monday, a T3 thread on your always-on devbox or hub runs it and spends your Claude plan's usage."];

/** The question whether the PostHog pack's Inbox fix runs weekly or on demand, then the settings that weekly runs need. */
export function inboxSteps(context: QuestionContext, plan: Pick<Plan, "ai" | "workflows">, held: Record<Need, boolean>): Step[] {
  const manifest = context.catalog.packs.find((loaded) => loaded.manifest.name === pack)?.manifest;
  const workflow = manifest?.workflows?.find((item) => item.id === weekly);
  if (!manifest || !workflow || plan.ai === "codex" || !plan.workflows.some((state) => state.id === weekly)) return [];
  const runnable = (workflow.needs ?? []).every((need) => held[need]);
  const question: Step = { id: runnable ? "inbox" : "inbox:without-devbox", title: "Weekly or on demand?", minutes: 0.5, kind: "question", run: () => askCadence(context, runnable) };
  if (!runnable || context.draft.workflows?.[weekly] !== true) return [question];
  const settings = (manifest.settings ?? []).filter((setting) => workflow.offUntilSet?.includes(setting.key));
  return [question, ...settingSteps(context, settings)];
}

async function askCadence(context: QuestionContext, runnable: boolean): Promise<StepOutcome> {
  const { terminal, flags, draft } = context;
  terminal.print("? Weekly or on demand?");
  terminal.print("  An agent takes one actionable report from your PostHog Inbox, fixes it in your repo, and opens a draft pull request that you review.");
  terminal.print("  It opens draft pull requests only, runs with your own agent and GitHub credentials, and your repo's CI runs on its pushes.");
  if (!runnable) return terminal.print(`  ✓ On demand. Weekly needs an always-on devbox or hub, and your Hedge has none. ${byHand} To run it weekly, add a devbox with hedge devbox add, then run hedge setup again.`);
  const saved = draft.workflows?.[weekly] === true;
  if (flags.nonInteractive || Object.hasOwn(flags.workflows, weekly)) return show(context, saved);
  const index = await chooseFrom(terminal, choices, saved ? 1 : 0, saved ? "Weekly" : "On demand");
  const workflows = keptWorkflows(draft.workflows ?? {}, { [weekly]: index === 1 }, context.catalog.packs.map((loaded) => loaded.manifest));
  await context.answer({ workflows });
  show(context, index === 1);
}

function show(context: QuestionContext, on: boolean) {
  context.terminal.print(on ? "  ✓ Weekly. It needs an always-on devbox or hub, which your Hedge has." : `  ✓ On demand. ${byHand}`);
}

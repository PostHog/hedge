import type { Need, Plan } from "../pack/types.ts";
import { keptWorkflows } from "../profile/profile.ts";
import { answered, chooseFrom, settingSteps, type QuestionContext } from "./questions.ts";
import type { Step, StepOutcome } from "./runner.ts";

const pack = "posthog-self-driving";
const workflowId = "self-driving-weekly";
const cadence = `${pack}.cadence`;
const byHand = `To fix a report, ask Claude Code to run the ${pack} skill.`;
const title = "How often should Claude Code work your PostHog Inbox?";
const choices = [
  { name: "On demand", detail: `You ask Claude Code to run the ${pack} skill.` },
  { name: "Weekly", detail: "Each Monday at 06:00." },
  { name: "Daily", detail: "Every day at 06:00." },
  { name: "Hourly", detail: "Check for free slots every hour." },
];

export function inboxSteps(context: QuestionContext, plan: Pick<Plan, "ai" | "workflows">, held: Record<Need, boolean>): Step[] {
  const manifest = context.catalog.packs.find((loaded) => loaded.manifest.name === pack)?.manifest;
  const workflow = manifest?.workflows?.find((item) => item.id === workflowId);
  if (!manifest || !workflow || plan.ai === "codex" || !plan.workflows.some((state) => state.id === workflowId)) return [];
  const runnable = (workflow.needs ?? []).every((need) => held[need]);
  const question: Step = { id: runnable ? "inbox" : "inbox:without-devbox", title, minutes: 0.5, kind: "question", run: () => askCadence(context, runnable) };
  if (!runnable || context.draft.workflows?.[workflowId] !== true) return [question];
  const settings = (manifest.settings ?? []).filter((setting) => workflow.offUntilSet?.includes(setting.key));
  return [question, ...settingSteps(context, settings)];
}

async function askCadence(context: QuestionContext, runnable: boolean): Promise<StepOutcome> {
  const { terminal, flags, draft } = context;
  terminal.print(`? ${title}`);
  terminal.print("  Claude Code claims unowned reports in priority order and opens one draft pull request at a time by default.");
  terminal.print("  Runs use your Claude plan, GitHub access and CI. Optional weekly scans file reports. Repository mode can merge fixes where allowed.");
  if (!runnable) return terminal.print(`  ✓ On demand. Scheduled runs need an always-on devbox or hub, and your Hedge has none. ${byHand}`);
  const saved = flags.set[cadence] ?? draft.settings?.[cadence] ?? "weekly";
  const current = draft.workflows?.[workflowId] ? choices.findIndex(({ name }) => name.toLowerCase() === saved) : 0;
  const preset = flags.nonInteractive || Object.hasOwn(flags.workflows, workflowId);
  const index = preset ? current : await chooseFrom(terminal, choices.map(({ name, detail }) => `${name}  ${detail}`), current, choices[current]?.name);
  const selected = choices[index]!.name;
  if (!preset) {
    const workflows = keptWorkflows(draft.workflows ?? {}, { [workflowId]: index !== 0 }, context.catalog.packs.map((loaded) => loaded.manifest));
    const settings = index ? answered(draft, { [cadence]: selected.toLowerCase() }) : {};
    await context.answer({ workflows, ...settings });
  }
  terminal.print(index ? `  ✓ ${selected}. It needs an always-on devbox or hub, which your Hedge has.` : `  ✓ On demand. ${byHand}`);
}

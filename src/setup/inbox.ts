import type { Need, PackSetting, Plan } from "../pack/types.ts";
import { keptWorkflows } from "../profile/profile.ts";
import { answered, chooseFrom, settingSteps, type QuestionContext } from "./questions.ts";
import type { Step, StepOutcome } from "./runner.ts";

const pack = "posthog-self-driving";
const workflowId = "self-driving-weekly";
const cadence = `${pack}.cadence`;
const byHand = `To fix a report, ask Claude Code to run the ${pack} skill.`;
const title = "How often should Claude Code work your PostHog Inbox?";
const details: Record<string, string> = {
  weekly: "Each Monday at 06:00.",
  daily: "Every day at 06:00.",
  hourly: "Check for free slots every hour.",
};

export function inboxSteps(context: QuestionContext, plan: Pick<Plan, "ai" | "workflows">, held: Record<Need, boolean>): Step[] {
  const manifest = context.catalog.packs.find((loaded) => loaded.manifest.name === pack)?.manifest;
  const workflow = manifest?.workflows?.find((item) => item.id === workflowId);
  const setting = manifest?.settings?.find((item) => item.key === cadence);
  if (!manifest || !workflow || !setting || plan.ai === "codex" || !plan.workflows.some((state) => state.id === workflowId)) return [];
  const runnable = (workflow.needs ?? []).every((need) => held[need]);
  const question: Step = { id: runnable ? "inbox" : "inbox:without-devbox", title, minutes: 0.5, kind: "question", run: () => askCadence(context, runnable, setting) };
  if (!runnable || context.draft.workflows?.[workflowId] !== true) return [question];
  const settings = (manifest.settings ?? []).filter((setting) => workflow.offUntilSet?.includes(setting.key));
  return [question, ...settingSteps(context, settings)];
}

async function askCadence(context: QuestionContext, runnable: boolean, setting: PackSetting): Promise<StepOutcome> {
  const { terminal, flags, draft } = context;
  terminal.print(`? ${title}`);
  terminal.print("  Claude Code claims unowned reports in priority order and opens one draft pull request at a time by default.");
  terminal.print("  Runs use your Claude plan, GitHub access and CI. Optional weekly scans file reports. Repository mode can merge fixes where allowed.");
  if (!runnable) return terminal.print(`  ✓ On demand. Scheduled runs need an always-on devbox or hub, and your Hedge has none. ${byHand}`);
  const choices = [{ label: "On demand", value: "" }, ...(setting.choices ?? [])];
  const saved = draft.settings?.[cadence] ?? setting.default;
  const current = draft.workflows?.[workflowId] ? choices.findIndex(({ value }) => value === saved) : 0;
  if (current < 0) throw new Error("Choose weekly, daily or hourly for the Inbox cadence.");
  const preset = flags.nonInteractive || Object.hasOwn(flags.workflows, workflowId);
  const lines = choices.map(({ label, value }) => `${label}  ${details[String(value)] ?? `You ask Claude Code to run the ${pack} skill.`}`);
  const index = preset ? current : await chooseFrom(terminal, lines, current, choices[current]?.label);
  const selected = choices[index]!;
  if (!preset) {
    const workflows = keptWorkflows(draft.workflows ?? {}, { [workflowId]: index !== 0 }, context.catalog.packs.map((loaded) => loaded.manifest));
    const settings = index ? answered(draft, { [cadence]: selected.value }) : {};
    await context.answer({ workflows, ...settings });
  }
  terminal.print(index ? `  ✓ ${selected.label}. It needs an always-on devbox or hub, which your Hedge has.` : `  ✓ On demand. ${byHand}`);
}

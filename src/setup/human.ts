import type { HumanStep, Owned, PackStep } from "../pack/types.ts";
import { quote } from "../hub/ssh.ts";
import { engineCommand, engineShellCommand } from "../reconciler/engine-command.ts";
import type { Machine } from "./commands.ts";
import type { Step, StepOutcome } from "./runner.ts";
import type { Terminal } from "./terminal.ts";

export const pollMs = 2000;

/** Polls left once the sign-in command finished well, for the probe to see the new sign-in, such as a T3 Connect tunnel after its restart. */
const graceAfterExit = 15;

function ended(signIn: SignIn, code: number, rerun = "hedge setup") {
  const name = signIn.command![0];
  if (code === 127) return `${name} is not installed here. Install it, then run ${rerun} again.`;
  return `${signIn.command!.join(" ")} ended${code ? ` with code ${code}` : ""}, but ${signIn.title} still does not pass its check. Fix what it says above, then run ${rerun} again.${signIn.whenItFails ? ` ${signIn.whenItFails} Then run ${rerun} again.` : ""}`;
}

export class SignInKept extends Error {}

const kept = (signIn: SignIn) => signIn.probe().catch((error: unknown) => {
  if (error instanceof SignInKept) return error;
  throw error;
});

function keptNeeds(signIn: SignIn, held: SignInKept, terminal: Terminal, rerun = "hedge setup"): StepOutcome {
  terminal.print(`  Needs you: ${signIn.title}`);
  terminal.print(`  ${held.message} Fix that, then run ${rerun} again.`);
  return "unanswered";
}

export type SignIn = {
  id: string;
  title: string;
  minutes: number;
  why: string;
  probe(): Promise<boolean>;
  /** The command that starts the sign-in, shown and run in the background. */
  command?: string[];
  /** The command reads the keyboard: it runs in the foreground instead, and the probe runs once it ends. */
  interactive?: true;
  /** The command ends by itself and may still work after the probe passes, such as a repair that applies the profile: setup waits for it instead of stopping it. */
  finishes?: true;
  url?: string;
  whenItFails?: string;
  /** Runs once the probe passes, before the step counts as done. */
  after?(): Promise<void>;
};

/** chat: setup runs in an agent's chat, so it waits for a browser sign-in though it asks nothing. rerun: the command that picks up where a failed sign-in stopped. */
export type HumanContext = { terminal: Terminal; machine: Machine; nonInteractive: boolean; chat?: boolean; waited?(): void; rerun?: string };

/**
 * A step that needs the person: it checks first, then starts the sign-in,
 * opens the browser, and polls its probe every 2 s until it passes, with no
 * key press. Run without a person, it only checks.
 */
export function humanStep(signIn: SignIn, context: HumanContext): Step {
  return { id: signIn.id, title: signIn.title, minutes: signIn.minutes, kind: "human", run: () => waitForPerson(signIn, context) };
}

async function waitForPerson(signIn: SignIn, { terminal, machine, nonInteractive, chat, waited, rerun }: HumanContext): Promise<StepOutcome> {
  const first = await kept(signIn);
  if (first === true) {
    terminal.print(`  ✓ ${signIn.title}: already done`);
    return signIn.after?.();
  }
  if (first instanceof SignInKept) return keptNeeds(signIn, first, terminal, rerun);
  const waitsInChat = chat && !signIn.interactive && (signIn.command || signIn.url);
  if (nonInteractive && !waitsInChat) {
    terminal.print(`  Needs you: ${signIn.title}`);
    terminal.print(`  ${howToStart(signIn)}`);
    return "unanswered";
  }
  waited?.();
  terminal.print(`▶ ${signIn.title}  (step needs you, about ${signIn.minutes} min)`);
  terminal.print(`  ${signIn.why}`);
  if (signIn.interactive && signIn.command) return withKeyboard(signIn, { terminal, machine, nonInteractive, rerun });
  const started = signIn.command && (terminal.print(`  $ ${signIn.command.join(" ")}`), machine.start(signIn.command));
  if (signIn.url) {
    await machine.openUrl(signIn.url);
    terminal.print(`  Opened your browser. If it did not open, go to ${signIn.url}`);
  }
  terminal.print("  Waiting for you. Nothing to press here: setup notices when you are done.");
  let exit: number | undefined;
  void started?.exited.then((code) => (exit = code));
  try {
    let pollsAfterExit = 0;
    for (;;) {
      await machine.sleep(pollMs);
      const passed = await kept(signIn);
      if (passed === true) break;
      if (exit !== undefined && (exit !== 0 || ++pollsAfterExit > graceAfterExit)) {
        if (passed instanceof SignInKept) return keptNeeds(signIn, passed, terminal, rerun);
        throw new Error(ended(signIn, exit, rerun));
      }
    }
  } finally {
    if (!signIn.finishes) started?.stop();
  }
  if (signIn.finishes && started && exit === undefined) await started.exited;
  terminal.print(`  ✓ ${signIn.title}: done`);
  return signIn.after?.();
}

export function optionalStep(signIn: SignIn, { terminal, rerun = "hedge setup" }: HumanContext, notNeeded: string): Step {
  return {
    id: `${signIn.id}:optional`,
    title: signIn.title,
    minutes: signIn.minutes,
    kind: "auto",
    async run() {
      const passed = await kept(signIn);
      if (passed === true) return void terminal.print(`  ✓ ${signIn.title}: already done`);
      const next = passed instanceof SignInKept ? `${passed.message} Fix that, then run ${rerun} again.` : `${howToStart(signIn)}.`;
      terminal.print(`  To do: ${signIn.title}. ${notNeeded} ${next}`);
    },
  };
}

function howToStart({ command, interactive, url, why }: SignIn) {
  const open = url ? `open ${url}` : undefined;
  if (!command) return open ? `Open ${url}` : why;
  return `${interactive ? "In a terminal, run" : "Run"}: ${command.map(quote).join(" ")}${open ? `, and ${open}` : ""}`;
}

async function withKeyboard(signIn: SignIn, { terminal, machine, rerun }: HumanContext): Promise<StepOutcome> {
  terminal.print(`  $ ${signIn.command!.join(" ")}`);
  terminal.print("  It needs your keyboard. Setup goes on when it ends.");
  terminal.release?.();
  const code = await machine.run(signIn.command!, { input: true });
  const passed = await kept(signIn);
  if (passed instanceof SignInKept) return keptNeeds(signIn, passed, terminal, rerun);
  if (!passed) throw new Error(ended(signIn, code, rerun));
  terminal.print(`  ✓ ${signIn.title}: done`);
  return signIn.after?.();
}

/** A pack's human step, followed by the pack steps that wait for it. A leading hedge in their commands runs the engine at engineRoot. */
export function packSignIn(step: Owned<HumanStep>, steps: Array<Owned<PackStep>>, context: HumanContext, engineRoot: string | undefined): SignIn {
  const { machine, terminal } = context;
  const exec = (command: string[]) => machine.exec(engineCommand(command, engineRoot));
  const passes = async (command: string[]) => (await exec(command)).code === 0;
  return {
    id: `human:${step.pack}:${step.id}`,
    title: step.say,
    minutes: 2,
    why: `The ${step.pack} pack needs this.`,
    probe: () => passes(step.probe),
    ...(step.command ? { command: ["sh", "-c", engineShellCommand(step.command, engineRoot)] } : {}),
    ...(step.command && /^hedge( \S+)+$/.test(step.command) ? { finishes: true as const } : {}),
    ...(step.interactive ? { interactive: true as const } : {}),
    async after() {
      for (const next of steps.filter((item) => item.pack === step.pack && item.after === step.id)) {
        if (next.check && (await passes(next.check))) continue;
        terminal.print(`  $ ${next.run.join(" ")}`);
        const result = await exec(next.run);
        if (result.code !== 0 || (next.check && !(await passes(next.check)))) {
          throw new Error(`step ${next.id} of the ${step.pack} pack failed${result.output.trim() ? `: ${result.output.trim().split("\n").at(-1)}` : ""}`);
        }
      }
    },
  };
}

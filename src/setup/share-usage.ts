import type { Send } from "../usage/batch.ts";
import { consentOf, doNotTrack, markActive, markAsked, readInstall, usageDocs, recordInstallEvent, recordVisitLink, saveConsent, sendInstallEvents, type Consent, type InstallFacts } from "../usage/install.ts";
import type { Step } from "./runner.ts";
import type { Terminal } from "./terminal.ts";

export const consentStepId = "share-usage";
export const startedId = "started";

const startedSendMs = 3_000;
const endSendMs = 10_000;

export type SetupUsageOptions = {
  home: string;
  env: Record<string, string | undefined>;
  send: Send;
  terminal: Terminal;
  answer?: Consent;
  visit?: string;
  nonInteractive: boolean;
  besideHub: boolean;
  resumed: boolean;
  facts(): Promise<InstallFacts>;
  now(): Date;
  mark(started: boolean): Promise<void>;
};

export function setupUsage(options: SetupUsageOptions) {
  let started = options.resumed && !options.besideHub;
  let unsaved = false;
  const sleep = (ms: number) => Bun.sleep(ms);
  const record = async (event: string, properties: Record<string, unknown>, change?: Parameters<typeof recordInstallEvent>[7]) => {
    try {
      return await recordInstallEvent(options.home, event, properties, await options.facts(), options.env, options.now(), sleep, change);
    } catch {
      return false;
    }
  };
  const send = (timeoutMs: number) => sendInstallEvents(options.home, options.send, options.env, timeoutMs).catch(() => 0);
  const begin = async () => {
    if (options.besideHub || unsaved || consentOf(options.home, options.env) !== "on") return;
    if (options.visit) await recordVisitLink(options.home, options.visit, await options.facts(), options.env, options.now(), sleep).catch(() => false);
    if (started) return;
    if (!(await record("hedge setup started", {}, (state) => ({ ...state, setupStartedAt: options.now().toISOString() })))) return;
    started = true;
    await options.mark(true);
    await send(startedSendMs);
  };
  const skipped = () => markAsked(options.home, options.now()).catch(() => false);
  const asked = !options.besideHub && (options.answer !== undefined || (!options.nonInteractive && consentOf(options.home, options.env) === undefined));
  const step: Step = {
    id: consentStepId,
    title: "Share usage with the Hedge team",
    minutes: 0.5,
    kind: "question",
    async run() {
      const wanted = options.answer ?? (await askConsent(options.terminal, options.visit !== undefined));
      if (wanted === undefined) return await skipped(), options.terminal.print("  · Not answered: Hedge shares nothing, and asks again at the next hedge setup.");
      const saved = await saveConsent(options.home, wanted, options.env, sleep).catch(() => undefined);
      if (saved === undefined) return (unsaved = true), options.terminal.print("  · Hedge could not save the answer. Run hedge share-usage on or hedge share-usage off later.");
      if (saved === "on") markActive(options.home, options.env, options.now());
      options.terminal.print(saved === "on" ? "  ✓ Hedge shares anonymous usage with the Hedge team" : `  ✓ Hedge shares no usage with the Hedge team${doNotTrack(options.env) ? ", because DO_NOT_TRACK is set" : ""}`);
      await begin();
    },
  };
  return {
    steps: (): Step[] => (asked ? [step] : []),
    started: () => started,
    async begin() {
      if (options.besideHub && options.answer === "off") await saveConsent(options.home, "off", options.env, sleep).catch(() => undefined);
      if (asked) return;
      await begin();
    },
    async finished(properties: { packs: string[]; posthog_team_pack: boolean }) {
      if (!started) return;
      const startedAt = Date.parse(readInstall(options.home).setupStartedAt ?? "");
      const duration = Number.isNaN(startedAt) ? 0 : Math.max(0, Math.round((options.now().getTime() - startedAt) / 1000));
      if (!unsaved) await record("hedge setup finished", { ...properties, duration_s: duration }, ({ setupStartedAt: _done, ...state }) => state);
      started = false;
      await options.mark(false);
    },
    async failed(stepId: string | undefined, posthogTeamPack: boolean) {
      if (started && !unsaved) await record("hedge setup failed", { step: failedCategory(stepId), posthog_team_pack: posthogTeamPack });
    },
    flush: () => (options.besideHub || unsaved ? Promise.resolve(0) : send(endSendMs)),
  };
}

export const shareUsagePrompt = "  Share usage? (y/n, or ↵ to decide later) ";

async function askConsent(terminal: Terminal, visit: boolean): Promise<Consent | undefined> {
  terminal.print("? Share anonymous usage with the Hedge team?");
  terminal.print("  Hedge sends when setup starts, finishes, or fails, and one heartbeat a day, under a random install ID.");
  if (visit) terminal.print("  It also links the install ID to the visit code from the Hedge site, so the team sees which page led to the install.");
  terminal.print("  It sends no names, prompts, code, or machine names, and PostHog drops your IP address once it adds a location.");
  terminal.print("  This is apart from the Usage events workflow, which sends to an analytics project of your own.");
  terminal.print(`  Every event and field: ${usageDocs}`);
  for (;;) {
    const reply = (await terminal.ask(shareUsagePrompt)).trim().toLowerCase();
    if (reply === "") return undefined;
    if (reply === "y" || reply === "yes") return "on";
    if (reply === "n" || reply === "no") return "off";
  }
}

export function failedCategory(stepId: string | undefined): "profile" | "signin" | "devbox" | "packs" | "apply" | "other" {
  if (stepId === undefined) return "other";
  if (stepId === "profile" || stepId === "setting:base.profileOwner") return "profile";
  if (["github", "claude", "chatgpt"].includes(stepId) || stepId.startsWith("human:") || stepId.endsWith(":optional")) return "signin";
  if (stepId === "devbox" || stepId.startsWith("devbox:")) return "devbox";
  if (stepId === "packs" || stepId === "plans" || stepId.startsWith("setting:")) return "packs";
  if (stepId === "apply" || stepId === "apply-codex" || stepId === "check" || stepId.startsWith("check:")) return "apply";
  return "other";
}

import type { Send } from "../usage/batch.ts";
import { consentOf, doNotTrack, markActive, readInstall, usageDocs, recordHeartbeat, saveConsent, sendInstallEvents, type Consent, type InstallFacts } from "../usage/install.ts";

export type Heartbeat = { facts: InstallFacts; properties: { packs: string[]; posthog_team_pack: boolean; slack_paired: boolean } };

export type ShareUsageIo = {
  home: string;
  env: Record<string, string | undefined>;
  print(line: string): void;
  now(): Date;
  sleep(ms: number): Promise<void>;
  send: Send;
  /** Undefined on a node beside the hub, which never reports. */
  heartbeat(): Promise<Heartbeat | undefined>;
  besideTheHub(): Promise<boolean>;
};

const usage = `Usage: hedge share-usage [on | off | send]
  on     Share anonymous usage with the Hedge team: setup events and a daily heartbeat
  off    Share nothing, and delete the events that wait to be sent
  send   Record today's heartbeat and send the events that wait. The usage-heartbeat job runs it.`;


export async function shareUsageCommand(args: string[], io: ShareUsageIo): Promise<number> {
  const [choice, ...extra] = args;
  if (extra.length || (choice !== undefined && choice !== "on" && choice !== "off" && choice !== "send")) return io.print(usage), 2;
  if (doNotTrack(io.env)) await saveConsent(io.home, "off", io.env, io.sleep).catch(() => undefined);
  if (choice === "on" || choice === "off") {
    const saved = await saveConsent(io.home, choice, io.env, io.sleep);
    if (saved === "on") markActive(io.home, io.env, io.now());
    if (saved === "on" && (await io.besideTheHub())) return io.print("This machine is a node beside the hub, so it never sends usage. The answer on the hub decides."), 0;
    return say(io, saved), 0;
  }
  if (choice === "send") return await sendUsage(io);
  return say(io, consentOf(io.home, io.env)), 0;
}

function say(io: ShareUsageIo, consent: Consent | undefined) {
  if (consent === "on") io.print(`Hedge shares anonymous usage with the Hedge team, under the install ID ${readInstall(io.home).installId}. PostHog drops your IP address once it adds a location. ${usageDocs} lists every event.`);
  else if (doNotTrack(io.env)) io.print("DO_NOT_TRACK is set, so Hedge shares no usage with the Hedge team.");
  else if (consent === "off") io.print("Hedge shares no usage with the Hedge team.");
  else io.print(`Hedge shares no usage with the Hedge team until you answer. Run hedge share-usage on or hedge share-usage off. ${usageDocs} lists every event.`);
}

async function sendUsage(io: ShareUsageIo) {
  if (consentOf(io.home, io.env) !== "on") return 0;
  const heartbeat = await io.heartbeat();
  if (!heartbeat) return 0;
  await recordHeartbeat(io.home, heartbeat.properties, heartbeat.facts, io.env, io.now(), io.sleep);
  const sent = await sendInstallEvents(io.home, io.send, io.env);
  io.print(`Sent ${sent} usage event${sent === 1 ? "" : "s"} to the Hedge team.`);
  return 0;
}

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryLock, waitLock } from "../lock.ts";
import { normalizeRepoKey } from "../pack/source-policy.ts";
import type { Os, Plan, SourceRef } from "../pack/types.ts";
import { isTheHub } from "../profile/profile.ts";
import { teamSources } from "../setup/signins.ts";
import { releaseIn, releaseRefsAtHead } from "../update.ts";
import { postBatch, spoolLines, type Send } from "./batch.ts";
import { forwardedMark, jobMark } from "./usage.ts";

export const captureHost = "https://us.i.posthog.com";
export const usageDocs = "https://github.com/PostHog/hedge/blob/main/docs/usage-data.md";
export const hedgeProject = "phc_vatpy5EiZbDrY3QfPsGc7mfsDZPPXevgxn9kDLd8Bc99";

type Env = Record<string, string | undefined>;
type Sleep = (ms: number) => Promise<void>;
export type Consent = "on" | "off";
export type InstallState = { shareUsage?: Consent; installId?: string; askedAt?: string; activeAt?: string; heartbeatOn?: string; setupStartedAt?: string };
export type InstallFacts = { role: "hub" | "single"; os: Os; engineVersion: string };
type EventLine = { event: string; timestamp: string; properties: Record<string, unknown> };

const stateDir = (home: string) => join(home, ".local/state/hedge");
export const installStatePath = (home: string) => join(stateDir(home), "install.json");
export const installSpoolPath = (home: string) => join(stateDir(home), "install-events.jsonl");
const lockPath = (home: string) => join(stateDir(home), "install-events.lock");
const lockWaitMs = 20_000;
const hourMs = 3_600_000;
const dayMs = 24 * hourMs;

export function doNotTrack(env: Env) {
  const value = env.DO_NOT_TRACK?.trim().toLowerCase();
  return Boolean(value) && value !== "0" && value !== "false";
}

export function readInstall(home: string): InstallState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(installStatePath(home), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as InstallState) : {};
  } catch {
    return {};
  }
}

function writeInstall(home: string, state: InstallState) {
  mkdirSync(stateDir(home), { recursive: true, mode: 0o700 });
  const path = installStatePath(home);
  writeFileSync(`${path}.new`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.new`, path);
}

export function consentOf(home: string, env: Env): Consent | undefined {
  if (doNotTrack(env)) return "off";
  const state = readInstall(home);
  if (state.shareUsage === "on" && typeof state.installId === "string") return "on";
  return state.shareUsage === "off" ? "off" : undefined;
}

export async function saveConsent(home: string, wanted: Consent, env: Env, sleep: Sleep): Promise<Consent> {
  const consent = doNotTrack(env) ? "off" : wanted;
  const held = await waitLock(lockPath(home), sleep, lockWaitMs);
  if (!held) throw new Error(`Hedge could not lock ${lockPath(home)}, because a send still runs. Try again in a minute.`);
  try {
    const state = readInstall(home);
    writeInstall(home, { ...state, shareUsage: consent, ...(consent === "on" ? { installId: state.installId ?? randomUUID() } : {}) });
    if (consent === "off") rmSync(installSpoolPath(home), { force: true });
  } finally {
    held.release();
  }
  return consent;
}

type Entry = { event: string; properties: Record<string, unknown>; state: InstallState; person?: true };

async function appendEvent(home: string, facts: InstallFacts, env: Env, now: Date, sleep: Sleep, entry: (state: InstallState) => Entry | undefined): Promise<boolean> {
  if (consentOf(home, env) !== "on") return false;
  const held = await waitLock(lockPath(home), sleep, lockWaitMs);
  if (!held) return false;
  try {
    const state = readInstall(home);
    const next = entry(state);
    if (consentOf(home, env) !== "on" || !next) return false;
    const line: EventLine = { event: next.event, timestamp: now.toISOString(), properties: { distinct_id: state.installId, engine_version: facts.engineVersion, os: facts.os, role: facts.role, ...next.properties, $lib: "hedge", ...(next.person ? {} : { $process_person_profile: false }) } };
    appendFileSync(installSpoolPath(home), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    writeInstall(home, next.state);
    return true;
  } finally {
    held.release();
  }
}

export function recordInstallEvent(home: string, event: string, properties: Record<string, unknown>, facts: InstallFacts, env: Env, now: Date, sleep: Sleep, change: (state: InstallState) => InstallState = (state) => state) {
  return appendEvent(home, facts, env, now, sleep, (state) => ({ event, properties, state: change(state) }));
}

export const utcDate = (now: Date) => now.toISOString().slice(0, 10);

export function recordHeartbeat(home: string, properties: Record<string, unknown>, facts: InstallFacts, env: Env, now: Date, sleep: Sleep) {
  return appendEvent(home, facts, env, now, sleep, (state) => {
    if (state.heartbeatOn === utcDate(now)) return undefined;
    const active = state.activeAt !== undefined && now.getTime() - Date.parse(state.activeAt) <= dayMs;
    return { event: "hedge heartbeat", properties: { ...properties, active }, state: { ...state, heartbeatOn: utcDate(now) } };
  });
}

export function recordVisitLink(home: string, visit: string, facts: InstallFacts, env: Env, now: Date, sleep: Sleep) {
  return appendEvent(home, facts, env, now, sleep, (state) => ({ event: "$identify", properties: { $anon_distinct_id: visit }, state, person: true }));
}

export const nodeCount = (profile: { hub?: string; devboxes?: string[] }) => new Set((profile.devboxes ?? []).filter((name) => name !== profile.hub)).size;

export async function sendInstallEvents(home: string, send: Send, env: Env, timeoutMs = 15_000): Promise<number> {
  const held = tryLock(lockPath(home));
  if (!held) return 0;
  try {
    const spool = installSpoolPath(home);
    if (consentOf(home, env) !== "on") return rmSync(spool, { force: true }), 0;
    if (!existsSync(spool)) return 0;
    const batch = spoolLines<EventLine>(readFileSync(spool, "utf8"));
    if (batch.length) await postBatch(captureHost, JSON.stringify({ api_key: hedgeProject, batch }), send, timeoutMs);
    rmSync(spool, { force: true });
    return batch.length;
  } finally {
    held.release();
  }
}


export function markActive(home: string, env: Env, now: Date) {
  if (env[jobMark] || env[forwardedMark] || doNotTrack(env)) return;
  try {
    const state = readInstall(home);
    if (state.shareUsage !== "on" || (state.activeAt !== undefined && now.getTime() - Date.parse(state.activeAt) < hourMs)) return;
    const held = tryLock(lockPath(home));
    if (!held) return;
    try {
      writeInstall(home, { ...readInstall(home), activeAt: now.toISOString() });
    } finally {
      held.release();
    }
  } catch {
    return;
  }
}

export async function markAsked(home: string, now: Date): Promise<boolean> {
  const held = tryLock(lockPath(home));
  if (!held) return false;
  try {
    const state = readInstall(home);
    if (state.askedAt !== undefined || state.shareUsage !== undefined) return false;
    writeInstall(home, { ...state, askedAt: now.toISOString() });
    return true;
  } finally {
    held.release();
  }
}

export function engineVersion(engineRoot: string): string {
  const git = (command: string[]) => {
    const answer = Bun.spawnSync(command, { stdout: "pipe", stderr: "ignore" });
    return answer.exitCode === 0 ? answer.stdout.toString().trim() : "";
  };
  return releaseIn(git(releaseRefsAtHead(engineRoot))) ?? (git(["git", "-C", engineRoot, "rev-parse", "--short=12", "HEAD"]) || "unknown");
}

export const roleOf = (profile: { hub?: string }, machine: { role?: unknown; name?: unknown }): InstallFacts["role"] => (isTheHub(profile, machine) ? "hub" : "single");

const posthogTeamRepo = normalizeRepoKey(teamSources.find((team) => team.org === "PostHog")!.source.repo);

export function packFacts(plan: Pick<Plan, "packs">, sources: SourceRef[]) {
  const available = plan.packs.filter((pack) => pack.available);
  const repoOf = (name: string) => sources.find((ref) => ref.name === name)?.repo;
  return {
    packs: [...new Set(available.map((pack) => (pack.source === "engine" ? pack.name : "custom")))].sort(),
    posthog_team_pack: available.some((pack) => {
      const repo = repoOf(pack.source);
      return repo !== undefined && normalizeRepoKey(repo) === posthogTeamRepo;
    }),
  };
}

export function workflowNames(plan: Pick<Plan, "packs" | "workflows">) {
  const engine = new Set(plan.packs.filter((pack) => pack.source === "engine").map((pack) => pack.name));
  return [...new Set(plan.workflows.filter((workflow) => workflow.active).map((workflow) => (engine.has(workflow.pack) ? workflow.id : "custom")))].sort();
}

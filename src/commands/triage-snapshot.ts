import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MachineFile, Profile } from "../pack/types.ts";
import { loadMachine, loadProfile } from "../profile/profile.ts";
import { readLedger } from "../reconciler/ledger.ts";
import { defaultSources, engineRepo } from "../setup/defaults.ts";
import { failurePath, timingsPath, transcriptPath, type SetupFailure, type SetupTimings, type TimedStep } from "./triage-record.ts";

/** What hedge triage read from this machine, each input once, and whether that proves a report of it names no private pack source. */
export type Snapshot = { machine?: MachineFile; profile?: Profile; failure?: SetupFailure; timings?: SetupTimings; sources: Source[]; transcript: string[]; teamFree: boolean };

type Source = { name: string; repo: string };

type Draft = { sources: Source[]; packs: string[]; engine?: string };

const publicRepos = new Set([engineRepo, ...defaultSources.map((source) => source.repo), "login/device"].map((repo) => repo.toLowerCase()));

const repoShapes = [/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/]+\/+([^\s/:@]+)\/([^\s/?#]+)/gi, /(?<![\w.-])[\w.-]+@[\w.-]+:\/*([^\s/:@]+)\/([^\s/?#]+)/g, /(?<![\w.~/@\\%-])([A-Za-z0-9][\w.-]*)\/([\w.-]+)/g];

/** Reads the inputs of a triage report. Any input that exists but does not read or parse leaves the snapshot unproven. */
export async function readSnapshot(home: string, engineRoot: string, env: Record<string, string | undefined>): Promise<Snapshot> {
  let unreadable = false;
  const strictly = async <T>(read: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch {
      unreadable = true;
      return undefined;
    }
  };
  const machine = await strictly(() => loadMachine(home));
  const profile = machine?.profileDir ? await strictly(() => loadProfile(machine.profileDir!)) : undefined;
  const draft = await strictly(() => draftOf(machine));
  const failure = await strictly(() => readRecord(failurePath(home), asFailure));
  const timings = await strictly(() => readRecord(timingsPath(home), asTimings));
  const log = (await strictly(() => readText(transcriptPath(home)))) ?? "";
  const ledger = await strictly(() => readLedger(home));
  const enginePacks = await strictly(() => readdirSync(join(engineRoot, "packs")));
  const sources = [...(profile?.sources ?? []), ...(draft?.sources ?? [])];
  const packs = [...(ledger?.steps ?? []), ...(ledger?.human ?? [])].map((step) => step.pack).concat(profile?.packs ?? [], draft?.packs ?? []);
  const engines = [profile?.engine.repo, draft?.engine].filter((repo) => repo !== undefined);
  const given = env.HEDGE_PROFILE_DIR;
  const teamFree =
    !unreadable &&
    sources.every((source) => defaultSources.some((known) => known.name === source.name && known.repo === source.repo)) &&
    packs.every((pack) => enginePacks?.includes(pack)) &&
    engines.every((repo) => repo === engineRepo) &&
    [log, failure?.text ?? "", timings?.text ?? ""].every(namesOnlyPublicRepos) &&
    (!given || (machine?.profileDir !== undefined && resolve(given) === resolve(machine.profileDir)));
  return { ...(machine ? { machine } : {}), ...(profile ? { profile } : {}), ...(failure ? { failure: failure.value } : {}), ...(timings ? { timings: timings.value } : {}), sources, transcript: log ? log.replace(/\n$/, "").split("\n") : [], teamFree };
}

function namesOnlyPublicRepos(text: string) {
  if (/--team/i.test(text)) return false;
  const trim = (part: string) => part.replace(/[.,;:!?'"`)\]}>]+$/, "").replace(/\.git$/i, "");
  return repoShapes.every((shape) => [...text.matchAll(shape)].every(([, owner, repo]) => publicRepos.has(`${owner}/${trim(repo!)}`.toLowerCase())));
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

function readRecord<T>(path: string, shape: (value: Record<string, unknown>) => T): { value: T; text: string } | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${path} is not a record`);
  return { value: shape(parsed), text: JSON.stringify(parsed) };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";

function asFailure(file: Record<string, unknown>): SetupFailure {
  if (!isText(file.at) || !isText(file.error) || !(file.step === undefined || isText(file.step))) throw new Error("not a setup failure");
  return { at: file.at, error: file.error, ...(file.step === undefined ? {} : { step: file.step }) };
}

function asTimings(file: Record<string, unknown>): SetupTimings {
  if (!Array.isArray(file.steps) || !file.steps.every((step) => isRecord(step) && isText(step.id))) throw new Error("not setup timings");
  return { ...(isText(file.started) ? { started: file.started } : {}), ...(isText(file.usable) ? { usable: file.usable } : {}), steps: file.steps as TimedStep[] };
}

function draftOf(machine: MachineFile | undefined): Draft {
  const draft = (machine?.setup?.draft ?? {}) as Record<string, unknown>;
  const sources = draft.sources ?? [];
  const packs = draft.packs ?? [];
  const engine = draft.engine;
  if (!Array.isArray(sources) || !sources.every((source) => isRecord(source) && isText(source.name) && isText(source.repo))) throw new Error("draft sources are not a list of sources");
  if (!Array.isArray(packs) || !packs.every(isText)) throw new Error("draft packs are not a list of names");
  if (engine !== undefined && !(isRecord(engine) && isText(engine.repo))) throw new Error("draft engine has no repo");
  return { sources: sources as Draft["sources"], packs, ...(engine ? { engine: (engine as { repo: string }).repo } : {}) };
}

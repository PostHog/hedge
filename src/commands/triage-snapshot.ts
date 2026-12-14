import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MachineFile, PackManifest, Profile } from "../pack/types.ts";
import { profileFile } from "../legacy.ts";
import { checkMachine, machinePath, profileFrom } from "../profile/profile.ts";
import { asLedger } from "../reconciler/ledger.ts";
import { checkParents } from "../files/install.ts";
import { defaultSources, engineRepo } from "../setup/defaults.ts";
import { parseManifest } from "../pack/manifest.ts";
import { profileRepoName, profileRepoPrompt } from "../setup/profile.ts";
import { shareUsagePrompt } from "../setup/share-usage.ts";
import { usageDocs } from "../usage/install.ts";
import { contextRepoSetting } from "../reconciler/resolve.ts";
import { escape } from "./triage-redact.ts";
import { failurePath, timingsPath, transcriptPath, type SetupFailure, type SetupTimings, type TimedStep } from "./triage-record.ts";

export type Snapshot = { machine?: MachineFile; profile?: Profile; failure?: SetupFailure; timings?: SetupTimings; sources: Source[]; transcript: string[]; records: string[]; contextRepo?: string; teamFree: boolean; fingerprint: string };

type Source = { name: string; repo: string };

type Draft = { sources: Source[]; packs: string[]; engine?: string };

const publicRepos = new Set([engineRepo, ...defaultSources.map((source) => source.repo)].map((repo) => repo.toLowerCase()));
const githubHosts = new Set(["github.com", "www.github.com", "ssh.github.com", "raw.githubusercontent.com"]);
const onGitHub = (host: string, slug: string, also: string) => githubHosts.has(host.toLowerCase()) && (publicRepos.has(slug) || slug === also);

const hedgePrompts = ["  Turn it on? (Y/n) ", "  Turn it on? (y/N) ", "  Go ahead? (Y/n) ", "  Go ahead? (Y/n, or type another name for your profile repo) ", profileRepoPrompt, shareUsagePrompt];
const answeredHedgePrompt = (line: string) => hedgePrompts.some((prompt) => line.startsWith(prompt) && /^(?:y|yes|n|no)?$/i.test(line.slice(prompt.length)));
const hedgeLines = new Set([`  Every event and field: ${usageDocs}`]);
const withoutHedgeLines = (log: string) => log.split("\n").map((line) => (answeredHedgePrompt(line) || hedgeLines.has(line) ? "" : line)).join("\n");
const codexRefreshEndpoint = /(?<=^  (?:Codex is signed in, but its test request failed|Codex's test request failed): Failed to refresh token: error sending request for url \()https:\/\/auth\.openai\.com\/oauth\/token(?=\)[.:,]?(?:\s|$))/gm;
const wholeWord = (repo: string) => new RegExp(`(?<=^|\\s)${escape(repo)}(?=[.,;:!?'"\`)\\]}>]*(?:\\s|$))`, "gi");
const setupOrigin = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\.git$/;

const trim = (part: string) => part.replace(/(?<![.,;:!?'"`)\]}>])[.,;:!?'"`)\]}>]+$/, "").replace(/\.git$/i, "");

const repoShapes: Array<[RegExp, (host: string, slug: string, whole: string) => boolean]> = [
  [/(?<![a-z0-9+./-])[a-z][a-z0-9+.-]*:\/\/(?:[^\s/\\@]*@)?([^\s/\\:@]+)(?::\d*)?\/+([^\s/:@]+)\/([^\s/?#]+)\S*/gi, (host, slug, whole) => /^[^/]*\/\/[^/]*\/+[^/]+\/[^/?#]+(?:\/(?:issues|pull)\/\d+(?:#issuecomment-\d+)?|\/issues\/new)?\/?$/.test(trim(whole)) && onGitHub(host, slug, /^https:/i.test(whole) ? "login/device" : "")],
  [/(?<![\w.-])[\w.-]+@([\w.-]+):\/*([^\s/:@]+)\/([^\s/?#]+)\S*/g, (host, slug, whole) => /^[^:]*:\/*[^/]+\/[^/?#]+\/?$/.test(trim(whole)) && onGitHub(host, slug, "")],
  [/(?<![\w.~/@\\%-])()([A-Za-z0-9][\w.-]*)\/([\w.-]+)/g, (_host, slug) => publicRepos.has(slug)],
];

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
  const linked = () => void (unreadable = true);
  const machineText = await strictly(() => readText(machinePath(home), linked));
  const machine = machineText === undefined ? undefined : await strictly(() => checkMachine(JSON.parse(withoutMark(machineText)), machinePath(home)));
  const profileText = machine?.profileDir ? await strictly(() => readText(profileFile(machine.profileDir!), linked)) : undefined;
  if (machine?.profileDir && profileText === undefined) unreadable = true;
  const aboutMe = machine?.profileDir ? await strictly(() => readText(join(machine.profileDir!, "about-me.md"), linked)) : undefined;
  const profile = profileText === undefined ? undefined : await strictly(() => ({ ...profileFrom(asRecord(JSON.parse(withoutMark(profileText))), machine!.profileDir!), ...(aboutMe === undefined ? {} : { aboutMe }) }));
  const profileSeen = await strictly(() => JSON.stringify(profile));
  for (const list of [profile?.devboxes, machine?.devboxes]) if (list !== undefined && !(Array.isArray(list) && list.every((name) => isText(name) && name.isWellFormed()))) unreadable = true;
  const draft = await strictly(() => draftOf(machine));
  if (draft?.whole === false) unreadable = true;
  const failure = await strictly(() => readRecord(failurePath(home), asFailure, linked));
  const timings = await strictly(() => readRecord(timingsPath(home), asTimings, linked));
  if (failure?.exact === false || timings?.exact === false) unreadable = true;
  const log = (await strictly(() => readText(transcriptPath(home), linked))) ?? "";
  await strictly(() => checkParents(home, ".local/state/hedge/steps.json"));
  const ledgerText = await strictly(() => readText(join(home, ".local/state/hedge/steps.json"), linked));
  const ledger = await strictly(() => (ledgerText === undefined ? { steps: [], human: [] } : (asLedger(JSON.parse(ledgerText)) ?? fail("the apply ledger is not a Hedge step ledger"))));
  const packFiles = await strictly(() => enginePackFolders(engineRoot).map((pack) => [pack, readText(join(engineRoot, "packs", pack, "pack.json"), linked), kindAt(join(engineRoot, "packs", pack, "pack.ts"), linked)] as const));
  const enginePacks = await strictly(() => (packFiles ?? []).flatMap(([pack, json, code]) => (json !== undefined && code !== undefined ? fail(`pack ${pack} has both pack.json and pack.ts`) : json !== undefined ? namesIn(pack, parseManifest(JSON.parse(json), join(engineRoot, "packs", pack, "pack.json"))) : [])));
  const ledgerStrings = await strictly(() => [...(ledger?.steps ?? []), ...(ledger?.human ?? [])].flatMap((step) => [step.id, waitsOn(step)]).concat((ledger?.human ?? []).map((step) => step.undo)).join("\n"));
  const contextSetting = profile?.settings[contextRepoSetting];
  const contextRepo = isText(contextSetting) ? contextSetting : undefined;
  const profileStrings = await strictly(() => (profile ? textsIn({ ...profile, dir: "", aboutMe: "", settings: { ...profile.settings, ...(contextRepo === undefined ? {} : { [contextRepoSetting]: "" }) } }).map((text) => text.replace(/^refs\/(?:heads|tags)\//, "")).join("\n") : ""));
  const secrets = await strictly(() => folders(join(home, ".config/hedge/secrets")));
  const teams = await strictly(() => readText(join(home, ".config/hedge/teams.json"), linked));
  const noTeams = await strictly(() => teams === undefined || isEmptyList(JSON.parse(teams)));
  const sources = [...(profile?.sources ?? []), ...(draft?.sources ?? [])];
  const packs = [...(ledger?.steps ?? []), ...(ledger?.human ?? [])].map((step) => step.pack).concat(profile?.packs ?? [], draft?.packs ?? [], secrets ?? []);
  const engines = [profile?.engine.repo, draft?.engine].filter((repo) => repo !== undefined);
  const given = env.HEDGE_PROFILE_DIR;
  const teamFree =
    !unreadable &&
    sources.every((source) => defaultSources.some((known) => known.name === source.name && known.repo === source.repo)) &&
    packs.every((pack) => enginePacks?.includes(pack)) &&
    engines.every((repo) => repo === engineRepo) &&
    noTeams === true &&
    (!given || (machine?.profileDir !== undefined && resolve(given) === resolve(machine.profileDir)));
  const records = [failure?.text ?? "", timings?.text ?? "", ledgerStrings ?? "", profileStrings ?? "", (machine?.setup?.done ?? []).join("\n")];
  const fingerprint = JSON.stringify([machineText, profileText, profileSeen, failure, timings, log, ledgerText, enginePacks, packFiles, secrets, teams, given, unreadable]);
  return { ...(machine ? { machine } : {}), ...(profile ? { profile } : {}), ...(failure ? { failure: failure.value } : {}), ...(timings ? { timings: timings.value } : {}), sources, transcript: log ? log.replace(/\n$/, "").split("\n") : [], records, ...(contextRepo === undefined ? {} : { contextRepo }), teamFree, fingerprint };
}

export function defaultProfileRepo(origin: string | undefined) {
  const [, owner, name] = origin?.match(setupOrigin) ?? [];
  return owner && name?.toLowerCase() === profileRepoName(owner) ? `${owner}/${name}` : undefined;
}

export function transcriptNamesOnlyPublicRepos(transcript: string[], profileRepo: string | undefined) {
  const log = withoutHedgeLines(transcript.join("\n"));
  return !/--team/i.test(log) && namesOnlyPublicRepos((profileRepo ? log.replace(wholeWord(profileRepo), "") : log).replace(codexRefreshEndpoint, ""));
}

export function namesOnlyPublicRepos(text: string) {
  if (/--team/i.test(text)) return false;
  let rest = text;
  for (const [shape, allowed] of repoShapes) {
    for (const [whole, host, owner, repo] of rest.matchAll(shape)) if (!allowed(host!, `${owner}/${trim(repo!)}`.toLowerCase(), whole)) return false;
    rest = rest.replace(shape, shape === repoShapes[2]![0] ? " " : "x");
    if (/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/]*\/\S/i.test(rest)) return false;
    rest = rest.replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//gi, "x");
  }
  return true;
}

const absent = (error: unknown) => ["ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "");

function readText(path: string, linked: () => void): string | undefined {
  const entry = entryAt(path);
  if (!entry) return undefined;
  if (!entry.isFile()) linked();
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(file).isFile()) fail(`${path} is not a regular file`);
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

function kindAt(path: string, linked: () => void) {
  const entry = entryAt(path);
  if (entry && !entry.isFile()) linked();
  return entry ? "file" : undefined;
}

function entryAt(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

const waitsOn = (step: object) => {
  const after = (step as { after?: unknown }).after;
  return after === undefined ? "" : isText(after) ? after : fail("a ledger step waits on a value that is not a step id");
};

const fail = (message: string): never => {
  throw new Error(message);
};

function enginePackFolders(engineRoot: string) {
  if (!lstatSync(join(engineRoot, "packs")).isDirectory()) fail("the engine's packs folder is not a folder");
  return folders(join(engineRoot, "packs"));
}

function folders(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function readRecord<T>(path: string, shape: (value: Record<string, unknown>) => { value: T; exact: boolean }, linked: () => void): { value: T; exact: boolean; text: string; raw: string } | undefined {
  const text = readText(path, linked);
  if (text === undefined) return undefined;
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${path} is not a record`);
  return { ...shape(parsed), text: textsIn(parsed).join("\n"), raw: text };
}

const textsIn = (value: unknown): string[] => (isText(value) ? [value] : Array.isArray(value) ? value.flatMap(textsIn) : isRecord(value) ? Object.entries(value).flatMap(([key, item]) => [key, ...textsIn(item)]) : [String(value)]);

const namesIn = (pack: string, manifest: PackManifest) => (manifest.name === pack && !manifest.served ? [pack, ...(manifest.aliases ?? []).map((alias) => alias.name)] : fail(`pack ${pack} has no manifest of that name that Hedge can load`));

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const asRecord = (value: unknown) => (isRecord(value) ? value : fail("the profile is not a record"));
const isText = (value: unknown): value is string => typeof value === "string";
const withoutMark = (text: string) => text.replace(/^\uFEFF/, "");
const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

function asFailure(file: Record<string, unknown>): { value: SetupFailure; exact: boolean } {
  if (!isText(file.at) || !isText(file.error)) throw new Error("not a setup failure");
  return { value: { at: file.at, error: file.error, ...(isText(file.step) ? { step: file.step } : {}) }, exact: file.step === undefined || isText(file.step) };
}

function asTimings(file: Record<string, unknown>): { value: SetupTimings; exact: boolean } {
  if (!Array.isArray(file.steps)) throw new Error("not setup timings");
  const valid = (step: unknown): step is TimedStep => isRecord(step) && isText(step.id) && ["title", "start", "end", "outcome", "error"].every((key) => step[key] === undefined || isText(step[key])) && (step.blocked === undefined || typeof step.blocked === "boolean");
  const steps = file.steps.filter(valid);
  return { value: { ...(isText(file.started) ? { started: file.started } : {}), ...(isText(file.usable) ? { usable: file.usable } : {}), steps }, exact: steps.length === file.steps.length && (file.started === undefined || isText(file.started)) && (file.usable === undefined || file.usable === null || isText(file.usable)) };
}

function draftOf(machine: MachineFile | undefined): Draft & { whole: boolean } {
  const draft = (machine?.setup?.draft ?? {}) as Record<string, unknown>;
  const { sources = [], packs = [], engine } = draft;
  const named = (Array.isArray(sources) ? sources : []).filter((source): source is Source => isRecord(source) && isText(source.name) && isText(source.repo) && source.name.isWellFormed() && source.repo.isWellFormed());
  const pinned = isRecord(engine) && isText(engine.repo) ? engine.repo : undefined;
  const whole = Array.isArray(sources) && named.length === sources.length && Array.isArray(packs) && packs.every(isText) && (engine === undefined || pinned !== undefined);
  return { sources: named, packs: Array.isArray(packs) ? packs.filter(isText) : [], ...(pinned === undefined ? {} : { engine: pinned }), whole };
}

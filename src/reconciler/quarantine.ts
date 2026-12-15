import { existsSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { checkParents, inside, ownedTargets } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { repoHash } from "../pack/source-policy.ts";
import { pinnedCopies, sourceCache } from "../pack/sources.ts";
import { trustClasses, type Plan, type Quarantine, type SourceOrigin } from "../pack/types.ts";

const ownersPath = ".local/state/hedge/source-owners.json";

export type Owner = SourceOrigin & { source: string; destination?: string };
export type RetiredOwner = Owner & { pack?: string };
export type JobRunner = "cron" | "service" | "t3";
export type JobRunnerRecord = JobRunner | JobRunner[];
export type Owners = {
  version: 1;
  packs: Record<string, Owner>;
  sources?: Record<string, Owner>;
  retired?: RetiredOwner[];
  unknown?: string[];
  jobs: Record<string, string>;
  jobRunners?: Record<string, JobRunnerRecord>;
  scripts?: Record<string, string>;
  skills?: Record<string, string[]>;
  composite?: Record<string, string[]>;
  upstreams?: Record<string, string[]>;
  pendingUpstreams?: string[];
};

export const ownerKey = (origin: Pick<SourceOrigin, "repoKey" | "commitSha">) => `${origin.repoKey}\0${origin.commitSha}`;

const isOwner = (value: unknown): value is Owner => {
  const owner = value as Partial<Owner> | null;
  return typeof owner === "object" && owner !== null && typeof owner.source === "string" && trustClasses.includes(owner.trustClass as never) && typeof owner.repoKey === "string" && typeof owner.commitSha === "string" && (owner.destination === undefined || typeof owner.destination === "string");
};

const isRetiredOwner = (value: unknown): value is RetiredOwner => isOwner(value) && ((value as Partial<RetiredOwner>).pack === undefined || typeof (value as Partial<RetiredOwner>).pack === "string");

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const isJobRunner = (value: unknown): value is JobRunner => value === "cron" || value === "service" || value === "t3";
const isJobRunnerRecord = (value: unknown): value is JobRunnerRecord => isJobRunner(value) || (Array.isArray(value) && value.length > 0 && value.every(isJobRunner));
const runnersOf = (value: JobRunnerRecord | undefined): JobRunner[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const runnerOf = (job: Plan["jobs"][number]): JobRunner =>
  job.runner === "t3" ? "t3" : "every" in job.schedule && job.schedule.every === "always" ? "service" : "cron";

export async function readOwners(home: string): Promise<Owners | undefined> {
  await checkParents(home, ownersPath);
  const path = inside(home, ownersPath);
  const info = await lstat(path).catch(() => undefined);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`${ownersPath} must be a regular file`);
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<Owners>;
  const records = (list: unknown, check: (item: unknown) => boolean) => typeof list === "object" && list !== null && !Array.isArray(list) && Object.values(list).every(check);
  if (
    value.version !== 1 ||
    !records(value.packs, isOwner) ||
    (value.sources !== undefined && !records(value.sources, isOwner)) ||
    (value.retired !== undefined && (!Array.isArray(value.retired) || !value.retired.every(isRetiredOwner))) ||
    (value.unknown !== undefined && !isStringList(value.unknown)) ||
    !records(value.jobs, (pack) => typeof pack === "string") ||
    (value.jobRunners !== undefined && !records(value.jobRunners, isJobRunnerRecord)) ||
    (value.scripts !== undefined && !records(value.scripts, (pack) => typeof pack === "string")) ||
    (value.skills !== undefined && !records(value.skills, isStringList)) ||
    (value.composite !== undefined && !records(value.composite, isStringList)) ||
    (value.upstreams !== undefined && !records(value.upstreams, isStringList)) ||
    (value.pendingUpstreams !== undefined && !isStringList(value.pendingUpstreams))
  ) {
    throw new Error(`${ownersPath} is not a Hedge record of pack sources`);
  }
  return value as Owners;
}

export async function saveOwners(home: string, owners: Owners, previous: Owners | undefined) {
  if (Bun.deepEquals(owners, previous) || (!previous && !Object.keys(owners.packs).length && !Object.keys(owners.sources ?? {}).length && !(owners.retired?.length ?? 0) && !(owners.unknown?.length ?? 0) && !(owners.pendingUpstreams?.length ?? 0))) return;
  await checkParents(home, ownersPath);
  await mkdir(dirname(inside(home, ownersPath)), { recursive: true, mode: 0o700 });
  await writePrivateFile(inside(home, ownersPath), JSON.stringify(owners, null, 2) + "\n");
}

export const sameDestination = (owner: Owner, source: { source: string; repoKey: string; destination?: string }) =>
  source.source === owner.source && source.repoKey === owner.repoKey && (owner.repoKey.startsWith("github:") || (owner.destination !== undefined && source.destination === owner.destination));

const sameCommit = (owner: Owner, origin: SourceOrigin | undefined) =>
  origin !== undefined && origin.repoKey === owner.repoKey && origin.commitSha === owner.commitSha;

const present = (plan: Plan, name: string, owner: Owner, unapproved?: ReadonlySet<string>) =>
  plan.packs.some(
    (pack) =>
      pack.name === name &&
      ((pack.available && (!unapproved?.has(ownerKey(owner)) || sameCommit(owner, pack.origin))) ||
        (!unapproved?.has(ownerKey(owner)) && (plan.unreachable ?? []).some((source) => sameDestination(owner, source)))),
  );

const sourcePresent = (plan: Plan, name: string, owner: Owner, unapproved?: ReadonlySet<string>) =>
  (plan.thirdPartySources ?? []).some((source) => source.source === name && (!unapproved?.has(ownerKey(owner)) || sameCommit(owner, source.origin))) ||
  (!unapproved?.has(ownerKey(owner)) && (plan.unreachable ?? []).some((source) => sameDestination(owner, source)));

const outOfReach = (plan: Plan) => new Set(plan.packs.filter((pack) => !pack.available && (pack.reason ?? "").startsWith("not found; unreachable")).map((pack) => pack.name));

const retiredId = (owner: RetiredOwner) => `${owner.source}\0${owner.pack ?? ""}\0${ownerKey(owner)}`;

export function nextOwners(
  plan: Plan,
  previous: Owners | undefined,
  kept: string[],
  keptSources: string[] = [],
  unapproved?: ReadonlySet<string>,
  keepRetired = false,
  unreachedRunners?: ReadonlySet<JobRunner>,
  unknownSources: string[] = [],
  unconfirmedCleanup = false,
  pendingUpstreams: string[] = [],
): Owners {
  const hasOutage = Boolean(plan.unreachable?.length);
  const retainPrior = hasOutage || unconfirmedCleanup;
  const gatedRepos = new Set((plan.gated ?? []).map((source) => source.repoKey));
  const packs: Record<string, Owner> = {};
  const out = outOfReach(plan);
  for (const [name, owner] of Object.entries(previous?.packs ?? {})) {
    if ((owner.trustClass === "third-party" ? present(plan, name, owner, unapproved) : out.has(name)) || kept.includes(name)) packs[name] = owner;
  }
  const retiredMap = new Map<string, RetiredOwner>();
  const addRetired = (owner: RetiredOwner) => retiredMap.set(retiredId(owner), owner);
  const availablePacks = new Set(plan.packs.filter((pack) => pack.available).map((pack) => pack.name));
  const cleanedRetired = new Set<string>();
  for (const owner of previous?.retired ?? []) {
    const revoked = unapproved?.has(ownerKey(owner)) || gatedRepos.has(owner.repoKey);
    if ((retainPrior || keepRetired) && (keepRetired || !revoked)) addRetired(owner);
    else if (!keepRetired && revoked && owner.pack && availablePacks.has(owner.pack)) cleanedRetired.add(owner.pack);
  }
  for (const pack of plan.packs) {
    if (!pack.available || !pack.origin) continue;
    const prev = previous?.packs[pack.name];
    if (retainPrior && prev?.trustClass === "third-party" && !sameCommit(prev, pack.origin)) {
      const revoked = unapproved?.has(ownerKey(prev)) || gatedRepos.has(prev.repoKey);
      if (keepRetired || !revoked) addRetired({ ...prev, pack: pack.name });
    }
    const destination = plan.thirdPartySources?.find((source) => source.source === pack.source)?.destination;
    packs[pack.name] = { source: pack.source, ...pack.origin, ...(destination ? { destination } : {}) };
  }
  const sources: Record<string, Owner> = {};
  for (const [name, owner] of Object.entries(previous?.sources ?? {})) {
    if ((owner.trustClass === "third-party" && sourcePresent(plan, name, owner, unapproved)) || keptSources.includes(name)) sources[name] = owner;
  }
  for (const source of plan.thirdPartySources ?? []) {
    const prev = previous?.sources?.[source.source];
    if (retainPrior && prev?.trustClass === "third-party" && !sameCommit(prev, source.origin)) {
      const revoked = unapproved?.has(ownerKey(prev)) || gatedRepos.has(prev.repoKey);
      if (keepRetired || !revoked) addRetired(prev);
    }
    sources[source.source] = { source: source.source, ...source.origin, ...(source.destination ? { destination: source.destination } : {}) };
  }
  const retired = [...retiredMap.values()];
  const carried = (record: Record<string, string> | undefined, current: Array<readonly [string, string]>) =>
    Object.fromEntries([...Object.entries(record ?? {}).filter(([, pack]) => !cleanedRetired.has(pack)), ...current].filter(([, pack]) => Object.hasOwn(packs, pack)));
  const jobs = carried(previous?.jobs, plan.jobs.map((job) => [job.id, job.pack] as const));
  const currentRunners = new Map(plan.jobs.map((job) => [job.id, runnerOf(job)] as const));
  const jobRunners: Record<string, JobRunnerRecord> = {};
  for (const id of Object.keys(jobs)) {
    const pack = jobs[id]!;
    const current = currentRunners.get(id);
    const prev = cleanedRetired.has(pack) ? [] : runnersOf(previous?.jobRunners?.[id]);
    const retained = prev.filter((runner) => current === undefined || hasOutage || keepRetired || unreachedRunners?.has(runner));
    const combined = [...new Set([...retained, ...(current ? [current] : [])])];
    if (combined.length === 1) jobRunners[id] = combined[0]!;
    else if (combined.length > 1) jobRunners[id] = combined;
  }
  const scripts = carried(previous?.scripts, (plan.t3ProjectScripts ?? []).map((script) => [t3ScriptId(script.pack, script.id), script.pack] as const));
  const mergeTargets = (prevRecord: Record<string, string[]> | undefined, nextRecord: Record<string, string[]> | undefined, allowProfile: boolean, keepOnIncomplete = false) => {
    const outRecord: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(prevRecord ?? {})) {
      if ((name === "profile" ? !allowProfile : !Object.hasOwn(packs, name))) continue;
      if (name === "profile" ? hasOutage : !availablePacks.has(name) || kept.includes(name) || (keepOnIncomplete && keepRetired) || (hasOutage && !cleanedRetired.has(name))) outRecord[name] = list;
    }
    for (const [name, list] of Object.entries(nextRecord ?? {})) {
      if (name === "profile" ? !allowProfile : !Object.hasOwn(packs, name)) continue;
      outRecord[name] = outRecord[name] ? [...new Set([...outRecord[name]!, ...list])].sort() : list;
    }
    return outRecord;
  };
  const skills = mergeTargets(previous?.skills, plan.packSkills, true);
  const composite = mergeTargets(previous?.composite, plan.packComposite, false);
  const upstreams = mergeTargets(previous?.upstreams, plan.packUpstreams, false, true);
  const gatedNames = new Set((plan.gated ?? []).map((source) => source.source));
  const recovered = !hasOutage && !keepRetired && !unconfirmedCleanup && !(plan.unloaded?.length);
  const isSkillsOnly = (name: string) => Boolean(plan.thirdPartySources?.find((source) => source.source === name)?.skillsOnly);
  const hasOwnership = (name: string) => Object.values(packs).some((owner) => owner.source === name) || (Object.hasOwn(sources, name) && isSkillsOnly(name));
  const unknown = [...new Set(unknownSources.filter((name) => !recovered || gatedNames.has(name) || !hasOwnership(name)))];
  const pending = [...new Set(pendingUpstreams)].sort();
  return {
    version: 1,
    packs,
    ...(Object.keys(sources).length ? { sources } : {}),
    ...(retired.length ? { retired } : {}),
    ...(unknown.length ? { unknown } : {}),
    jobs,
    ...(Object.keys(jobRunners).length ? { jobRunners } : {}),
    scripts,
    ...(Object.keys(skills).length ? { skills } : {}),
    ...(Object.keys(composite).length ? { composite } : {}),
    ...(Object.keys(upstreams).length ? { upstreams } : {}),
    ...(pending.length ? { pendingUpstreams: pending } : {}),
  };
}

export function releasedOwners(owners: Owners, packs: string[], sources: string[] = [], retiredKeys: string[] = [], retiredPacks: string[] = []): Owners {
  const droppedRuntime = new Set([...packs, ...retiredPacks]);
  const kept = (record: Record<string, string> | undefined) => Object.fromEntries(Object.entries(record ?? {}).filter(([, pack]) => !droppedRuntime.has(pack)));
  const jobs = kept(owners.jobs);
  const jobRunners = Object.fromEntries(Object.entries(owners.jobRunners ?? {}).filter(([id]) => Object.hasOwn(jobs, id))) as Record<string, JobRunnerRecord>;
  const nextSources = Object.fromEntries(Object.entries(owners.sources ?? {}).filter(([name]) => !sources.includes(name)));
  const nextRetired = (owners.retired ?? []).filter((owner) => !retiredKeys.includes(ownerKey(owner)));
  const nextSkills = Object.fromEntries(Object.entries(owners.skills ?? {}).filter(([name]) => !packs.includes(name)));
  const nextComposite = Object.fromEntries(Object.entries(owners.composite ?? {}).filter(([name]) => !packs.includes(name)));
  const nextUpstreams = Object.fromEntries(Object.entries(owners.upstreams ?? {}).filter(([name]) => !packs.includes(name)));
  return {
    version: 1,
    packs: Object.fromEntries(Object.entries(owners.packs).filter(([name]) => !packs.includes(name))),
    ...(Object.keys(nextSources).length ? { sources: nextSources } : {}),
    ...(nextRetired.length ? { retired: nextRetired } : {}),
    ...(owners.unknown?.length ? { unknown: owners.unknown } : {}),
    jobs,
    ...(Object.keys(jobRunners).length ? { jobRunners } : {}),
    scripts: kept(owners.scripts),
    ...(Object.keys(nextSkills).length ? { skills: nextSkills } : {}),
    ...(Object.keys(nextComposite).length ? { composite: nextComposite } : {}),
    ...(Object.keys(nextUpstreams).length ? { upstreams: nextUpstreams } : {}),
  };
}

export type Quarantined = { quarantine?: Quarantine; unknown: string[] };

export function quarantineOf(plan: Plan, owners: Owners | undefined, home: string, unapproved?: ReadonlySet<string>): Quarantined {
  const gated = plan.gated ?? [];
  const cache = sourceCache(home);
  const departed = Object.entries(owners?.packs ?? {}).filter(([name, owner]) => owner.trustClass === "third-party" && !present(plan, name, owner, unapproved) && !gated.some((source) => owner.source === source.source));
  const departedSources = Object.entries(owners?.sources ?? {}).filter(([name, owner]) => owner.trustClass === "third-party" && !sourcePresent(plan, name, owner, unapproved) && !gated.some((source) => owner.source === source.source));
  const revokedRetired = (owners?.retired ?? []).filter((owner) => owner.trustClass === "third-party" && (unapproved?.has(ownerKey(owner)) || gated.some((source) => source.repoKey === owner.repoKey)));
  const droppedUpstreams = plan.unreachable?.length
    ? []
    : Object.entries(owners?.upstreams ?? {}).flatMap(([pack, names]) => {
        if (owners?.packs[pack]?.trustClass !== "third-party") return [];
        if (!plan.packs.some((item) => item.name === pack && item.available)) return [];
        const current = new Set(plan.packUpstreams?.[pack] ?? []);
        return names.filter((name) => !current.has(name));
      });
  const pendingUpstreams = owners?.pendingUpstreams ?? [];
  if (!gated.length && !departed.length && !departedSources.length && !revokedRetired.length && !droppedUpstreams.length && !pendingUpstreams.length) return { unknown: [] };
  const held = Object.entries(owners?.packs ?? {}).filter(([, owner]) => owner.trustClass !== "engine" && gated.some((source) => owner.source === source.source));
  const heldSources = Object.entries(owners?.sources ?? {}).filter(([, owner]) => owner.trustClass === "third-party" && gated.some((source) => owner.source === source.source));
  const commitDir = (owner: Pick<SourceOrigin, "repoKey" | "commitSha">) => join(cache, ".verified", repoHash(owner.repoKey), owner.commitSha);
  const packDir = ([name, owner]: [string, Owner]) => join(commitDir(owner), "packs", name);
  const dirs = [
    ...gated.flatMap(({ source }) => [join(cache, source), pinnedCopies(cache, source)]),
    ...[...held, ...departed].map(packDir),
    ...revokedRetired.flatMap((owner) => (owner.pack ? [join(commitDir(owner), "packs", owner.pack)] : [])),
  ];
  const repoDirs = [
    ...new Set([
      ...gated.map((source) => join(cache, ".verified", repoHash(source.repoKey))),
      ...[...held, ...departed, ...heldSources, ...departedSources].map(([, owner]) => commitDir(owner)),
      ...revokedRetired.map(commitDir),
    ]),
  ];
  const keepDirs = [
    ...new Set([
      ...(plan.thirdPartySources ?? []).map((source) => source.dir),
      ...Object.entries(owners?.packs ?? {})
        .filter(([name, owner]) => owner.trustClass === "third-party" && present(plan, name, owner, unapproved) && !gated.some((source) => owner.source === source.source))
        .map(([, owner]) => commitDir(owner)),
      ...Object.entries(owners?.sources ?? {})
        .filter(([name, owner]) => owner.trustClass === "third-party" && sourcePresent(plan, name, owner, unapproved) && !gated.some((source) => owner.source === source.source))
        .map(([, owner]) => commitDir(owner)),
    ]),
  ];
  const packs = [...held, ...departed].map(([name]) => name);
  const retiredPacks = [...new Set(revokedRetired.flatMap((owner) => (owner.pack && !packs.includes(owner.pack) ? [owner.pack] : [])))];
  const cleanupPacks = [...packs, ...retiredPacks];
  const sources = [...heldSources, ...departedSources].map(([name]) => name);
  const retired = [...new Set(revokedRetired.map(ownerKey))];
  const quarantinedPacks = new Set(cleanupPacks);
  const activeTargets = new Set((plan.files ?? []).map((file) => file.target));
  if (plan.unreachable?.length) {
    const out = outOfReach(plan);
    for (const [name, list] of Object.entries(owners?.skills ?? {})) {
      if (quarantinedPacks.has(name)) continue;
      if (name === "profile") {
        for (const target of list) activeTargets.add(target);
        continue;
      }
      const owner = owners?.packs[name];
      if (owner && (owner.trustClass === "third-party" ? present(plan, name, owner, unapproved) : out.has(name) || plan.packs.some((pack) => pack.name === name && pack.available))) {
        for (const target of list) activeTargets.add(target);
      }
    }
  }
  const composite = [
    ...new Set([
      ...packs.flatMap((pack) => owners?.composite?.[pack] ?? []),
      ...revokedRetired.flatMap((owner) => (owner.pack ? (owners?.composite?.[owner.pack] ?? []) : [])),
    ]),
  ];
  const targets = [
    ...new Set([
      ...cleanupPacks.flatMap((pack) => (owners?.skills?.[pack] ?? []).filter((target) => !activeTargets.has(target))),
      ...retiredPacks.map((pack) => `.codex/rules/hedge-${pack}.rules`).filter((target) => !activeTargets.has(target)),
      ...composite,
    ]),
  ];
  const upstreams = [...new Set([...cleanupPacks.flatMap((pack) => owners?.upstreams?.[pack] ?? []), ...droppedUpstreams, ...pendingUpstreams])].sort();
  const owned = (record: Record<string, string> | undefined) => Object.entries(record ?? {}).filter(([, pack]) => cleanupPacks.includes(pack)).map(([id]) => id);
  const jobs = owned(owners?.jobs);
  const runners = owners?.jobRunners;
  const cronJobs = runners ? jobs.filter((id) => !Object.hasOwn(runners, id) || runnersOf(runners[id]).includes("cron")) : undefined;
  const serviceJobs = jobs.filter((id) => runnersOf(runners?.[id]).includes("service"));
  const taskJobs = runners ? jobs.filter((id) => !Object.hasOwn(runners, id) || runnersOf(runners[id]).includes("t3")) : undefined;
  const legacyNames = owners ? new Set(owners.unknown ?? []) : undefined;
  const unknown = gated
    .filter((source) => (!legacyNames || legacyNames.has(source.source)) && (existsSync(join(cache, source.source)) || existsSync(pinnedCopies(cache, source.source)) || existsSync(join(cache, ".verified", repoHash(source.repoKey)))))
    .map((source) => source.source);
  return {
    quarantine: {
      packs,
      ...(retiredPacks.length ? { retiredPacks } : {}),
      ...(sources.length ? { sources } : {}),
      ...(retired.length ? { retired } : {}),
      dirs,
      ...(repoDirs.length ? { repoDirs } : {}),
      ...(keepDirs.length ? { keepDirs } : {}),
      ...(targets.length ? { targets } : {}),
      ...(composite.length ? { composite } : {}),
      ...(upstreams.length ? { upstreams } : {}),
      jobs,
      ...(cronJobs ? { cronJobs } : {}),
      ...(serviceJobs.length ? { serviceJobs } : {}),
      ...(taskJobs ? { taskJobs } : {}),
      scripts: owned(owners?.scripts),
    },
    unknown,
  };
}

const within = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
};

export async function quarantinedTargets(home: string, group: string, quarantine: Quarantine | undefined): Promise<Set<string>> {
  if (!quarantine) return new Set();
  const rules = new Set(quarantine.packs.map((pack) => `.codex/rules/hedge-${pack}.rules`));
  const targets = new Set(quarantine.targets ?? []);
  const repoDirs = quarantine.repoDirs ?? [];
  const keepDirs = quarantine.keepDirs ?? [];
  const inDir = (source: string) =>
    quarantine.dirs.some((dir) => within(dir, source)) ||
    (repoDirs.some((dir) => within(dir, source)) && !keepDirs.some((dir) => within(dir, source)));
  const owned = await ownedTargets(home, group);
  return new Set(owned.filter((entry) => rules.has(entry.target) || targets.has(entry.target) || (entry.source !== undefined && inDir(entry.source))).map((entry) => entry.target));
}

export const quarantinedPack = (plan: Plan) => (pack: string | undefined) =>
  pack !== undefined && Boolean(plan.quarantine?.packs.includes(pack) || plan.quarantine?.retiredPacks?.includes(pack));

export const t3ScriptId = (pack: string, id: string) => `hedge-${pack}-${id}`;

export const quarantinedScript = (plan: Plan) => (id: string) => Boolean(plan.quarantine?.scripts.includes(id));

export function pruneOnly(plan: Plan, quarantine: Quarantine): Plan {
  const packs = plan.packs.map((pack) => ({ ...pack, available: false, reason: "not found; unreachable sources: none while Hedge only removes what held sources set" }));
  const composite = new Set(quarantine.composite ?? []);
  const files = composite.size ? plan.files.filter((file) => composite.has(file.target)) : [];
  return { ...plan, packs, files, config: [], jobs: [], steps: [], checks: [], human: [], t3ProjectScripts: [], quarantine: { ...quarantine, pruneOnly: true } };
}

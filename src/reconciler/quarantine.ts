import { existsSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { checkParents, inside, ownedTargets } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { repoHash } from "../pack/source-policy.ts";
import { sourceCache } from "../pack/sources.ts";
import { trustClasses, type Plan, type Quarantine, type SourceOrigin } from "../pack/types.ts";

const ownersPath = ".local/state/hedge/source-owners.json";

export type Owner = SourceOrigin & { source: string; destination?: string };
export type Owners = { version: 1; packs: Record<string, Owner>; jobs: Record<string, string>; scripts?: Record<string, string> };

const isOwner = (value: unknown): value is Owner => {
  const owner = value as Partial<Owner> | null;
  return typeof owner === "object" && owner !== null && typeof owner.source === "string" && trustClasses.includes(owner.trustClass as never) && typeof owner.repoKey === "string" && typeof owner.commitSha === "string" && (owner.destination === undefined || typeof owner.destination === "string");
};

export async function readOwners(home: string): Promise<Owners | undefined> {
  await checkParents(home, ownersPath);
  const path = inside(home, ownersPath);
  const info = await lstat(path).catch(() => undefined);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`${ownersPath} must be a regular file`);
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<Owners>;
  const records = (list: unknown, check: (item: unknown) => boolean) => typeof list === "object" && list !== null && !Array.isArray(list) && Object.values(list).every(check);
  if (value.version !== 1 || !records(value.packs, isOwner) || !records(value.jobs, (pack) => typeof pack === "string") || (value.scripts !== undefined && !records(value.scripts, (pack) => typeof pack === "string"))) throw new Error(`${ownersPath} is not a Hedge record of pack sources`);
  return value as Owners;
}

export async function saveOwners(home: string, owners: Owners, previous: Owners | undefined) {
  if (Bun.deepEquals(owners, previous) || (!previous && !Object.keys(owners.packs).length)) return;
  await checkParents(home, ownersPath);
  await mkdir(dirname(inside(home, ownersPath)), { recursive: true, mode: 0o700 });
  await writePrivateFile(inside(home, ownersPath), JSON.stringify(owners, null, 2) + "\n");
}

const sameDestination = (owner: Owner, source: { source: string; repoKey: string; destination?: string }) =>
  source.source === owner.source && source.repoKey === owner.repoKey && (owner.repoKey.startsWith("github:") || (owner.destination !== undefined && source.destination === owner.destination));

const present = (plan: Plan, name: string, owner: Owner) =>
  plan.packs.some((pack) => pack.name === name && (pack.available || (plan.unreachable ?? []).some((source) => sameDestination(owner, source))));

const outOfReach = (plan: Plan) => new Set(plan.packs.filter((pack) => !pack.available && (pack.reason ?? "").startsWith("not found; unreachable")).map((pack) => pack.name));

export function nextOwners(plan: Plan, previous: Owners | undefined, kept: string[]): Owners {
  const packs: Record<string, Owner> = {};
  const out = outOfReach(plan);
  for (const [name, owner] of Object.entries(previous?.packs ?? {})) {
    if ((owner.trustClass === "third-party" ? present(plan, name, owner) : out.has(name)) || kept.includes(name)) packs[name] = owner;
  }
  for (const pack of plan.packs) {
    if (!pack.available || !pack.origin) continue;
    const destination = plan.sourceDestinations?.[pack.source];
    packs[pack.name] = { source: pack.source, ...pack.origin, ...(destination ? { destination } : {}) };
  }
  const carried = (record: Record<string, string> | undefined, current: Array<readonly [string, string]>) => Object.fromEntries([...Object.entries(record ?? {}), ...current].filter(([, pack]) => Object.hasOwn(packs, pack)));
  const jobs = carried(previous?.jobs, plan.jobs.map((job) => [job.id, job.pack] as const));
  const scripts = carried(previous?.scripts, (plan.t3ProjectScripts ?? []).map((script) => [t3ScriptId(script.pack, script.id), script.pack] as const));
  return { version: 1, packs, jobs, scripts };
}

export function releasedOwners(owners: Owners, packs: string[]): Owners {
  const kept = (record: Record<string, string> | undefined) => Object.fromEntries(Object.entries(record ?? {}).filter(([, pack]) => !packs.includes(pack)));
  return { version: 1, packs: Object.fromEntries(Object.entries(owners.packs).filter(([name]) => !packs.includes(name))), jobs: kept(owners.jobs), scripts: kept(owners.scripts) };
}

export type Quarantined = { quarantine?: Quarantine; unknown: string[] };

export function quarantineOf(plan: Plan, owners: Owners | undefined, home: string): Quarantined {
  const gated = plan.gated ?? [];
  const cache = sourceCache(home);
  const departed = Object.entries(owners?.packs ?? {}).filter(([name, owner]) => owner.trustClass === "third-party" && !present(plan, name, owner) && !gated.some((source) => owner.source === source.source));
  if (!gated.length && !departed.length) return { unknown: [] };
  const held = Object.entries(owners?.packs ?? {}).filter(([, owner]) => gated.some((source) => owner.source === source.source));
  const packDir = ([name, owner]: [string, Owner]) => join(cache, ".verified", repoHash(owner.repoKey), owner.commitSha, "packs", name);
  const dirs = [
    ...gated.flatMap((source) => [join(cache, source.source), ...(owners ? [] : [join(cache, ".verified", repoHash(source.repoKey))])]),
    ...[...held, ...departed].map(packDir),
  ];
  const packs = [...held, ...departed].map(([name]) => name);
  const owned = (record: Record<string, string> | undefined) => Object.entries(record ?? {}).filter(([, pack]) => packs.includes(pack)).map(([id]) => id);
  const unknown = owners ? [] : gated.filter((source) => existsSync(join(cache, source.source)) || existsSync(join(cache, ".verified", repoHash(source.repoKey)))).map((source) => source.source);
  return { quarantine: { packs, dirs, jobs: owned(owners?.jobs), scripts: owned(owners?.scripts) }, unknown };
}

const within = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
};

export async function quarantinedTargets(home: string, group: string, quarantine: Quarantine | undefined): Promise<Set<string>> {
  if (!quarantine) return new Set();
  const rules = new Set(quarantine.packs.map((pack) => `.codex/rules/hedge-${pack}.rules`));
  const owned = await ownedTargets(home, group);
  return new Set(owned.filter((entry) => rules.has(entry.target) || (entry.source !== undefined && quarantine.dirs.some((dir) => within(dir, entry.source!)))).map((entry) => entry.target));
}

export const quarantinedPack = (plan: Plan) => (pack: string | undefined) => pack !== undefined && Boolean(plan.quarantine?.packs.includes(pack));

export const t3ScriptId = (pack: string, id: string) => `hedge-${pack}-${id}`;

export const quarantinedScript = (plan: Plan) => (id: string) => Boolean(plan.quarantine?.scripts.includes(id));

export function pruneOnly(plan: Plan, quarantine: Quarantine): Plan {
  const packs = plan.packs.map((pack) => ({ ...pack, available: false, reason: "not found; unreachable sources: none while Hedge only removes what held sources set" }));
  return { ...plan, packs, files: [], config: [], jobs: [], steps: [], checks: [], human: [], t3ProjectScripts: [], quarantine: { ...quarantine, pruneOnly: true } };
}

import { existsSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { checkParents, inside, ownedTargets } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { repoHash } from "../pack/source-policy.ts";
import { sourceCache } from "../pack/sources.ts";
import { trustClasses, type Plan, type Quarantine, type SourceOrigin } from "../pack/types.ts";

const ownersPath = ".local/state/hedge/source-owners.json";

export type Owner = SourceOrigin & { source: string };
export type Owners = { version: 1; packs: Record<string, Owner>; jobs: Record<string, string> };

const isOwner = (value: unknown): value is Owner => {
  const owner = value as Partial<Owner> | null;
  return typeof owner === "object" && owner !== null && typeof owner.source === "string" && trustClasses.includes(owner.trustClass as never) && typeof owner.repoKey === "string" && typeof owner.commitSha === "string";
};

export async function readOwners(home: string): Promise<Owners | undefined> {
  await checkParents(home, ownersPath);
  const path = inside(home, ownersPath);
  const info = await lstat(path).catch(() => undefined);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`${ownersPath} must be a regular file`);
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<Owners>;
  const records = (list: unknown, check: (item: unknown) => boolean) => typeof list === "object" && list !== null && !Array.isArray(list) && Object.values(list).every(check);
  if (value.version !== 1 || !records(value.packs, isOwner) || !records(value.jobs, (pack) => typeof pack === "string")) throw new Error(`${ownersPath} is not a Hedge record of pack sources`);
  return value as Owners;
}

export async function saveOwners(home: string, owners: Owners, previous: Owners | undefined) {
  if (Bun.deepEquals(owners, previous) || (!previous && !Object.keys(owners.packs).length)) return;
  await checkParents(home, ownersPath);
  await mkdir(dirname(inside(home, ownersPath)), { recursive: true, mode: 0o700 });
  await writePrivateFile(inside(home, ownersPath), JSON.stringify(owners, null, 2) + "\n");
}

const outOfReach = (plan: Plan) => new Set(plan.packs.filter((pack) => !pack.available && (pack.reason ?? "").startsWith("not found; unreachable")).map((pack) => pack.name));

export function nextOwners(plan: Plan, previous: Owners | undefined, kept: string[]): Owners {
  const packs: Record<string, Owner> = {};
  const out = outOfReach(plan);
  for (const [name, owner] of Object.entries(previous?.packs ?? {})) if (out.has(name) || kept.includes(name)) packs[name] = owner;
  for (const pack of plan.packs) if (pack.available && pack.origin) packs[pack.name] = { source: pack.source, ...pack.origin };
  const current = plan.jobs.filter((job) => Object.hasOwn(packs, job.pack)).map((job) => [job.id, job.pack] as const);
  const jobs = Object.fromEntries([...Object.entries(previous?.jobs ?? {}).filter(([, pack]) => Object.hasOwn(packs, pack) && !plan.packs.some((item) => item.available && item.name === pack)), ...current]);
  return { version: 1, packs, jobs };
}

export type Quarantined = { quarantine?: Quarantine; unknown: string[] };

export function quarantineOf(plan: Plan, owners: Owners | undefined, home: string): Quarantined {
  const gated = plan.gated ?? [];
  if (!gated.length) return { unknown: [] };
  const cache = sourceCache(home);
  const dirs = gated.flatMap((source) => [join(cache, source.source), join(cache, ".verified", repoHash(source.repoKey))]);
  const packs = Object.entries(owners?.packs ?? {}).filter(([, owner]) => gated.some((source) => owner.source === source.source || owner.repoKey === source.repoKey)).map(([name]) => name);
  const jobs = Object.entries(owners?.jobs ?? {}).filter(([, pack]) => packs.includes(pack)).map(([id]) => id);
  const unknown = owners ? [] : gated.filter((source) => existsSync(join(cache, source.source)) || existsSync(join(cache, ".verified", repoHash(source.repoKey)))).map((source) => source.source);
  return { quarantine: { packs, dirs, jobs }, unknown };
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

export const quarantinedScript = (plan: Plan) => (id: string) => Boolean(plan.quarantine?.packs.some((pack) => id.startsWith(`hedge-${pack}-`)));

export function pruneOnly(plan: Plan, quarantine: Quarantine): Plan {
  const packs = plan.packs.map((pack) => ({ ...pack, available: false, reason: "not found; unreachable sources: none while Hedge only removes what held sources set" }));
  return { ...plan, packs, files: [], config: [], jobs: [], steps: [], checks: [], human: [], t3ProjectScripts: [], quarantine: { ...quarantine, pruneOnly: true } };
}

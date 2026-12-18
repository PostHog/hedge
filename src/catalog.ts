import file from "./catalog.json" with { type: "json" };

export type Switch = { part: string; workflow?: string; default: boolean; since?: number };

export type Group = { id: string; name: string; blurb: string; parts: string[]; switches: Switch[]; onHub?: boolean; default?: boolean };

export type LegacyPreset = { parts: string[]; workflows: Record<string, boolean> };

export type PackCatalog = { revision: number; groups: Group[]; hidden: string[]; presets: Record<string, LegacyPreset> };

export const packCatalog: PackCatalog = file;

const onParts = (group: Group, after = 0) => [...(after < 1 ? group.parts : []), ...group.switches.filter((item) => item.default && !item.workflow && (item.since ?? 1) > after).map((item) => item.part)].filter((name) => name !== "base");

export const defaultParts = (catalog = packCatalog, after = 0) => catalog.groups.filter((group) => !group.onHub && group.default !== false).flatMap((group) => onParts(group, after));

export const hubParts = (catalog = packCatalog) => catalog.groups.filter((group) => group.onHub && group.default !== false).flatMap((group) => onParts(group));

export const catalogOrder = (catalog = packCatalog) => catalog.groups.flatMap((group) => [...group.parts, ...group.switches.map((item) => item.part)]);

export const groupOf = (part: string, catalog = packCatalog) => catalog.groups.find((group) => catalogOrder({ ...catalog, groups: [group] }).includes(part));

export const switchOf = (part: string, catalog = packCatalog) => catalog.groups.flatMap((group) => group.switches).find((item) => item.part === part);

export const isHidden = (part: string, catalog = packCatalog) => catalog.hidden.includes(part);

export type Upgrade = { revision: number; adds: string[]; memory: boolean };

export function pendingUpgrade(profile: { packs: string[]; catalog?: number }, partOf = (name: string) => name, catalog = packCatalog): Upgrade | undefined {
  if ((profile.catalog ?? 0) >= catalog.revision) return undefined;
  const listed = new Set(profile.packs.map(partOf));
  const missing = defaultParts(catalog, profile.catalog ?? 0).filter((part) => !listed.has(part));
  if (!missing.length) return undefined;
  return { revision: catalog.revision, adds: missing.filter((part) => part !== "memory"), memory: missing.includes("memory") };
}

import file from "./catalog.json" with { type: "json" };

export type Switch = { part: string; workflow?: string; default: boolean };

export type Group = { id: string; name: string; blurb: string; parts: string[]; switches: Switch[]; onHub?: boolean; default?: boolean };

export type LegacyPreset = { parts: string[]; workflows: Record<string, boolean> };

export type PackCatalog = { revision: number; groups: Group[]; hidden: string[]; presets: Record<string, LegacyPreset> };

export const packCatalog: PackCatalog = file;

const onParts = (group: Group) => [...group.parts, ...group.switches.filter((item) => item.default && !item.workflow).map((item) => item.part)].filter((name) => name !== "base");

export const defaultParts = (catalog = packCatalog) => catalog.groups.filter((group) => !group.onHub && group.default !== false).flatMap(onParts);

export const hubParts = (catalog = packCatalog) => catalog.groups.filter((group) => group.onHub && group.default !== false).flatMap(onParts);

export const catalogOrder = (catalog = packCatalog) => catalog.groups.flatMap((group) => [...group.parts, ...group.switches.map((item) => item.part)]);

export const groupOf = (part: string, catalog = packCatalog) => catalog.groups.find((group) => catalogOrder({ ...catalog, groups: [group] }).includes(part));

export const switchOf = (part: string, catalog = packCatalog) => catalog.groups.flatMap((group) => group.switches).find((item) => item.part === part);

export const isHidden = (part: string, catalog = packCatalog) => catalog.hidden.includes(part);

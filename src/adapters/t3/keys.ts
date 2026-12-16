import { get, isDocument, remove, same, samePath, set, type Document, type Field } from "../provider-config/fields.ts";

export type Reconciled = { document: Document; record: Field[]; applied: Field[]; disabled: Field[]; kept: string[]; changed: string[]; removed: string[] };

export const isProviderInstance = (path: string[]) => path.length === 2 && path[0] === "providerInstances";
export const isProjectProviderOverride = (path: string[]) => path.length === 4 && path[0] === "projectSettingsOverrides" && path[2] === "providerInstances";

/** Fields of a provider instance that the person sets in T3 Code's UI: its name, its colour, and whether T3 may read its usage. T3 Code leaves them out when it compares instances, so Hedge compares and keeps them only when the profile sets them. */
const presentation = ["displayName", "accentColor", "usageAccess"] as const;

const presentationOf = (live: unknown, wanted: unknown): Document =>
  isDocument(live) && isDocument(wanted) ? Object.fromEntries(presentation.filter((key) => !(key in wanted) && key in live).map((key) => [key, live[key]])) : {};

/** Whether a live instance is the wanted one, apart from the presentation fields the wanted one leaves out. */
export function sameInstance(live: unknown, wanted: unknown): boolean {
  if (!isDocument(live) || !isDocument(wanted)) return same(live, wanted);
  const own = presentationOf(live, wanted);
  return same(Object.fromEntries(Object.entries(live).filter(([key]) => !(key in own))), wanted);
}

/** The instance Hedge writes: the wanted one, with the person's presentation fields that it leaves out. */
const instanceToWrite = (live: unknown, wanted: unknown) => (isDocument(wanted) ? { ...wanted, ...presentationOf(live, wanted) } : wanted);

function hasEnabledProjectOverride(document: Document, id: string): boolean {
  const overrides = document.projectSettingsOverrides;
  if (!isDocument(overrides)) return false;
  return Object.values(overrides).some((entry) => isDocument(entry) && isDocument(entry.providerInstances) && isDocument(entry.providerInstances[id]) && entry.providerInstances[id].enabled !== false);
}

function disableProjectOverrides(document: Document, field: Field, result: Reconciled) {
  const id = field.path[1]!;
  const overrides = document.projectSettingsOverrides;
  if (!isDocument(overrides)) return;
  for (const [projectId, entry] of Object.entries(overrides)) {
    if (!isDocument(entry) || !isDocument(entry.providerInstances)) continue;
    const current = entry.providerInstances[id];
    if (!isDocument(current) || current.enabled === false) continue;
    const path = ["projectSettingsOverrides", projectId, "providerInstances", id];
    const disabled: Field = { path, value: { ...current, enabled: false }, pack: field.pack };
    set(document, path, disabled.value);
    result.changed.push(name(disabled));
    result.applied.push(disabled);
    result.disabled.push(disabled);
  }
}

const name = (field: Field) => field.path.join(".");

export function reconcileKeys(current: Document, previous: Field[], wanted: Field[], options: { adopt: boolean; outage: boolean; released?: (pack: string | undefined) => boolean; matches?: (actual: unknown, wanted: unknown) => boolean }): Reconciled {
  const matchesOf = (field: Field) => (isProviderInstance(field.path) ? sameInstance : (options.matches ?? same));
  const document = structuredClone(current);
  const result: Reconciled = { document, record: [], applied: [], disabled: [], kept: [], changed: [], removed: [] };
  for (const field of wanted) {
    const matches = matchesOf(field);
    const value = get(document, field.path);
    const old = previous.find((item) => samePath(item.path, field.path));
    const oldReleased = old !== undefined && Boolean(options.released?.(old.pack));
    if (oldReleased && isProviderInstance(field.path)) disableProjectOverrides(document, old, result);
    if (value !== undefined && !oldReleased && !matches(value, field.value) && !(old && matches(value, old.value)) && !options.adopt) {
      result.kept.push(name(field));
      if (old) result.record.push(old);
      continue;
    }
    const written = isProviderInstance(field.path) ? instanceToWrite(value, field.value) : field.value;
    if (!matches(value, field.value)) {
      set(document, field.path, written);
      result.changed.push(name(field));
    }
    result.record.push(field);
    result.applied.push(written === field.value ? field : { ...field, value: written });
  }
  for (const field of previous) {
    if (wanted.some((item) => samePath(item.path, field.path))) continue;
    if (options.released?.(field.pack)) {
      const value = get(document, field.path);
      if (isProviderInstance(field.path)) {
        disableProjectOverrides(document, field, result);
        if (!isDocument(value)) continue;
        if (value.enabled === false) {
          if (sameInstance(value, field.value)) result.record.push(field);
          continue;
        }
        const disabled = { ...field, value: { ...value, enabled: false } };
        set(document, field.path, disabled.value);
        result.changed.push(name(field));
        result.applied.push(disabled);
        result.disabled.push(disabled);
        result.record.push({ ...field, value: isDocument(field.value) ? { ...field.value, enabled: false } : disabled.value });
        continue;
      }
      if (value === undefined) continue;
      remove(document, field.path);
      result.removed.push(name(field));
      continue;
    }
    if (field.path[0] === "providerInstances") {
      const currentValue = get(document, field.path);
      const overrideOn = isProviderInstance(field.path) && hasEnabledProjectOverride(document, field.path[1]!);
      const turnedOff = isDocument(field.value) && field.value.enabled === false && sameInstance(currentValue, field.value);
      if (isProviderInstance(field.path) && (options.outage || turnedOff)) result.record.push(field);
      else if (isProviderInstance(field.path) && ((isDocument(currentValue) && currentValue.enabled !== false) || overrideOn)) result.record.push({ ...field, value: null });
      continue;
    }
    const matches = matchesOf(field);
    const value = get(document, field.path);
    if (options.outage || (value !== undefined && !matches(value, field.value))) {
      result.record.push(field);
      continue;
    }
    if (value === undefined) continue;
    remove(document, field.path);
    result.removed.push(name(field));
  }
  return result;
}

export function holds(actual: unknown, wanted: unknown): boolean {
  if (!isDocument(wanted) || !isDocument(actual)) return same(actual, wanted);
  return Object.entries(wanted).every(([key, value]) => holds(actual[key], value));
}

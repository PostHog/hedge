import { get, isDocument, remove, same, samePath, set, type Document, type Field } from "../provider-config/fields.ts";

export type Reconciled = { document: Document; record: Field[]; applied: Field[]; disabled: Field[]; kept: string[]; changed: string[]; removed: string[] };

export const isProviderInstance = (path: string[]) => path.length === 2 && path[0] === "providerInstances";

const name = (field: Field) => field.path.join(".");

export function reconcileKeys(current: Document, previous: Field[], wanted: Field[], options: { adopt: boolean; outage: boolean; released?: (pack: string | undefined) => boolean; matches?: (actual: unknown, wanted: unknown) => boolean }): Reconciled {
  const matchesOf = (field: Field) => (isProviderInstance(field.path) ? same : (options.matches ?? same));
  const document = structuredClone(current);
  const result: Reconciled = { document, record: [], applied: [], disabled: [], kept: [], changed: [], removed: [] };
  for (const field of wanted) {
    const matches = matchesOf(field);
    const value = get(document, field.path);
    const old = previous.find((item) => samePath(item.path, field.path));
    if (value !== undefined && !matches(value, field.value) && !(old && matches(value, old.value)) && !options.adopt) {
      result.kept.push(name(field));
      if (old) result.record.push(old);
      continue;
    }
    if (!matches(value, field.value)) {
      set(document, field.path, field.value);
      result.changed.push(name(field));
    }
    result.record.push(field);
    result.applied.push(field);
  }
  for (const field of previous) {
    if (wanted.some((item) => samePath(item.path, field.path))) continue;
    if (options.released?.(field.pack)) {
      const value = get(document, field.path);
      if (value === undefined) continue;
      if (isProviderInstance(field.path) && isDocument(value)) {
        if (value.enabled === false) {
          if (same(value, field.value)) result.record.push(field);
          continue;
        }
        const disabled = { ...field, value: { ...value, enabled: false } };
        set(document, field.path, disabled.value);
        result.changed.push(name(field));
        result.applied.push(disabled);
        result.disabled.push(disabled);
        if (isDocument(field.value)) result.record.push({ ...field, value: { ...field.value, enabled: false } });
        continue;
      }
      remove(document, field.path);
      result.removed.push(name(field));
      continue;
    }
    if (field.path[0] === "providerInstances") {
      const currentValue = get(document, field.path);
      const turnedOff = isDocument(field.value) && field.value.enabled === false && same(currentValue, field.value);
      if (isProviderInstance(field.path) && (options.outage || turnedOff)) result.record.push(field);
      else if (isProviderInstance(field.path) && isDocument(currentValue) && currentValue.enabled !== false) result.record.push({ ...field, value: null });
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

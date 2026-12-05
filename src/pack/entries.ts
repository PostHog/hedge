import type { PackSetting, SettingEntry, SettingValue } from "./types.ts";

export const isEntryList = (value: unknown): value is SettingEntry[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry) && Object.values(entry).every((field) => typeof field === "string"));

export const entryField = (entry: SettingEntry, key: string) => (Object.hasOwn(entry, key) ? entry[key] : undefined);

export const settingText = (value: SettingValue) => (typeof value === "object" ? JSON.stringify(value) : String(value));

export function entriesProblem(setting: Pick<PackSetting, "key" | "fields">, value: unknown): string | undefined {
  const fields = setting.fields ?? [];
  const example = JSON.stringify([Object.fromEntries(fields.filter((field) => !field.optional).map((field) => [field.key, `<${field.key}>`]))]);
  if (!isEntryList(value)) return `${setting.key} takes a JSON list of entries with text fields, such as ${example}`;
  for (const [index, entry] of value.entries()) {
    const unknown = Object.keys(entry).find((key) => !fields.some((field) => field.key === key));
    if (unknown) return `${setting.key} entry ${index + 1} has the field ${unknown}, which is not one of ${fields.map((field) => field.key).join(", ")}`;
    const missing = fields.find((field) => !field.optional && !entryField(entry, field.key)?.trim());
    if (missing) return `${setting.key} entry ${index + 1} needs ${missing.key}: ${missing.question}`;
  }
  return undefined;
}

export const trimmedEntries = (entries: SettingEntry[]) =>
  entries.map((entry) => Object.fromEntries(Object.entries(entry).map(([key, field]) => [key, field.trim()]).filter(([, field]) => field !== "")));

import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { minimumLength, parseEnvFile, valuesDir } from "../../hub/lib/secret-store.ts";

const publicFields = new Set(["router", "team", "user", "signingKey"]);
const largestSecretFile = 1 << 20;

function leaves(value: unknown, field?: string): string[] {
  if (typeof value === "string") return field && publicFields.has(field) ? [] : [value];
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => leaves(entry, Array.isArray(value) ? field : key));
  return [];
}

function urlPassword(value: string): string[] {
  const password = URL.parse(value)?.password;
  return password ? [decodeURIComponent(password)] : [];
}

function valuesIn(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const values = parsed && typeof parsed === "object" ? leaves(parsed) : [text.trim(), ...Object.values(parseEnvFile(text))];
  return values.flatMap((value) => [value, ...urlPassword(value)]);
}

function regularFileText(path: string): string | undefined {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(file);
    if (!info.isFile()) return undefined;
    if (info.size > largestSecretFile) throw new Error(`${path} is larger than a secret file can be`);
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

export function hubSecretValues(home: string): string[] {
  const dir = valuesDir(home);
  let entries;
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const values = entries.filter((entry) => !entry.isDirectory()).flatMap((entry) => {
    const text = regularFileText(join(entry.parentPath, entry.name));
    return text === undefined ? [] : valuesIn(text);
  });
  return [...new Set(values.filter((value) => value.length >= minimumLength))];
}

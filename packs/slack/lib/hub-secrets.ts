import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { minimumLength, parseEnvFile, valuesDir } from "../../hub/lib/secret-store.ts";

const pairingPublicFields = new Set(["router", "team", "user", "signingKey", "scopes"]);
const largestSecretFile = 1 << 20;

function leaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(leaves);
  return [];
}

const isPairingFile = (home: string, path: string) => path === join(valuesDir(home), "slack", "shared");

function jsonValues(parsed: object, pairing: boolean): string[] {
  if (!pairing || Array.isArray(parsed)) return leaves(parsed);
  return Object.entries(parsed).flatMap(([field, value]) => (pairingPublicFields.has(field) ? [] : leaves(value)));
}

function urlPassword(value: string): string[] {
  const password = URL.parse(value)?.password;
  if (!password) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

const assignedValues = (text: string) => text.split("\n").filter((line) => line.includes("=")).map((line) => line.slice(line.indexOf("=") + 1));

function valuesIn(text: string, pairing: boolean): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const values = parsed && typeof parsed === "object" ? jsonValues(parsed, pairing) : [text.trim(), ...assignedValues(text), ...Object.values(parseEnvFile(text))];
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
    const path = join(entry.parentPath, entry.name);
    const text = regularFileText(path);
    return text === undefined ? [] : valuesIn(text, isPairingFile(home, path));
  });
  return [...new Set(values.filter((value) => value.length >= minimumLength))];
}

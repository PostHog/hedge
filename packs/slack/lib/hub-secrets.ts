import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readOnlyGrantScopes } from "../../../slack-router/scopes.ts";
import { minimumLength, parseEnvFile, valuesDir } from "../../hub/lib/secret-store.ts";

const pairingPublicFields = new Set(["router", "team", "user", "signingKey"]);
const publicScopes = new Set(readOnlyGrantScopes);
const storeAssignment = /^[A-Za-z_][A-Za-z0-9_]*=([^\n]*)$/;
const largestSecretFile = 1 << 20;

function leaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(leaves);
  return [];
}

const isPairingFile = (home: string, path: string) => path === join(valuesDir(home), "slack", "shared");

const pairingLeaves = (field: string, value: unknown) => {
  if (pairingPublicFields.has(field)) return [];
  if (field === "scopes") return leaves(value).filter((scope) => !publicScopes.has(scope));
  return leaves(value);
};

function jsonValues(parsed: object, pairing: boolean): string[] {
  if (!pairing || Array.isArray(parsed)) return leaves(parsed);
  return Object.entries(parsed).flatMap(([field, value]) => pairingLeaves(field, value));
}

const percentBytes = (text: string) => {
  const bytes: number[] = [];
  for (let at = 0; at < text.length; at++) {
    const escaped = text[at] === "%" ? /^[0-9a-fA-F]{2}$/.exec(text.slice(at + 1, at + 3)) : null;
    if (escaped) {
      bytes.push(parseInt(escaped[0], 16));
      at += 2;
    } else bytes.push(...Buffer.from(text[at]!));
  }
  return Buffer.from(bytes).toString("latin1");
};

function urlPassword(value: string): string[] {
  const password = URL.parse(value)?.password;
  if (!password) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password, percentBytes(password)];
  }
}

const assignedValues = (text: string) => text.split("\n").flatMap((line) => storeAssignment.exec(line)?.slice(1) ?? []);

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

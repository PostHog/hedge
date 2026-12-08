import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { valuesDir } from "../../hub/lib/secret-store.ts";

const secretLike = (value: string) => value.length >= 20 && !/\s/.test(value) && !value.includes("://");

function leaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(leaves);
  return [];
}

function valuesIn(text: string): string[] {
  try {
    return leaves(JSON.parse(text));
  } catch {
    return [text.trim(), ...text.split("\n").map((line) => line.slice(line.indexOf("=") + 1).trim())];
  }
}

export function hubSecretValues(home: string): string[] {
  const dir = valuesDir(home);
  let names: string[];
  try {
    names = readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const values = names.flatMap((name) => {
    const path = join(dir, name);
    try {
      return valuesIn(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EISDIR") return [];
      throw error;
    }
  });
  return [...new Set(values.filter(secretLike))];
}

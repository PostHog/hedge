import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writePrivateFile } from "../../../../src/files/private.ts";

export type Tries = { tries: number; triedAt?: string; alerted?: true };
type TriesState = { version: 1; threads: Record<string, Tries> };

const statePath = (home: string, file: string) => join(home, ".local/state/hedge", file);

export function readTries(home: string, file: string): Record<string, Tries> {
  try {
    const state = JSON.parse(readFileSync(statePath(home, file), "utf8")) as TriesState;
    const valid = state.version === 1 && typeof state.threads === "object" && state.threads !== null
      && Object.values(state.threads).every((entry) => Number.isInteger(entry?.tries) && (entry.triedAt === undefined || Number.isFinite(Date.parse(entry.triedAt))));
    return valid ? state.threads : {};
  } catch {
    return {};
  }
}

export async function saveTries(home: string, file: string, threads: Record<string, Tries>): Promise<void> {
  const path = statePath(home, file);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const state: TriesState = { version: 1, threads };
  await writePrivateFile(path, `${JSON.stringify(state)}\n`);
}

import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writePrivateFile } from "../../../../src/files/private.ts";

export type Tries = { tries: number; alerted?: true };
type TriesState<Entry> = { version: 1; threads: Record<string, Entry> };

const statePath = (home: string, file: string) => join(home, ".local/state/hedge", file);

export function readTries<Entry extends Tries>(home: string, file: string, dateOf: (entry: Entry) => string | undefined): Record<string, Entry> {
  try {
    const state = JSON.parse(readFileSync(statePath(home, file), "utf8")) as TriesState<Entry>;
    const valid = state.version === 1 && typeof state.threads === "object" && state.threads !== null
      && Object.values(state.threads).every((entry) => Number.isInteger(entry?.tries) && (dateOf(entry) === undefined || Number.isFinite(Date.parse(dateOf(entry)!))));
    return valid ? state.threads : {};
  } catch {
    return {};
  }
}

export async function saveTries<Entry extends Tries>(home: string, file: string, threads: Record<string, Entry>): Promise<void> {
  const path = statePath(home, file);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const state: TriesState<Entry> = { version: 1, threads };
  await writePrivateFile(path, `${JSON.stringify(state)}\n`);
}

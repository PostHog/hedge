import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCalendarDate, parseChangelogEntry, type ChangelogEntry } from "../page/changelog.ts";

const isPlainFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

function readEntry(root: string, file: string): ChangelogEntry {
  const date = file.slice(0, -".json".length);
  if (!isCalendarDate(date)) throw new Error(`changelog/${file}: name each release YYYY-MM-DD.json, with a calendar date`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, "changelog", file), "utf8"));
  } catch (error) {
    throw new Error(`changelog/${file}: ${(error as Error).message}`);
  }
  const entry = parseChangelogEntry(date, raw);
  const missing = [entry.hog, ...entry.highlights.map((highlight) => highlight.hog)].filter((hog) => !isPlainFile(join(root, "page/art", hog)));
  if (missing.length) throw new Error(`changelog/${file}: page/art has no plain file ${missing.join(", ")}`);
  return entry;
}

export function loadChangelog(root: string): ChangelogEntry[] {
  const folder = join(root, "changelog");
  if (!existsSync(folder)) return [];
  const files = readdirSync(folder).filter((file) => file.endsWith(".json"));
  return files.map((file) => readEntry(root, file)).toSorted((left, right) => right.date.localeCompare(left.date));
}

export const changelogArtFiles = (entries: ChangelogEntry[]) => [...new Set(entries.flatMap((entry) => [entry.hog, ...entry.highlights.map((highlight) => highlight.hog)]))].toSorted();

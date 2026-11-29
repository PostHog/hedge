import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const snapshotFile = (home: string) => join(home, ".local/state/hedge/settings.json");

const usage = "usage: hedge settings-snapshot [--check | --print]";
const privateMode = 0o600;

export const snapshotText = (settings: Record<string, unknown>) => `${JSON.stringify(settings, null, 2)}\n`;

export const snapshotCurrent = async (home: string, settings: Record<string, unknown>) => await readPrivate(snapshotFile(home)) === snapshotText(settings);

export async function settingsSnapshotCommand(args: string[], home: string, settings: Record<string, unknown>, write = (text: string) => void process.stdout.write(text)): Promise<number> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check" && args[0] !== "--print")) throw new Error(usage);
  const file = snapshotFile(home);
  const wanted = snapshotText(settings);
  if (args[0] === "--print") { write(wanted); return 0; }
  if (await snapshotCurrent(home, settings)) return 0;
  if (args[0] === "--check") return 1;
  await mkdir(dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  await writeFile(draft, wanted, { mode: privateMode });
  await rename(draft, file);
  return 0;
}

async function readPrivate(file: string) {
  try {
    if (((await stat(file)).mode & 0o777) !== privateMode) return undefined;
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const directory = (home: string) => join(home, ".local/state/hedge/slack-started");
export const slackStartedName = (thread: string) => createHash("sha256").update(thread.slice(thread.lastIndexOf(":") + 1)).digest("hex");

export async function markSlackStarted(home: string, thread: string): Promise<void> {
  await mkdir(directory(home), { recursive: true, mode: 0o700 });
  await writeFile(join(directory(home), slackStartedName(thread)), "", { mode: 0o600 });
}

export async function slackStarted(home: string): Promise<Set<string>> {
  try { return new Set(await readdir(directory(home))); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

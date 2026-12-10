import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const directory = (home: string) => join(home, ".local/state/hedge/slack-started");
const nameOf = (thread: string) => createHash("sha256").update(thread.slice(thread.lastIndexOf(":") + 1)).digest("hex");

export async function markSlackStarted(home: string, thread: string): Promise<void> {
  await mkdir(directory(home), { recursive: true, mode: 0o700 });
  await writeFile(join(directory(home), nameOf(thread)), "", { mode: 0o600 });
}

export async function slackStarted(home: string): Promise<{ size: number; has: (thread: string) => boolean }> {
  const names = new Set(await readdir(directory(home)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  }));
  return { size: names.size, has: (thread) => names.has(nameOf(thread)) };
}

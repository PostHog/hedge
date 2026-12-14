import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const folder = (home: string) => join(home, ".local/state/hedge/slack-started");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const launchId = /(?:^|:)(slack:launch:[0-9a-f]{40})$/;
export const threadKey = (thread: string) => launchId.exec(thread)?.[1] ?? thread.slice(thread.lastIndexOf(":") + 1);
const nameOf = (thread: string) => digest(threadKey(thread));

export const slackThreadId = (commandId: string) => `slack:launch:${digest(commandId).slice(0, 40)}`;

export async function recordSlackStart(home: string, thread: string): Promise<void> {
  await mkdir(folder(home), { recursive: true, mode: 0o700 });
  await writeFile(join(folder(home), nameOf(thread)), "", { mode: 0o600 });
}

const absent = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
};

export async function recordedSlackStart(home: string, thread: string): Promise<boolean> {
  return (await stat(join(folder(home), nameOf(thread))).catch(absent)) !== undefined;
}

export const isSlackStart = (home: string, thread: string) => launchId.test(thread) || recordedSlackStart(home, thread);

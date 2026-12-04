import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withoutRepoEnv } from "./repo-env.ts";

export function addedEntries(before: string, after: string) {
  const left = new Map<string, number>();
  for (const title of headings(before)) left.set(title, (left.get(title) ?? 0) + 1);
  return headings(after).filter((title) => {
    const count = left.get(title) ?? 0;
    left.set(title, count - 1);
    return count <= 0;
  });
}

const headings = (changelog: string) => [...changelog.matchAll(/^### (.+)$/gm)].map(([, title]) => title!.trim());

export function whatChanged(entries: string[]) {
  return ["What changed in Hedge:", ...entries.map((title) => `- ${title}`)].join("\n");
}

const announcedFile = (home: string) => join(home, ".local/state/hedge/announced-changelog.md");

export async function takeWhatsNew(home: string, engineDir: string): Promise<string | undefined> {
  const changelogPath = join(engineDir, "CHANGELOG.md");
  const current = await readText(changelogPath);
  if (current === undefined) return undefined;
  const saved = await readText(announcedFile(home));
  const entries = addedEntries(saved ?? (await changelogBeforeLastMove(engineDir)) ?? current, current);
  if (saved !== current) await saveAnnounced(home, current);
  if (!entries.length) return undefined;
  return [
    "Hedge updated on this machine since the person last heard what changed. At the end of your next reply that the person reads, add a short note that names what changed in Hedge:",
    ...entries.map((title) => `- ${title}`),
    `Each change is a heading in ${changelogPath}, which has the details.`,
  ].join("\n");
}

async function readText(path: string) {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.text() : undefined;
}

async function changelogBeforeLastMove(engineDir: string) {
  const child = Bun.spawn(["git", "-C", engineDir, "show", "HEAD@{1}:CHANGELOG.md"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: withoutRepoEnv() });
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return code === 0 ? text : undefined;
}

async function saveAnnounced(home: string, changelog: string) {
  const path = announcedFile(home);
  const partial = `${path}.${process.pid}.partial`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(partial, changelog);
  await rename(partial, path);
}

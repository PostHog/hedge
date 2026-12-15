import { lstatSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkParents } from "./files/install.ts";
import { writePrivateFile } from "./files/private.ts";
import { refuseLegacyPath } from "./legacy.ts";
import { pendingUpgrade } from "./catalog.ts";
import { packAliases } from "./pack/aliases.ts";
import { loadPacks } from "./pack/manifest.ts";
import { loadMachine, loadProfile } from "./profile/profile.ts";
import { title } from "./setup/questions.ts";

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

const announcedFile = ".local/state/hedge/announced-changelog.md";

export async function takeWhatsNew(home: string, engineDir: string): Promise<string | undefined> {
  const changelogPath = join(engineDir, "CHANGELOG.md");
  const current = await readText(changelogPath);
  if (current === undefined) return undefined;
  const path = await announcedPath(home);
  const saved = await readText(path);
  const entries = addedEntries(saved ?? current, current);
  if (saved !== current) await saveAnnounced(path, current);
  if (!entries.length) return undefined;
  return [
    "Hedge updated on this machine since the person last heard what changed. At the end of your next reply that the person reads, add a short note that names what changed in Hedge:",
    ...entries.map((title) => `- ${title}`),
    `Each change is a heading in ${changelogPath}, which has the details.`,
  ].join("\n");
}

async function announcedPath(home: string) {
  const path = join(home, announcedFile);
  await checkParents(home, announcedFile);
  refuseLegacyPath(path);
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found && !found.isFile()) throw new Error(`${path} is not a plain file, so Hedge does not use it as the announced changelog.`);
  return path;
}

async function readText(path: string) {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.text() : undefined;
}

async function saveAnnounced(path: string, changelog: string) {
  await mkdir(dirname(path), { recursive: true });
  await writePrivateFile(path, changelog);
}

export async function pendingUpgradeNote(home: string, engineDir: string): Promise<string | undefined> {
  const profileDir = (await loadMachine(home).catch(() => undefined))?.profileDir;
  if (!profileDir) return undefined;
  const profile = await loadProfile(profileDir).catch(() => undefined);
  if (!profile) return undefined;
  const packs = await loadPacks(engineDir).catch(() => []);
  const aliases = packAliases(packs.map((pack) => pack.manifest));
  const upgrade = pendingUpgrade(profile, (name) => aliases.get(name)?.pack ?? name);
  if (!upgrade) return undefined;
  const adds = upgrade.adds.map((name) => title(name, packs));
  const turnsOn = adds.length ? `it turns on ${adds.length < 2 ? adds.join("") : `${adds.slice(0, -1).join(", ")} and ${adds.at(-1)}`}` : "it adds no part";
  return [
    `A pack upgrade waits for the person's answer: ${turnsOn}${upgrade.memory ? ", and asks about Memory apart" : ""}.`,
    "Ask it only in a thread the person writes in, never in a scheduled or delegated session.",
    "Run hedge packs --upgrade for what it changes and the commands that answer it, show that to the person, and ask with your question tool.",
  ].join("\n");
}

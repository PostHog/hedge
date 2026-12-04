import { join } from "node:path";
import { rm } from "node:fs/promises";

export const whatsNewFile = ".local/state/hedge/whats-new.json";

type WhatsNew = { changelog: string; entries: string[] };

export const whatsNewPath = (home: string) => join(home, whatsNewFile);

export function addedEntries(before: string, after: string) {
  const known = new Set(entries(before).map((entry) => entry.text));
  return entries(after).flatMap((entry) => (known.has(entry.text) ? [] : [entry.title]));
}

function entries(changelog: string) {
  return changelog.split(/^(?=#{2,3} )/m).flatMap((block) => {
    const title = /^### (.+)/.exec(block)?.[1]?.trim();
    return title ? [{ title, text: block.trim() }] : [];
  });
}

export async function pendingEntries(home: string) {
  return (await readWhatsNew(home))?.entries ?? [];
}

export function whatsNew(changelog: string, entries: string[]): string {
  return `${JSON.stringify({ changelog, entries } satisfies WhatsNew)}\n`;
}

export async function takeWhatsNew(home: string): Promise<string | undefined> {
  const pending = await readWhatsNew(home);
  if (!pending?.entries.length) return undefined;
  await rm(whatsNewPath(home), { force: true }).catch(() => undefined);
  return [
    "Hedge updated on this machine since the person last heard what changed. In your first reply to the person, add a short note that names what changed in Hedge:",
    ...pending.entries.map((title) => `- ${title}`),
    `Each change is a heading in ${pending.changelog}, which has the details.`,
  ].join("\n");
}

async function readWhatsNew(home: string): Promise<WhatsNew | undefined> {
  try {
    const saved = (await Bun.file(whatsNewPath(home)).json()) as Partial<WhatsNew>;
    return typeof saved.changelog === "string" && Array.isArray(saved.entries) ? { changelog: saved.changelog, entries: saved.entries.filter((entry) => typeof entry === "string") } : undefined;
  } catch {
    return undefined;
  }
}

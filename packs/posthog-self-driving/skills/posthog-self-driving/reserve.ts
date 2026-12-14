import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function reserve(folder: string, name: string, content: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(folder, name), content, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function takeSlot(home: string, repo: string, project: string, limit: number, input: string, today: Date) {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) || !/^[1-9]\d*$/.test(project)) throw new Error("Expected owner/repo and project number");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected a positive Inbox limit");
  const root = join(home, ".local/state/hedge/posthog-self-driving", repo, project);
  if (input === "scan") {
    const monday = new Date(today);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    return reserve(join(root, "scans"), monday.toISOString().slice(0, 10), "") ? "scan" : "busy";
  }
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(input)) throw new Error("Expected a report UUID");
  const id = input.toLowerCase();
  const body = `${project}:${id}`;
  const hash = createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex").slice(0, 12);
  const claims = join(root, "claims");
  if (!reserve(claims, hash, id)) return "busy";
  if (readdirSync(claims).length <= limit) return `hedge/inbox-${hash}`;
  unlinkSync(join(claims, hash));
  return "full";
}

if (import.meta.main) {
  const [repo, project, limit] = Bun.argv.slice(2);
  console.log(takeSlot(homedir(), repo ?? "", project ?? "", Number(limit), (await Bun.stdin.text()).trim(), new Date()));
}

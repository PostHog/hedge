import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tryLock } from "../../../../src/lock.ts";

export function takeSlot(home: string, repo: string, project: string, limit: number, input: string, today: Date, owner = "manual") {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) || !/^[1-9]\d*$/.test(project)) throw new Error("Expected owner/repo and project number");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected a positive Inbox limit");
  const root = join(home, ".local/state/hedge/posthog-self-driving", repo, project);
  const lock = tryLock(join(root, "reserve.lock"));
  if (!lock) return "busy";
  try {
    if (input === "scan" || /^(complete|retry|recover) \d{4}-\d{2}-\d{2}(\n[^\n]+)?$/.test(input)) return scan(join(root, "scans"), input, today, owner);
    const claims = join(root, "claims");
    mkdirSync(claims, { recursive: true, mode: 0o700 });
    const active = readdirSync(claims);
    if (input === "capacity") return active.length >= limit ? "full" : "available";
    const record = input.startsWith("clear\n") ? input.slice(6) : undefined;
    const id = (record === undefined ? input : record.split(/\s/)[0]!).toLowerCase();
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw new Error("Expected a report UUID");
    const body = `${project}:${id}`;
    const hash = createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex").slice(0, 12);
    const file = join(claims, hash);
    if (record !== undefined) {
      if (!active.includes(hash) || readFileSync(file, "utf8").trim() !== record) return "busy";
      unlinkSync(file);
      return "cleared";
    }
    if (active.includes(hash)) return "busy";
    if (active.length >= limit) return "full";
    writeFileSync(file, `${id}\n${owner} ${today.toISOString()}\n`, { flag: "wx", mode: 0o600 });
    return `hedge/inbox-${hash}`;
  } finally {
    lock.release();
  }
}

function scan(folder: string, input: string, today: Date, owner: string) {
  if (owner === "manual") throw new Error("Weekly scans need a scheduled T3 thread");
  const monday = new Date(today);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const [command, snapshot] = input.split("\n");
  const [action, week = monday.toISOString().slice(0, 10)] = command!.split(" ");
  const done = join(folder, week);
  const pending = `${done}.running`;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (existsSync(done)) return "busy";
  if (action === "scan") {
    if (existsSync(pending)) return "busy";
    writeFileSync(pending, `${owner} ${today.toISOString()}`, { flag: "wx", mode: 0o600 });
    return `scan ${week}`;
  }
  if (!existsSync(pending)) return "busy";
  const marker = readFileSync(pending, "utf8");
  if (action === "recover" ? marker !== snapshot : marker.split(" ")[0] !== owner) return "busy";
  if (action === "complete") renameSync(pending, done);
  else unlinkSync(pending);
  return action;
}

if (import.meta.main) {
  const [repo, project, limit] = Bun.argv.slice(2);
  console.log(takeSlot(homedir(), repo ?? "", project ?? "", Number(limit), (await Bun.stdin.text()).trim(), new Date(), Bun.env.T3CODE_THREAD_ID));
}

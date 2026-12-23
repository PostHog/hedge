import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tryLock } from "../../../../src/lock.ts";

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function replace(root: string, file: string, record: string) {
  const pending = join(root, `reserve.${crypto.randomUUID()}`);
  writeFileSync(pending, record + "\n", { flag: "wx", mode: 0o600 });
  renameSync(pending, file);
}

export function takeSlot(home: string, repo: string, project: string, limit: number, input: string, today: Date, owner = "manual") {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo) || !/^[1-9]\d*$/.test(project)) throw new Error("Expected owner/repo and project number");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected a positive Inbox limit");
  if (!owner || /\s/.test(owner)) throw new Error("Expected one owner");
  const root = join(home, ".local/state/hedge/posthog-self-driving", repo, project);
  const lock = tryLock(join(root, "reserve.lock"));
  if (!lock) return input.startsWith("bind ") || input.startsWith("promote\n") ? "locked" : "busy";
  try {
    if (input === "scan" || /^(complete|retry|recover) \d{4}-\d{2}-\d{2}(\n[^\n]+)?$/.test(input)) return scan(join(root, "scans"), input, today, owner);
    const claims = join(root, "claims");
    mkdirSync(claims, { recursive: true, mode: 0o700 });
    const records = new Map(readdirSync(claims).map(name => [name, readFileSync(join(claims, name), "utf8").trim()]));
    const batch = [...records.values()].filter(record => record.endsWith("\ntriage"));
    const full = records.size - batch.length >= limit;
    if (input === "capacity") return full ? "full" : "available";
    const [command = "", ...lines] = input.split("\n");
    const record = lines.join("\n");
    const id = (lines.length ? lines[0]!.split(" ")[0]! : input).toLowerCase();
    if (!uuid.test(id)) throw new Error("Expected a report UUID");
    const body = `${project}:${id}`;
    const hash = createHash("sha1").update(`blob ${body.length}\0${body}`).digest("hex").slice(0, 12);
    const file = join(claims, hash);
    const branch = `hedge/inbox-${hash}`;
    const triage = command === "triage";
    if (lines.length && !triage) {
      if (records.get(hash) !== record) return "busy";
      if (command === "clear") {
        unlinkSync(file);
        return "cleared";
      }
      if (!lines[1]?.startsWith(owner + " ")) return "busy";
      if (command.startsWith("bind ")) {
        const claim = command.slice(5);
        if (!uuid.test(claim) || lines[0] !== id) return "busy";
        replace(root, file, `${id} ${claim}\n${lines.slice(1).join("\n")}`);
        return "bound";
      }
      if (command !== "promote" || lines.length !== 3 || lines[2] !== "triage" || !uuid.test(lines[0]!.split(" ")[1] ?? "")) return "busy";
      if (full) return "full";
      replace(root, file, lines.slice(0, 2).join("\n"));
      return branch;
    }
    if (records.has(hash)) return "busy";
    if (triage && owner === "manual") throw new Error("Batch triage needs a T3 thread");
    if (triage && (!uuid.test(record) || batch.some(r => !r.includes(`\n${owner} `)))) return "busy";
    if (full || (triage && batch.length >= 5)) return "full";
    writeFileSync(file, `${id}\n${owner} ${today.toISOString()}${triage ? "\ntriage" : ""}\n`, { flag: "wx", mode: 0o600 });
    return branch;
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
  const [repo, project, limit, owner] = Bun.argv.slice(2);
  console.log(takeSlot(homedir(), repo ?? "", project ?? "", Number(limit), (await Bun.stdin.text()).trim(), new Date(), Bun.env.T3CODE_THREAD_ID ?? owner));
}

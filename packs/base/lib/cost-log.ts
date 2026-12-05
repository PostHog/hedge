import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { githubRepository } from "../../orchestration/lib/tracker.ts";

type Env = Record<string, string | undefined>;
export type SessionRow = { at: number; provider: string; session: string; thread?: string; repo?: string; branch?: string; skill?: string; prompt?: true };

const keptDays = 14;
const day = 86_400_000;
const dayFile = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export const stateHome = (home: string, env: Env) => (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, ".local/state"));
export const costDir = (home: string, env: Env) => join(stateHome(home, env), "hedge", "cost");
export const keptSince = (now: number) => Date.parse(utcDay(now)) - (keptDays - 1) * day;
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const costHookPath = (home: string) => join(home, ".config/hedge/hooks/SessionStart/cost-session.ts");
export const mapsSessions = (home: string) => existsSync(costHookPath(home));
export const costThread = (env: Env) => env.HEDGE_COST_THREAD_ID || env.T3CODE_THREAD_ID || undefined;
const sessionsDir = (home: string, env: Env) => join(costDir(home, env), "sessions");

function endsMidRow(path: string): boolean {
  let file: number;
  try { file = openSync(path, "r"); } catch { return false; }
  try {
    const { size } = fstatSync(file);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally { closeSync(file); }
}

export function append(path: string, rows: unknown[]) {
  const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  if (text) appendFileSync(path, endsMidRow(path) ? `\n${text}` : text, { mode: 0o600 });
}

export function pruneDays(dir: string, now: number) {
  const oldest = utcDay(keptSince(now));
  for (const name of readdirSync(dir).filter((file) => dayFile.test(file) && file.slice(0, 10) < oldest)) rmSync(join(dir, name), { force: true });
}

function git(cwd: string, args: string[]) {
  const answer = Bun.spawnSync(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2_000 });
  return answer.exitCode === 0 ? answer.stdout.toString() : undefined;
}

export function sessionPlace(cwd: string | undefined, env: Env): Pick<SessionRow, "thread" | "repo" | "branch"> {
  const origin = cwd ? git(cwd, ["config", "-z", "--get-all", "remote.origin.url"])?.split("\0")[0] : undefined;
  const repo = origin ? githubRepository(origin) : undefined;
  const branch = cwd ? git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])?.trim() || undefined : undefined;
  const thread = costThread(env);
  return { ...(thread ? { thread } : {}), ...(repo ? { repo } : {}), ...(branch ? { branch } : {}) };
}

export function recordSession(home: string, env: Env, row: SessionRow) {
  const dir = sessionsDir(home, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${utcDay(row.at)}.jsonl`);
  if (!existsSync(path)) pruneDays(dir, row.at);
  append(path, [row]);
}

export function jsonRows<T>(path: string): T[] {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    try { return line ? [JSON.parse(line) as T] : []; } catch { return []; }
  });
}

export function readSessions(home: string, env: Env, asked: number, now: number): SessionRow[] {
  const since = Math.max(asked, keptSince(now));
  const dir = sessionsDir(home, env);
  if (!existsSync(dir)) return [];
  const days = readdirSync(dir).filter((file) => dayFile.test(file) && file.slice(0, 10) >= utcDay(since)).sort();
  return days.flatMap((file) => jsonRows<SessionRow>(join(dir, file))).filter((row) => row.at >= since);
}

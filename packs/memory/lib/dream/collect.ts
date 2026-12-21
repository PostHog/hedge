import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Env, Result } from "../../../hub/lib/process.ts";
import { peersOf, quote, remoteHedge } from "../../../hub/lib/machine.ts";
import { readSeen, unreachedPath, type Unreached } from "./analyze.ts";
import { digestSources, memoryCheckout, parseSince, sessionKeepDays, stateDir, type Digest } from "./digest.ts";

export type DreamBoxes = { running(): Promise<string[]>; ssh(box: string, command: string): Promise<Result> };
export type CollectIo = {
  home: string; env: Env; self: string; now(): number; peers: string[];
  onPeer(alias: string, command: string): Promise<Result>;
  boxes(): DreamBoxes | undefined;
  git(args: string[]): Promise<Result>;
  say(line: string): void;
};

const day = 86_400_000;
export const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);

export function dreamPeers(hub: string, devboxes: string[], self: string): string[] {
  return peersOf(hub, devboxes, self).filter((alias) => alias !== hub);
}

type Answer = { digests: Digest[]; cut: boolean };

const identifier = (value: unknown) => typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
const sourceName = (name: string) => /^[\w][\w.@-]{0,127}$/.test(name);
const field = (value: unknown) => typeof value === "string" && value.length <= 4096 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const timestamp = (value: string) => field(value) && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));

function memoryPaths(items: string[] = []): string[] | undefined {
  if (!Array.isArray(items)) return;
  const paths: string[] = [];
  for (const path of items) {
    if (!field(path) || !path.endsWith(".md") || path.includes("//") || /[\\:]/.test(path)) return;
    const plain = posix.normalize(path);
    if (posix.isAbsolute(plain) || plain.startsWith("../")) return;
    paths.push(plain);
  }
  return paths;
}

function readDigest(raw: Digest, machine: string): Digest | undefined {
  if (!raw || !Array.isArray(raw.entries)) return;
  const { provider, session, cwd, repo, model, endedAt, toolCalls, tokens, skills = [], effort } = raw;
  if (!sourceName(machine) || !identifier(session) || (provider !== "claude" && provider !== "codex")) return;
  const entries = raw.entries.filter((entry) => entry && timestamp(entry.at) && ["user", "assistant", "error"].includes(entry.role) && typeof entry.text === "string")
    .map(({ at, role, text }) => ({ at, role, text }));
  if (!entries.some((entry) => entry.role === "user")) return;
  const startedAt = raw.startedAt || entries[0]!.at;
  if (![cwd, repo, model].every(field) || !timestamp(startedAt) || !timestamp(endedAt) || ![toolCalls, tokens].every(Number.isFinite)) return;
  const memoryReads = memoryPaths(raw.memoryReads);
  const memoryWrites = memoryPaths(raw.memoryWrites);
  const indexesLoaded = memoryPaths(raw.indexesLoaded);
  if (!Array.isArray(skills) || !skills.every(field) || !memoryReads || !memoryWrites || !indexesLoaded) return;
  const item: Digest = { machine, provider, session, cwd, repo, model, startedAt, endedAt, toolCalls, tokens, skills, memoryReads, memoryWrites, entries };
  if (raw.indexesLoaded !== undefined) item.indexesLoaded = indexesLoaded;
  if (effort) {
    const { tokens, toolCalls, errors, seconds } = effort;
    if (![tokens, toolCalls, errors, seconds].every(Number.isFinite)) return;
    item.effort = { tokens, toolCalls, errors, seconds };
  }
  return item;
}

function parseAnswer(text: string, source: string, say: (line: string) => void): Answer {
  const lines = text.split("\n").filter((line) => line.trim());
  const digests: Digest[] = [];
  let cut = false;
  let skipped = 0;
  for (const line of lines) {
    let raw: Digest;
    try { raw = JSON.parse(line); } catch { cut = true; skipped++; continue; }
    cut = false;
    const item = readDigest(raw, source);
    if (item) digests.push(item);
    else skipped++;
  }
  if (skipped) say(`Hedge dream: skipped ${skipped} invalid digest lines from ${source}`);
  return { digests, cut };
}

export function unseenPart(item: Digest, seen: Record<string, string>): Digest | undefined {
  const after = seen[`${item.provider}:${item.session}`] ?? "";
  const entries = item.entries.filter((entry) => entry.at > after);
  if (!entries.some((entry) => entry.role === "user")) return undefined;
  return { ...item, entries };
}

type Reached = { machine: string; sessions: number };
export const collectedDir = (run: string) => join(run, "collected");

async function gather(since: number, run: string, io: CollectIo) {
  const remote = remoteHedge(`dream digest --since ${quote(new Date(since).toISOString())}`);
  const gathered: Digest[] = [];
  for (const { text, machine } of digestSources(io.home, io.self, since, io.now(), io.env)) {
    gathered.push(...parseAnswer(text, machine, io.say).digests);
  }
  const reached: Reached[] = [{ machine: io.self, sessions: gathered.length }];
  const failed: string[] = [];
  const unreached: Unreached[] = [];
  const ask = async (machine: string, call: () => Promise<Result>, failure: (answer: Result) => string) => {
    if (!sourceName(machine)) {
      failed.push("invalid source");
      unreached.push({ machine: "unknown", reason: "invalid source" });
      return;
    }
    const saved = join(collectedDir(run), `${machine}.jsonl`);
    let text: string;
    if (existsSync(saved)) {
      text = readFileSync(saved, "utf8");
      io.say(`Hedge dream: ${machine} was read earlier in this run.`);
    } else {
      const answer = await call();
      if (answer.code !== 0) {
        failed.push(failure(answer));
        unreached.push({ machine, reason: `exit ${answer.code}` });
        return;
      }
      writeFileSync(saved, answer.stdout, { mode: 0o600 });
      text = answer.stdout;
    }
    const { digests, cut } = parseAnswer(text, machine, io.say);
    gathered.push(...digests);
    if (cut) {
      failed.push(`${machine} (cut answer)`);
      unreached.push({ machine, reason: "cut answer" });
    } else {
      reached.push({ machine, sessions: digests.length });
    }
  };
  for (const alias of io.peers) {
    await ask(alias, () => io.onPeer(alias, remote), (answer) => `${alias} (exit ${answer.code}: ${answer.stderr.trim().split("\n").pop()})`);
  }
  try {
    const boxes = io.boxes();
    for (const box of (await boxes?.running()) ?? []) {
      await ask(box, () => boxes!.ssh(box, `bash -lc ${quote(remote)}`), (answer) => `${box} (exit ${answer.code})`);
    }
  } catch (error) {
    failed.push(`boxes (${(error as Error).message})`);
    unreached.push({ machine: "boxes", reason: "could not list them" });
  }
  return { gathered, reached, failed, unreached };
}

const reachedLine = (reached: Reached[]) => `Reached: ${reached.map((item) => `${item.machine} (${item.sessions} sessions)`).join(", ")}.`;
const unreachedLine = (unreached: Unreached[]) => `Not reached: ${unreached.map((item) => `${item.machine} (${item.reason})`).join(", ")}.`;

export async function collect(since: string, io: CollectIo): Promise<string> {
  const state = stateDir(io.home, io.env);
  const run = join(state, dateOf(io.now()));
  mkdirSync(collectedDir(run), { recursive: true, mode: 0o700 });
  const { gathered, reached, failed, unreached } = await gather(parseSince(since, io.now()), run, io);
  const seen = readSeen(state);
  const newest = new Map<string, Digest>();
  for (const item of gathered) {
    const key = `${item.provider}:${item.session}`;
    if ((newest.get(key)?.endedAt ?? "") <= item.endedAt) newest.set(key, item);
  }
  mkdirSync(join(run, "digests"), { recursive: true, mode: 0o700 });
  writeFileSync(unreachedPath(run), JSON.stringify(unreached), { mode: 0o600 });
  writeFileSync(join(run, "collect.md"), [`# Dream collect ${dateOf(io.now())}`, "", reachedLine(reached), unreached.length ? unreachedLine(unreached) : "Not reached: none.", ""].join("\n"), { mode: 0o600 });
  const usagePath = join(state, "usage.json");
  const usage: Record<string, string> = existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, "utf8")) : {};
  let kept = 0;
  for (const item of newest.values()) {
    for (const path of [...item.memoryReads, ...item.memoryWrites]) if ((usage[path] ?? "") < item.endedAt) usage[path] = item.endedAt;
    const fresh = unseenPart(item, seen);
    if (!fresh) continue;
    const name = `${item.machine}-${item.provider}-${item.session.slice(0, 8)}-${item.endedAt.replace(/\D/g, "").slice(0, 14)}.json`;
    const prefix = name.slice(0, name.lastIndexOf("-"));
    for (const older of readdirSync(join(run, "digests"))) {
      if (older !== name && older.startsWith(`${prefix}-`) && !existsSync(join(run, "findings", older))) rmSync(join(run, "digests", older));
    }
    writeFileSync(join(run, "digests", name), JSON.stringify(fresh), { mode: 0o600 });
    kept++;
  }
  writeFileSync(usagePath, JSON.stringify(usage, null, 1));
  const oldest = dateOf(io.now() - sessionKeepDays * day);
  for (const old of readdirSync(state).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && name < oldest)) rmSync(join(state, old), { recursive: true, force: true });
  await io.git(["-C", memoryCheckout(io.home, io.env), "worktree", "prune"]);
  io.say(`Hedge dream: ${gathered.length} sessions read, ${kept} new in ${run}.${failed.length ? ` Not reached: ${failed.join("; ")}.` : ""}`);
  return run;
}

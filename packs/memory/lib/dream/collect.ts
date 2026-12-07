import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Env, Result } from "../../../hub/lib/process.ts";
import { peersOf, quote, remoteHedge } from "../../../hub/lib/machine.ts";
import { readSeen, unreachedPath, type Unreached } from "./analyze.ts";
import { digestLines, memoryCheckout, parseSince, sessionKeepDays, stateDir, type Digest } from "./digest.ts";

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

function parseAnswer(text: string, source: string, say: (line: string) => void): Answer {
  const lines = text.split("\n").filter((line) => line.trim());
  const digests: Digest[] = [];
  let cut = false;
  for (const line of lines) {
    try { digests.push(JSON.parse(line)); cut = false; } catch { say(`Hedge dream: skipped a broken digest line from ${source}`); cut = true; }
  }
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
  const gathered = parseAnswer(digestLines(io.home, io.self, since, io.now(), io.env), io.self, io.say).digests;
  const reached: Reached[] = [{ machine: io.self, sessions: gathered.length }];
  const failed: string[] = [];
  const unreached: Unreached[] = [];
  const ask = async (machine: string, call: () => Promise<Result>, failure: (answer: Result) => string) => {
    const saved = join(collectedDir(run), `${machine}.jsonl`);
    const earlier = existsSync(saved) ? parseAnswer(readFileSync(saved, "utf8"), machine, io.say) : undefined;
    let answer: Answer;
    if (earlier && !earlier.cut) {
      answer = earlier;
      io.say(`Hedge dream: ${machine} was read earlier in this run.`);
    } else {
      if (earlier) gathered.push(...earlier.digests);
      const result = await call();
      if (result.code !== 0) {
        failed.push(failure(result));
        unreached.push({ machine, reason: `exit ${result.code}` });
        return;
      }
      answer = parseAnswer(result.stdout, machine, io.say);
      if (!answer.cut) writeFileSync(saved, result.stdout, { mode: 0o600 });
    }
    gathered.push(...answer.digests);
    if (answer.cut) {
      failed.push(`${machine} (cut answer)`);
      unreached.push({ machine, reason: "cut answer" });
    } else {
      reached.push({ machine, sessions: answer.digests.length });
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

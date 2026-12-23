import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Env, Result } from "../../../hub/lib/process.ts";
import { failureOf, render, type Ask } from "./analyze.ts";
import { frontmatterField, isIndex } from "./budget.ts";
import { clip, memoryCheckout, stateDir, type Digest } from "./digest.ts";
import { redactCredentials, redactValue } from "./redact.ts";
import { mostRead, recordRuns } from "./scorecard.ts";

export type Verdict = { verdict: "confirmed" | "wrong" | "unsupported"; reason: string; evidence: string; correction: string };
export type Checker = Ask<Verdict>;
export type AuditIo = { home: string; env: Env; now(): number; limit: number; git(args: string[]): Promise<Result>; checker: Checker; say(line: string): void };
type PendingNote = { path: string; since: string; last: string; syncedAt: string; waitingSince: string };
type AuditState = { audited?: string; pending?: PendingNote[] };
type SyncWindow = { machine: string; from: number; to: number };
type Checked = { memory: string; session?: string; verdict: Omit<Verdict, "verdict"> & { verdict: Verdict["verdict"] | "no session" } };

const day = 86_400_000;
const jobs = 4;
const recheckDays = 30;
const verdictOrder = ["wrong", "unsupported", "no session", "confirmed"];

export const checkerPrompt = `You check one note that an agent wrote into the person's shared agent memory during a session. Below are the
lines that sessions added to the note since the last check and that its text still holds, its text as the last session
left it, and the condensed session that wrote it. The rest of the text can hold edits by the memory's own upkeep: judge
only the listed lines. Agents write memory
mid-task, so a note can be a guess, can overstate what happened, or can record the agent's own choice as the person's
rule. Decide:

- confirmed: the session shows the note's claims hold: the person said it, or the session tested it (a command ran, an
  error appeared, a fix worked).
- wrong: the session shows a claim is false, overstated, or later disproved, or the note turns the agent's own
  choice or a one-task decision into a rule.
- unsupported: the session neither shows nor disproves it.

Give the reason in one sentence and quote short evidence from the session. When wrong, put the corrected text in
correction, or an empty string when the note should go. Never repeat a secret or token.`;

export const checkerSchema = {
  type: "object", required: ["verdict", "reason", "evidence", "correction"], additionalProperties: false,
  properties: { verdict: { enum: ["confirmed", "wrong", "unsupported"] }, reason: { type: "string" }, evidence: { type: "string" }, correction: { type: "string" } },
};

const runDirs = (state: string) => existsSync(state) ? readdirSync(state).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort() : [];

function digestsOf(run: string): Digest[] {
  const dir = join(run, "digests");
  return existsSync(dir) ? readdirSync(dir).sort().map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as Digest) : [];
}

function sessionOf(digests: Digest[], session: string): Digest | undefined {
  let found: Digest | undefined;
  for (const item of digests) {
    if (item.session !== session) continue;
    const after = found?.entries.at(-1)?.at ?? "";
    found = found ? { ...item, entries: [...found.entries, ...item.entries.filter((entry) => entry.at > after)] } : { ...item, entries: [...item.entries] };
  }
  return found;
}

const shortName = (machine: string) => machine.replace(/^[^@]+@/, "").replace(/^coder\./, "").split(".")[0]!;

function ranDuring(digests: Digest[], session: string, windows: SyncWindow[]) {
  return digests.some((item) => item.session === session && windows.some((window) =>
    window.machine === shortName(item.machine) && Date.parse(item.startedAt) <= window.to && Date.parse(item.endedAt) >= window.from));
}

function writerOf(digests: Digest[], path: string, windows: SyncWindow[], origin: string | undefined): Digest | undefined {
  const ran = (session: string) => ranDuring(digests, session, windows);
  const latest = digests.filter((item) => item.memoryWrites.includes(path) && ran(item.session))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
  const session = latest?.session ?? (origin && ran(origin) ? origin : undefined);
  return session ? sessionOf(digests, session) : undefined;
}

const isNote = (path: string) => path.endsWith(".md") && !isIndex(path) && !path.split("/").some((part) => part.startsWith("."));
const oneLine = (text: string) => redactCredentials(text).replace(/\s+/g, " ").trim();

function readText(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

async function syncedNotes(git: (...args: string[]) => Promise<Result>, since: string, head: string): Promise<PendingNote[]> {
  if (since === head) return [];
  const log = await git("log", "-z", "--format=%x1e%H%x1f%cI%x1f%s", "--name-only", "--no-renames", "--relative", since ? `${since}..${head}` : head, "--", ".");
  if (log.code !== 0) throw new Error(`cannot read the memory repo's history from ${since ? since.slice(0, 12) : "the start"}`);
  const notes = new Map<string, PendingNote>();
  for (const chunk of log.stdout.split("\x1e").slice(1)) {
    const [header = "", ...paths] = chunk.split("\0");
    const [commit = "", syncedAt = "", subject = ""] = header.split("\x1f");
    if (!subject.startsWith("memory: ")) continue;
    for (const path of paths.map((name) => name.replace(/^\n/, "")).filter(isNote)) {
      const known = notes.get(path);
      notes.set(path, known ? { ...known, waitingSince: syncedAt } : { path, since, last: commit, syncedAt, waitingSince: syncedAt });
    }
  }
  return [...notes.values()];
}

async function notesAt(git: (...args: string[]) => Promise<Result>, head: string) {
  const tree = await git("ls-tree", "-r", "-z", "--name-only", head);
  if (tree.code !== 0) throw new Error(`cannot list the memory repo's notes at ${head.slice(0, 12)}`);
  return new Set(tree.stdout.split("\0").filter(Boolean));
}

async function read(git: (...args: string[]) => Promise<Result>, ...args: string[]) {
  const answer = await git(...args);
  const reason = answer.stderr.trim().split("\n").at(-1);
  if (answer.code !== 0) throw new Error(`git ${args[0]} failed${reason ? `: ${reason}` : ` with exit ${answer.code}`}`);
  return answer.stdout;
}

async function stillWritten(git: (...args: string[]) => Promise<Result>, note: PendingNote) {
  return (await read(git, "ls-tree", "--name-only", note.last, "--", note.path)).trim() !== "";
}

function waiting(carried: PendingNote[], fresh: PendingNote[], present: Set<string>) {
  const notes = new Map(carried.map((note) => [note.path, note]));
  for (const note of fresh) {
    const known = notes.get(note.path);
    notes.set(note.path, known ? { ...note, since: known.since, waitingSince: known.waitingSince } : note);
  }
  return [...notes.values()].filter((note) => present.has(note.path))
    .sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince) || a.path.localeCompare(b.path));
}

async function linesAdded(git: (...args: string[]) => Promise<Result>, note: PendingNote, text: string) {
  const log = await read(git, "log", "--format=%x1e%H%x1f%s", "-p", "-U0", "--no-renames", "--relative", note.since ? `${note.since}..${note.last}` : note.last, "--", note.path);
  const standing = new Set(text.split("\n").filter((line) => line.trim()));
  const added = new Set<string>();
  const syncs: string[] = [];
  for (const entry of log.split("\x1e").slice(1)) {
    const [header = "", ...body] = entry.split("\n");
    const [commit = "", subject = ""] = header.split("\x1f");
    if (!subject.startsWith("memory: ")) continue;
    let inHunk = false;
    let kept = false;
    for (const line of body) {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@ ")) inHunk = true;
      else if (inHunk && line.startsWith("+")) {
        added.add(line.slice(1));
        kept ||= standing.has(line.slice(1));
      }
    }
    if (kept) syncs.push(commit);
  }
  return { lines: text.split("\n").filter((line) => line.trim() && added.has(line)).join("\n"), syncs };
}

async function syncWindows(git: (...args: string[]) => Promise<Result>, head: string) {
  const log = await read(git, "log", "--topo-order", "--reverse", "--format=%H%x1f%aI%x1f%s", "-E", "--grep=^memory: ", head);
  const syncs = log.split("\n").flatMap((line) => {
    const [commit = "", at = "", ...subject] = line.split("\x1f");
    const machine = /^memory: ([^\s\p{C}]+)$/u.exec(subject.join("\x1f"))?.[1];
    return machine ? [{ commit, machine, at: Date.parse(at) }] : [];
  });
  const previous = new Map<string, number>();
  const windows = new Map<string, SyncWindow>();
  for (const sync of syncs) {
    windows.set(sync.commit, { machine: sync.machine, from: previous.get(sync.machine) ?? -Infinity, to: sync.at });
    previous.set(sync.machine, sync.at);
  }
  return windows;
}

function question(memory: string, lines: string, text: string, writer: Digest) {
  return redactCredentials([`Memory: ${memory}`, `Lines that sessions added since the last check and that the text still holds:\n${clip(redactCredentials(lines), 6000)}`, `Text after the last session:\n${clip(redactCredentials(text), 6000)}`, `Session:\n${render(writer)}`].join("\n\n"));
}

function recheck(state: string, checkout: string, now: number) {
  recordRuns(state, now);
  return mostRead(state, recheckDays, now).filter(({ path }) => {
    const text = readText(join(checkout, path));
    const touched = Math.max(0, ...["modified", "verified"].map((name) => Date.parse(frontmatterField(text, name) ?? "") || 0));
    return text && now - touched > recheckDays * day;
  }).slice(0, 5);
}

type Tally = { fresh: number; carried: number; left: number; empty: number };

function report(run: string, since: string, tally: Tally, results: Checked[], failed: string[], rechecks: Array<{ path: string; sessions: number }>) {
  const groups = verdictOrder.flatMap((verdict) => {
    const group = results.filter((result) => result.verdict.verdict === verdict).sort((a, b) => a.memory.localeCompare(b.memory));
    return group.length ? [`## ${verdict} (${group.length})`, "", ...group.map(({ memory, session, verdict: answer }) => [
      `- \`${memory}\`: ${oneLine(answer.reason)}`,
      ...(answer.evidence ? [`  Evidence: ${oneLine(answer.evidence)}`] : []),
      ...(answer.correction ? [`  Correction: ${oneLine(answer.correction)}`] : []),
      ...(session ? [`  Session: ${session}`] : []),
    ].join("\n")), ""] : [];
  });
  return [
    `# Write audit ${basename(run)}`, "",
    `${tally.fresh} notes changed by sessions since ${since ? since.slice(0, 12) : "the start"}${tally.carried ? `, and ${tally.carried} carried from earlier runs` : ""}; ${results.length} checked.${tally.empty ? ` ${tally.empty} had no line left that a session added.` : ""}${tally.left ? ` ${tally.left} wait for the next run.` : ""}`,
    failed.length ? `Checks failed on:\n${failed.map((line) => `- ${oneLine(line)}`).join("\n")}` : "", "",
    ...groups,
    "## Recheck", "",
    rechecks.length ? "The most-read notes that nobody wrote or verified for 30 days. Check each against the code or the machines." : "No much-read note is older than 30 days.",
    ...rechecks.map(({ path, sessions }) => `- \`${path}\`: opened in ${sessions} sessions`),
  ].filter((line, index, lines) => line !== "" || lines[index - 1] !== "").join("\n");
}

export async function audit(run: string, io: AuditIo): Promise<string> {
  const checkout = memoryCheckout(io.home, io.env);
  const state = stateDir(io.home, io.env);
  const git = (...args: string[]) => io.git(["-C", checkout, ...args]);
  if ((await git("fetch", "--quiet", "origin", "main")).code !== 0) throw new Error(`cannot fetch the memory repo in ${checkout}`);
  const head = (await git("rev-parse", "--verify", "origin/main")).stdout.trim();
  if (!head) throw new Error(`the memory repo in ${checkout} has no origin/main`);
  const statePath = join(state, "audit.json");
  const saved = (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {}) as AuditState;
  const kept = saved.audited === "" || (saved.audited !== undefined && (await git("merge-base", "--is-ancestor", saved.audited, head)).code === 0);
  const rewound = saved.audited !== undefined && !kept;
  const since = kept ? saved.audited! : rewound ? "" : (await git("rev-list", "-1", `--before=${new Date(io.now() - day).toISOString()}`, "origin/main")).stdout.trim();
  const fresh = await syncedNotes(git, since, head);
  const list = waiting(kept ? saved.pending ?? [] : [], fresh, await notesAt(git, head));
  const freshPaths = new Set(fresh.map((note) => note.path));
  const digests = runDirs(state).flatMap((name) => digestsOf(join(state, name)));
  mkdirSync(join(run, "audit"), { recursive: true, mode: 0o700 });
  const results: Checked[] = [];
  const failed: string[] = [];
  const done = new Set<string>();
  const failedAt = new Date(io.now()).toISOString();
  const retried = new Set<string>();
  let empty = 0;
  const chosen: PendingNote[] = [];
  const deleted = new Set<string>();
  for (const note of list) {
    if (chosen.length >= io.limit) break;
    try {
      if (await stillWritten(git, note)) chosen.push(note);
      else deleted.add(note.path);
    } catch (error) {
      failed.push(`${note.path}: ${failureOf(error)}`);
      retried.add(note.path);
      break;
    }
  }
  let windowsOnce: Promise<Map<string, SyncWindow>> | undefined;
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next < chosen.length) {
      const note = chosen[next++]!;
      const memory = note.path;
      try {
        const text = await read(git, "show", `${note.last}:./${memory}`);
        const { lines, syncs } = await linesAdded(git, note, text);
        if (!lines) {
          empty++;
          done.add(memory);
          continue;
        }
        const windowOf = await (windowsOnce ??= syncWindows(git, head));
        const windows = syncs.flatMap((commit) => windowOf.get(commit) ?? []);
        const writer = writerOf(digests, memory, windows, frontmatterField(text, "originSessionId"));
        const verdict: Checked["verdict"] = writer
          ? redactValue(await io.checker(question(memory, lines, text, writer), run)) as Verdict
          : { verdict: "no session", reason: "No digest on the hub is of a session that ran when the sync added these lines: a Mac session, one older than the runs, or one whose digest missed the write.", evidence: "", correction: "" };
        const session = writer && `${writer.machine} ${writer.provider} ${writer.session}`;
        writeFileSync(join(run, "audit", `${memory.replaceAll("/", "__")}.json`), JSON.stringify({ memory, session, verdict }), { mode: 0o600 });
        results.push({ memory, session, verdict });
        done.add(memory);
      } catch (error) {
        failed.push(`${memory}: ${failureOf(error)}`);
        retried.add(memory);
      }
    }
  }));
  const alive = list.filter((note) => !deleted.has(note.path));
  const pending = alive.filter((note) => !done.has(note.path)).map((note) => retried.has(note.path) ? { ...note, waitingSince: failedAt } : note);
  const tally = { fresh: alive.filter((note) => freshPaths.has(note.path)).length, carried: alive.filter((note) => !freshPaths.has(note.path)).length, left: pending.length, empty };
  writeFileSync(statePath, JSON.stringify({ audited: head, pending }), { mode: 0o600 });
  writeFileSync(join(run, "audit.md"), report(run, since, tally, results, failed, recheck(state, checkout, io.now())), { mode: 0o600 });
  io.say(`Hedge dream: audited ${results.length} of ${alive.length} notes waiting for a check. Audit: ${join(run, "audit.md")}`);
  return run;
}

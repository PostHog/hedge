import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { Finding, Findings } from "./analyze.ts";
import { indexLimit } from "../notes.ts";
import { indexLinks, isIndex, markdownFiles, notMemory } from "./budget.ts";
import type { Digest, Effort } from "./digest.ts";

type Hit = Pick<Finding, "kind" | "reach" | "memory" | "importance"> & { topic: string };
export type SessionRecord = {
  machine: string; provider: string; repo: string; startedAt: string; endedAt: string;
  taskType?: string; tokens?: number; effort?: Effort; memoryReads: string[]; indexesLoaded?: string[];
  parts: Record<string, Hit[]>;
};
type Ledger = Record<string, SessionRecord>;
export type Memory = { path: string; name: string; aliases: Set<string>; addedAt?: string; firstCommitAt: string; topics: Set<string> };
export type Git = (args: string[]) => Promise<string>;
type Line = { end: number; lineEnd: number; line: number };
type Exposure = "line" | "no line" | "unknown";
type Listings = Map<string, Map<string, Line>>;

const mistakes = new Set(["repeated-failure", "correction", "missing-knowledge"]);
const keepWeeks = 26;
const day = 86_400_000;
const triggerRecallEnded = "2026-11-27";
const claudeMemoryLines = 200;
const claudeMemoryChars = 25_000;
const hookLoads = (index: string) => index === "MEMORY.md" || /^projects\/[^/]+\/INDEX\.md$/.test(index);
const shownByHook = ({ end }: Line) => end <= indexLimit;
const shownToClaude = ({ line, lineEnd }: Line) => line <= claudeMemoryLines && lineEnd <= claudeMemoryChars;
const slug = (value: string) => basename(value.trim(), ".md").toLowerCase();
const isMemory = (path: string) => path.endsWith(".md") && !isIndex(path) && path !== "README.md" && !notMemory.has(path.split("/")[0]!);

const utc = (at: string) => new Date(at).toISOString();
const existedAt = (memory: Memory, at: string) => !memory.addedAt || Date.parse(memory.addedAt) < Date.parse(at);
const pathsOf = (memory: Memory) => [memory.path, ...memory.aliases];

const readLedger = (state: string): Ledger => existsSync(join(state, "ledger.json")) ? JSON.parse(readFileSync(join(state, "ledger.json"), "utf8")) : {};

export function recordRuns(state: string, now = Date.now()): number {
  const ledger = readLedger(state);
  for (const run of readdirSync(state).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))) {
    const findings = join(state, run, "findings");
    if (!existsSync(findings)) continue;
    for (const file of readdirSync(findings)) {
      const digestPath = join(state, run, "digests", file);
      if (!existsSync(digestPath)) continue;
      const item = JSON.parse(readFileSync(digestPath, "utf8")) as Digest;
      const parsed = JSON.parse(readFileSync(join(findings, file), "utf8"));
      const answer: Findings = Array.isArray(parsed) ? { findings: parsed } : parsed;
      const key = `${item.provider}:${item.session}`;
      const known = ledger[key];
      const latest = !known || known.endedAt <= item.endedAt;
      ledger[key] = {
        ...known,
        ...(latest ? {
          machine: item.machine, provider: item.provider, repo: item.repo, startedAt: known?.startedAt || item.startedAt, endedAt: item.endedAt,
          tokens: item.tokens, effort: item.effort ?? known?.effort,
        } : {}),
        taskType: known?.taskType ?? answer.taskType,
        memoryReads: [...new Set([...(known?.memoryReads ?? []), ...item.memoryReads])],
        ...(item.indexesLoaded ? { indexesLoaded: [...new Set([...(known?.indexesLoaded ?? []), ...item.indexesLoaded])] } : {}),
        parts: {
          ...known?.parts,
          [file]: answer.findings.map((finding) => ({
            kind: finding.kind, reach: finding.reach, memory: finding.memory, importance: finding.importance,
            topic: slug(finding.topic || finding.memory || ""),
          })),
        },
      } as SessionRecord;
    }
  }
  const cutoff = new Date(now - keepWeeks * 7 * day).toISOString();
  for (const [key, record] of Object.entries(ledger)) if ((record.startedAt || record.endedAt) < cutoff) delete ledger[key];
  writeFileSync(join(state, "ledger.json"), JSON.stringify(ledger), { mode: 0o600 });
  return Object.keys(ledger).length;
}

type Change = { status: string; from: string; to: string };

function memoryChanges(lines: string): Change[] {
  const changes = lines.trim().split("\n").filter(Boolean).map((line) => {
    const [status = "", from = "", to = from] = line.split("\t");
    return { status: status.charAt(0), from, to };
  }).filter((change) => isMemory(change.to));
  const removed = changes.filter((change) => change.status === "D");
  const added = changes.filter((change) => change.status === "A");
  const sameName = <T extends Change>(items: T[], path: string) => items.filter((change) => basename(change.to) === basename(path));
  const moves = added.flatMap((change) => {
    const gone = sameName(removed, change.to);
    return gone.length === 1 && sameName(added, change.to).length === 1 ? [{ status: "R", from: gone[0]!.from, to: change.to }] : [];
  });
  const moved = new Set(moves.flatMap((move) => [move.from, move.to]));
  return [...changes.filter((change) => !moved.has(change.to)), ...moves];
}

function topicTarget(subject: string, changes: Change[]): string | undefined {
  const named = slug(/^\w+:\s*(.+)$/.exec(subject)?.[1] ?? "");
  const kept = changes.filter((change) => change.status !== "D");
  if (changes.some((change) => change.status === "D" && slug(change.from) === named)) return undefined;
  return kept.find((change) => slug(change.to) === named)?.to ?? (kept.length === 1 ? kept[0]!.to : undefined);
}

export async function readMemories(checkout: string, git: Git): Promise<Memory[]> {
  const memories = new Map<string, Memory>();
  const commits = (await git(["log", "--relative", "--reverse", "--find-renames", "--name-status", "--format=%x1e%cI%x1f%B%x1f", "--", "."])).split("\x1e").slice(1).map((chunk) => {
    const [at = "", body = "", lines = ""] = chunk.split("\x1f");
    return { date: utc(at), body, changes: memoryChanges(lines) };
  });
  for (const { date, body, changes } of commits) {
    for (const change of changes) {
      if (change.status === "D") { memories.delete(change.from); continue; }
      const memory = memories.get(change.from) ?? { path: change.to, name: "", aliases: new Set<string>(), firstCommitAt: date, topics: new Set<string>() };
      for (const other of memories.values()) other.aliases.delete(change.to);
      memories.delete(change.from);
      if (change.from !== change.to) memory.aliases.add(change.from);
      memory.path = change.to;
      memory.name = slug(change.to);
      memory.topics.add(memory.name);
      memories.set(memory.path, memory);
    }
    const kept = changes.filter((change) => change.status !== "D").map((change) => change.to);
    const target = memories.get(topicTarget(body.split("\n")[0] ?? "", changes) ?? "");
    const topics = [...body.matchAll(/^Topics?:\s*(.+)$/gim)].flatMap((match) => match[1]!.split(/[,\s]+/)).map(slug).filter(Boolean);
    for (const topic of topics.filter((topic) => !kept.some((path) => slug(path) === topic))) target?.topics.add(topic);
  }
  const reachedMain = new Map<string, string>();
  const merged = (await git(["log", "--relative", "--first-parent", "-m", "--diff-filter=A", "--name-only", "--format=%x1e%cI", "--", "."])).split("\x1e").slice(1);
  for (const chunk of merged) {
    const [at = "", ...paths] = chunk.trim().split("\n");
    for (const path of paths.filter(Boolean)) if (!reachedMain.has(path)) reachedMain.set(path, utc(at));
  }
  const importedAt = [...reachedMain.values()].sort()[0] ?? "";
  for (const memory of memories.values()) {
    const mainDate = pathsOf(memory).flatMap((path) => reachedMain.get(path) ?? []).sort()[0] ?? "";
    const added = mainDate > memory.firstCommitAt ? mainDate : memory.firstCommitAt;
    memory.addedAt = added > importedAt ? added : undefined;
  }
  return [...memories.values()].filter((memory) => existsSync(join(checkout, memory.path)));
}

export function mostRead(state: string, days: number, now: number): Array<{ path: string; sessions: number }> {
  const cutoff = new Date(now - days * day).toISOString();
  const counts = new Map<string, number>();
  for (const record of Object.values(readLedger(state))) {
    if ((record.endedAt || "") < cutoff) continue;
    for (const path of new Set(record.memoryReads)) if (!isIndex(path)) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts].map(([path, sessions]) => ({ path, sessions })).sort((a, b) => b.sessions - a.sessions || a.path.localeCompare(b.path));
}

type Session = SessionRecord & { key: string; week: string; hits: Hit[] };

export function weekOf(at: string): string {
  const date = new Date(at.slice(0, 10));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

const columnOf = (at: string) => {
  const week = weekOf(at);
  return week === weekOf(triggerRecallEnded) && utc(at) >= triggerRecallEnded ? triggerRecallEnded : week;
};

function readListings(checkout: string): Listings {
  const listings: Listings = new Map();
  for (const index of markdownFiles(checkout).map((path) => relative(checkout, path)).filter(isIndex)) {
    const text = readFileSync(join(checkout, index), "utf8").trim();
    for (const { target, end } of indexLinks(checkout, index, text)) {
      const lines = listings.get(target) ?? new Map<string, Line>();
      const lineEnd = text.indexOf("\n", end) === -1 ? text.length : text.indexOf("\n", end);
      if (!lines.has(index)) lines.set(index, { end, lineEnd, line: text.slice(0, end).split("\n").length });
      listings.set(target, lines);
    }
  }
  return listings;
}

const median = (values: number[]) => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
const share = (count: number, total: number) => total ? count / total : undefined;
const rate = (hits: number, total: number) => total ? hits / total : 0;
const rate100 = (hits: number, total: number) => total ? hits / total * 100 : undefined;

export type Card = ReturnType<typeof scorecard>;

export function scorecard(ledger: Ledger, memories: Memory[], listings: Listings, usage: Record<string, string>, now: number) {
  const byTopic = new Map<string, Memory[]>();
  for (const memory of memories) for (const topic of memory.topics) byTopic.set(topic, [...(byTopic.get(topic) ?? []), memory]);
  const covering = (hit: Hit) => [...new Set([...(byTopic.get(hit.topic) ?? []), ...(hit.memory ? byTopic.get(slug(hit.memory)) ?? [] : [])])];
  const sessions: Session[] = Object.entries(ledger).filter(([, record]) => record.startedAt).map(([key, record]) => ({
    ...record, key, week: columnOf(record.startedAt), hits: Object.values(record.parts).flat(),
  }));
  const reads = (session: Session) => new Set(session.memoryReads.filter((path) => !isIndex(path)));
  const readIt = (session: Session, memory: Memory) => pathsOf(memory).some((path) => reads(session).has(path));
  const got = (session: Session, index: string, line: Line) => session.memoryReads.includes(index)
    || (session.provider === "claude" && index === "MEMORY.md" ? shownToClaude(line) : !!session.indexesLoaded?.includes(index) && shownByHook(line));
  const exposure = (session: Session, memory: Memory): Exposure => {
    const lines = [...listings.get(memory.path) ?? []];
    if (lines.some(([index, line]) => got(session, index, line))) return "line";
    return !session.indexesLoaded && lines.some(([index, line]) => hookLoads(index) && shownByHook(line)) ? "unknown" : "no line";
  };
  const repeats = (session: Session) => new Set(session.hits.filter((hit) => mistakes.has(hit.kind))
    .flatMap(covering).filter((memory) => existedAt(memory, session.startedAt)));
  const misses = (session: Session) => [...repeats(session)].filter((memory) => !readIt(session, memory));
  const missedLines = (session: Session) => misses(session).filter((memory) => exposure(session, memory) === "line");
  const unlisted = (session: Session) => misses(session).filter((memory) => exposure(session, memory) === "no line");

  const strata = new Map<string, Session[]>();
  for (const session of sessions.filter((item) => item.effort && item.taskType)) {
    const key = `${session.repo}/${session.taskType}`;
    strata.set(key, [...(strata.get(key) ?? []), session]);
  }
  const typical = new Map([...strata].map(([key, group]) => [key, { tokens: median(group.map((item) => item.effort!.tokens)) ?? 0, toolCalls: median(group.map((item) => item.effort!.toolCalls)) ?? 0 }]));
  const effortIndex = (group: Session[], field: "tokens" | "toolCalls") => median(group.flatMap((session) => {
    const base = session.effort && session.taskType ? typical.get(`${session.repo}/${session.taskType}`)?.[field] : undefined;
    return base ? [session.effort![field] / base] : [];
  }));
  const measure = (group: Session[]) => ({
    sessions: group.length,
    repeatsPer100: (share(group.filter((session) => repeats(session).size > 0).length, group.length) ?? NaN) * 100,
    reach: share(group.filter((session) => reads(session).size > 0).length, group.length),
    missesPer100: (share(group.filter((session) => missedLines(session).length > 0).length, group.length) ?? NaN) * 100,
    unlistedPer100: (share(group.filter((session) => unlisted(session).length > 0).length, group.length) ?? NaN) * 100,
    correctionsPerSession: share(group.flatMap((session) => session.hits.filter((hit) => hit.kind === "correction")).length, group.length),
    tokensIndex: effortIndex(group, "tokens"),
    toolCallsIndex: effortIndex(group, "toolCalls"),
    errorsBeforeEdit: mean(group.flatMap((session) => session.effort ? [session.effort.errors] : [])),
  });

  const thisWeek = weekOf(new Date(now).toISOString());
  const weeks = [...new Set(sessions.map((session) => session.week))].filter((week) => weekOf(week) < thisWeek).sort().reverse().slice(0, 4);
  const weekly = weeks.map((week) => ({ week, ...measure(sessions.filter((session) => session.week === week)) }));

  const perMemory = memories.map((memory) => {
    const before = sessions.filter((session) => !existedAt(memory, session.startedAt));
    const after = sessions.filter((session) => existedAt(memory, session.startedAt));
    const hitBy = (session: Session) => session.hits.some((hit) => mistakes.has(hit.kind) && covering(hit).includes(memory));
    const recurring = after.filter(hitBy);
    const opened = after.filter((session) => readIt(session, memory));
    const unopened = recurring.filter((session) => !readIt(session, memory));
    return {
      memory,
      hitsBefore: before.filter(hitBy).length, sessionsBefore: before.length,
      hitsAfter: recurring.length, sessionsAfter: after.length,
      recurringWhileRead: recurring.filter((session) => readIt(session, memory)).length,
      recurringPastItsLine: unopened.filter((session) => exposure(session, memory) === "line").length,
      recurringUnlisted: unopened.filter((session) => exposure(session, memory) === "no line").length,
      recurringUnrecorded: unopened.filter((session) => exposure(session, memory) === "unknown").length,
      opened: opened.length || (pathsOf(memory).some((path) => (usage[path] ?? "") > (memory.addedAt ?? "")) ? 1 : 0),
      helped: sessions.flatMap((session) => session.hits).filter((hit) => hit.kind === "memory-helped" && covering(hit).includes(memory)).length,
      ageDays: Math.floor((now - Date.parse(memory.addedAt ?? memory.firstCommitAt)) / day),
    };
  });
  const payoff = (item: typeof perMemory[number]) => item.helped
    + Math.max(0, rate(item.hitsBefore, item.sessionsBefore) - rate(item.hitsAfter, item.sessionsAfter)) * item.sessionsAfter;
  const best = perMemory.filter((item) => payoff(item) > 0).sort((a, b) => payoff(b) - payoff(a)).slice(0, 3);
  const unopenedAdvice = (item: typeof perMemory[number]) => [
    ...(item.recurringPastItsLine ? [`recurs although its index line was loaded, never opened (${item.recurringPastItsLine}): sharpen its index line`] : []),
    ...(item.recurringUnlisted ? [`recurs in sessions that got no index line for it (${item.recurringUnlisted}): list it, or move its line up, in an index those sessions load`] : []),
    ...(item.recurringUnrecorded ? [`recurs and was never opened, in sessions with no record of their indexes (${item.recurringUnrecorded}): check its index line`] : []),
  ].join("; ");
  const verdict = (item: typeof perMemory[number]) =>
    item.recurringWhileRead ? `recurs although read (${item.recurringWhileRead}): rewrite it or turn it into a check`
      : unopenedAdvice(item) || (!item.opened && !item.helped && item.ageDays >= 14 ? `not read in ${item.ageDays} days: prune it` : undefined);
  const worst = perMemory.filter((item) => item.ageDays >= 7 && verdict(item) && !best.includes(item))
    .sort((a, b) => b.recurringWhileRead - a.recurringWhileRead || b.hitsAfter - a.hitsAfter || b.ageDays - a.ageDays).slice(0, 3);
  const compared = perMemory.filter((item) => item.sessionsBefore && item.sessionsAfter);
  const beforeAfter = {
    memories: compared.filter((item) => item.hitsBefore || item.hitsAfter).length,
    before: rate(compared.reduce((sum, item) => sum + item.hitsBefore, 0), compared.reduce((sum, item) => sum + item.sessionsBefore, 0)) * 100,
    after: rate(compared.reduce((sum, item) => sum + item.hitsAfter, 0), compared.reduce((sum, item) => sum + item.sessionsAfter, 0)) * 100,
  };
  return { weekly, beforeAfter, best: best.map((item) => ({ ...item, payoff: payoff(item) })), worst: worst.map((item) => ({ ...item, verdict: verdict(item)! })), sessions: sessions.length };
}

const show = (value: number | undefined, digits = 1) => value === undefined || Number.isNaN(value) ? "–" : value.toFixed(digits);
const percent = (value: number | undefined) => value === undefined ? "–" : `${Math.round(value * 100)}%`;

const spansTriggerRecallEnd = (weekly: Card["weekly"]) => weekly.some((week) => week.week < triggerRecallEnded) && weekly.some((week) => week.week >= triggerRecallEnded);

export function renderScorecard(card: Card): string {
  const { weekly, beforeAfter } = card;
  const row = (label: string, pick: (week: Card["weekly"][number]) => string) => `| ${label} | ${weekly.map(pick).join(" | ")} |`;
  const lines = [
    "## Memory scorecard", "",
    weekly.length ? `| Week of | ${weekly.map((week) => week.week.slice(5)).join(" | ")} |` : "No complete week in the ledger yet.",
    ...(weekly.length ? [
      `| --- |${weekly.map(() => " --- |").join("")}`,
      row("1. Repeat mistakes on remembered topics, per 100 sessions", (week) => show(week.repeatsPer100)),
      row("2. Reach: sessions that opened a memory", (week) => percent(week.reach)),
      row("   Misses: covered, its index line loaded, unopened, per 100 sessions", (week) => show(week.missesPer100)),
      row("   Unlisted: covered, no line for it in what the session loaded, per 100 sessions", (week) => show(week.unlistedPer100)),
      row("3. Corrections per session", (week) => show(week.correctionsPerSession, 2)),
      row("4. Tokens before first edit (1.00 = typical for repo and task)", (week) => show(week.tokensIndex, 2)),
      row("   Tool calls before first edit (same scale)", (week) => show(week.toolCallsIndex, 2)),
      row("   Errors before first edit, mean", (week) => show(week.errorsBeforeEdit, 2)),
      row("Sessions", (week) => String(week.sessions)),
    ] : []),
    ...(spansTriggerRecallEnd(weekly) ? ["", `Trigger recall ended on ${triggerRecallEnded} (PostHog/hedge#367). The columns from ${triggerRecallEnded.slice(5)} on are a new series: compare them only with each other.`] : []),
    "",
    beforeAfter.memories ? `Before and after a memory merged: ${show(beforeAfter.before)} → ${show(beforeAfter.after)} repeats per 100 sessions on its topics, across ${beforeAfter.memories} memories.` : "No memory has sessions before and after its merge yet.",
    "", "**Paid off most**",
    ...(card.best.length ? card.best.map((item, index) => `${index + 1}. \`${item.memory.path}\`: helped ${item.helped}, repeats ${show(rate100(item.hitsBefore, item.sessionsBefore))} → ${show(rate100(item.hitsAfter, item.sessionsAfter))} per 100 sessions`) : ["None yet."]),
    "", "**Paid off least**",
    ...(card.worst.length ? card.worst.map((item, index) => `${index + 1}. \`${item.memory.path}\`: ${item.verdict}`) : ["None yet."]),
  ];
  return `${lines.join("\n")}\n`;
}

export async function scorecardText(state: string, checkout: string, git: Git, now: number): Promise<string> {
  if (!existsSync(state)) return "No dream state on this machine. Run the scorecard on the hub.\n";
  recordRuns(state, now);
  const usagePath = join(state, "usage.json");
  return renderScorecard(scorecard(readLedger(state), await readMemories(checkout, git), readListings(checkout), existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, "utf8")) : {}, now));
}

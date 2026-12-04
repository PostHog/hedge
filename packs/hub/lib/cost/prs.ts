import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../coder.ts";
import { requireHubRole } from "../hub-job.ts";
import { addSpend, dailyDir, isDay, noTokens, roundedSpend, tokenTotal, type Daily, type Spend } from "./report.ts";
import type { PullRequestLink, ThreadInfo } from "./sessions.ts";

export type PrsDeps = { home: string; env: Env; print(text: string): void };
type Bucket = Spend & { threads: Set<string> };
type Seen = ThreadInfo & { builtAt: number };
type Owner = { pr: PullRequestLink } | { several: true } | { none: true };

export const prsUsage = "Usage: hedge cost prs [--since <YYYY-MM-DD>] [--json]";
const dayFile = /^\d{4}-\d{2}-\d{2}\.json$/;

function parse(args: string[]): { since: string; json: boolean } {
  let since = "";
  let json = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--json" && !json) json = true;
    else if (args[index] === "--since" && !since && isDay(args[index + 1] ?? "")) since = args[++index]!;
    else throw new Error(prsUsage);
  }
  return { since, json };
}

function ownerOf(thread: string, lineage: Map<string, Seen>): Owner {
  const seen = new Set<string>();
  for (let current: string | undefined = thread; current && !seen.has(current); current = lineage.get(current)?.parent) {
    seen.add(current);
    const info = lineage.get(current);
    if (info?.prs.length === 1) return { pr: info.prs[0]! };
    if (info && info.prs.length > 1) return { several: true };
  }
  return { none: true };
}

function readDaily(path: string): Daily | undefined {
  try {
    const daily = JSON.parse(readFileSync(path, "utf8")) as Daily;
    return Array.isArray(daily?.threads) && daily.lineage && typeof daily.lineage === "object" && Array.isArray(daily.unreached) ? daily : undefined;
  } catch {
    return undefined;
  }
}

const bucket = (): Bucket => ({ tokens: noTokens(), pp: 0, threads: new Set() });
const rounded = <T extends Bucket>({ threads, ...spend }: T) => ({ ...roundedSpend(spend), threads: threads.size });

export function prs(args: string[], deps: PrsDeps): number {
  requireHubRole(deps.home, "cost prs");
  const { since, json } = parse(args);
  const dir = dailyDir(deps.home, deps.env);
  const lineage = new Map<string, Seen>();
  const spent: Daily["threads"] = [];
  const days: string[] = [];
  const incomplete: string[] = [];
  const unreadable: string[] = [];
  for (const file of existsSync(dir) ? readdirSync(dir).filter((name) => dayFile.test(name)).sort() : []) {
    const daily = readDaily(join(dir, file));
    if (!daily) { unreadable.push(file.slice(0, -".json".length)); continue; }
    for (const [thread, info] of Object.entries(daily.lineage)) {
      const known = lineage.get(thread);
      if (!known || known.builtAt <= daily.builtAt) lineage.set(thread, { ...info, builtAt: daily.builtAt });
    }
    if (daily.day < since) continue;
    days.push(daily.day);
    spent.push(...daily.threads);
    if (daily.unreached.length) incomplete.push(daily.day);
  }
  const byPr = new Map<string, Bucket & PullRequestLink>();
  const several = bucket();
  const none = bucket();
  for (const thread of spent) {
    const owner = ownerOf(thread.thread, lineage);
    const into = "pr" in owner ? byPr.get(owner.pr.url) ?? byPr.set(owner.pr.url, { ...owner.pr, ...bucket() }).get(owner.pr.url)! : "several" in owner ? several : none;
    addSpend(into, thread.tokens, thread.pp);
    into.threads.add(thread.thread);
  }
  const answer = {
    since: since || days[0] || null,
    prs: [...byPr.values()].map(rounded).sort((a, b) => b.pp - a.pp),
    several: rounded(several), none: rounded(none), incomplete, unreadable,
  };
  if (json) {
    deps.print(`${JSON.stringify(answer)}\n`);
    return 0;
  }
  const line = (label: string, row: ReturnType<typeof rounded>) => `  ${row.pp.toFixed(2)} pp  ${tokenTotal(row.tokens)} tokens  ${row.threads} threads  ${label}`;
  deps.print([
    `Cost per pull request since ${answer.since ?? "the first report"}, from ${days.length} daily reports:`,
    ...answer.prs.map((row) => line(`${row.url}${row.state ? ` (${row.state})` : ""}`, row)),
    line("threads with several pull requests", answer.several),
    line("threads with no pull request", answer.none),
    ...(incomplete.length ? [`Days whose report missed a machine or its T3, so some threads may lack their pull request: ${incomplete.join(", ")}.`] : []),
    ...(unreadable.length ? [`Daily reports it could not read, so their threads and links are left out: ${unreadable.join(", ")}.`] : []),
    "",
  ].join("\n"));
  return 0;
}

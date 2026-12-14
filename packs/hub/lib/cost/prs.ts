import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../process.ts";
import { requireHubRole } from "../hub-job.ts";
import { addSpend, dailyDir, isDay, noTokens, roundedSpend, tokenTotal, type Daily, type Spend } from "./report.ts";
import type { PullRequestLink, ThreadInfo } from "./sessions.ts";

export type PrsDeps = { home: string; env: Env; print(text: string): void };
type Bucket = Spend & { threads: Set<string> };
type Seen = ThreadInfo & { builtAt: number; day: string; partial: boolean };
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

type Walk = { owner: Owner; partialDays: string[]; lostParent: boolean };

function ownerOf(thread: string, lineage: Map<string, Seen>): Walk {
  const seen = new Set<string>();
  const partialDays: string[] = [];
  for (let current: string | undefined = thread; current && !seen.has(current);) {
    seen.add(current);
    const info = lineage.get(current);
    if (!info) return { owner: { none: true }, partialDays, lostParent: current !== thread };
    if (info.partial) partialDays.push(info.day);
    if (info.prs.length === 1) return { owner: { pr: info.prs[0]! }, partialDays, lostParent: false };
    if (info.prs.length > 1) return { owner: { several: true }, partialDays, lostParent: false };
    current = info.parent;
  }
  return { owner: { none: true }, partialDays, lostParent: false };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isTokens = (value: unknown) => isRecord(value) && Object.keys(noTokens()).every((name) => typeof value[name] === "number");
const isSpendRow = (row: unknown) => isRecord(row) && typeof row.thread === "string" && typeof row.pp === "number" && isTokens(row.tokens);
const isLink = (link: unknown) => isRecord(link) && typeof link.url === "string";
const isInfo = (info: unknown) => isRecord(info) && Array.isArray(info.prs) && info.prs.every(isLink) && (info.parent === undefined || typeof info.parent === "string");

function readDaily(path: string, day: string): Daily | undefined {
  try {
    const daily: unknown = JSON.parse(readFileSync(path, "utf8"));
    const valid = isRecord(daily) && daily.day === day && typeof daily.builtAt === "number" && Array.isArray(daily.threads) && daily.threads.every(isSpendRow)
      && isRecord(daily.lineage) && Object.values(daily.lineage).every(isInfo) && Array.isArray(daily.unreached);
    return valid ? (daily as Daily) : undefined;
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
  const incomplete = new Set<string>();
  const unreadable: string[] = [];
  const lostParents = new Set<string>();
  for (const file of existsSync(dir) ? readdirSync(dir).filter((name) => dayFile.test(name)).sort() : []) {
    const day = file.slice(0, -".json".length);
    const daily = readDaily(join(dir, file), day);
    if (!daily) { unreadable.push(day); continue; }
    for (const [thread, info] of Object.entries(daily.lineage)) {
      const known = lineage.get(thread);
      if (!known || known.builtAt <= daily.builtAt) lineage.set(thread, { ...info, builtAt: daily.builtAt, day, partial: daily.unreached.length > 0 });
    }
    if (day < since) continue;
    days.push(day);
    spent.push(...daily.threads);
    if (daily.unreached.length) incomplete.add(day);
  }
  const byPr = new Map<string, Bucket & PullRequestLink>();
  const several = bucket();
  const none = bucket();
  for (const thread of spent) {
    const { owner, partialDays, lostParent } = ownerOf(thread.thread, lineage);
    for (const day of partialDays) incomplete.add(day);
    if (lostParent) lostParents.add(thread.thread);
    const into = "pr" in owner ? byPr.get(owner.pr.url) ?? byPr.set(owner.pr.url, { ...owner.pr, ...bucket() }).get(owner.pr.url)! : "several" in owner ? several : none;
    addSpend(into, thread.tokens, thread.pp);
    into.threads.add(thread.thread);
  }
  const answer = {
    since: since || days[0] || null,
    prs: [...byPr.values()].map(rounded).sort((a, b) => b.pp - a.pp),
    several: rounded(several), none: rounded(none), incomplete: [...incomplete].sort(), unreadable, lostParents: lostParents.size,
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
    ...(answer.incomplete.length ? [`Days whose report missed a machine or its T3, so some threads may lack their pull request: ${answer.incomplete.join(", ")}.`] : []),
    ...(lostParents.size ? [`Threads whose parent no report holds, so they may lack their pull request: ${lostParents.size}.`] : []),
    ...(unreadable.length ? [`Daily reports it could not read, so their threads and links are left out: ${unreadable.join(", ")}.`] : []),
    "",
  ].join("\n"));
  return 0;
}

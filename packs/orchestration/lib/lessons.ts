import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isReviewName, ledgerRoot } from "../../pull-requests/lib/proof-store.ts";
import {
  descendants, fetchDiscussionFromGitHub, fetchIssueFromGitHub, issueLink, mapRef, proseLines, splitRepository, tableCell, ticketType,
  type Comment, type FetchDiscussion, type FetchIssue, type MapIo, type MapRef, type Ticket,
} from "./wayfinder.ts";

export type LessonsIo = MapIo & { home: string; host: string; rolloutLog(): string; warn(line: string): void };
export type PullRequest = { repo: string; pr: number };
export type PrReview = { pr: string; rounds: number };
export type Signals = { review(pr: PullRequest): PrReview; rollouts(pr: PullRequest): string[]; sources: string[] };

export const rolloutLogSetting = "orchestration.rolloutLog";
const usage = "Usage: hedge lessons <map URL | owner/repo#number | number> [--rollouts <file>]";
const boldFailureLine = /^\s*[-*]\s*❌️?\s+\*\*(.+?)\*\*\s*(.+?)\s*$/u;
const bareFailureLine = /^\s*(?:[-*][\t\p{Zs}]+)?❌️?[\t\p{Zs}]+(\S(?:.*\S)?)\s*$/u;
const pullRequestKey = /\b([\w.-]+\/[\w.-]+)#(\d+)\b/g;
const pullRequestLine = /^PR: https:\/\/github\.com\/([A-Za-z0-9-]+)\/((?!\.\.?\/)[\w.-]+)\/pull\/([1-9]\d{0,9})(?!\S)/;
const settledRollouts = new Set(["rolled-back", "holding"]);

type Failure = { tried: string; happened: string; where: string };
type Rollout = { repo: string; pr: number; stage: string; state: string; note: string };
type Warn = (line: string) => void;
type Shape<T> = { [K in keyof Required<T>]: (value: unknown) => boolean };

const text = (value: unknown) => typeof value === "string";
const integer = (value: unknown) => Number.isInteger(value);
const rolloutShape: Shape<Rollout> = { repo: text, pr: integer, stage: text, state: text, note: text };

export async function readLessons(ref: MapRef, fetchIssue: FetchIssue, fetchDiscussion: FetchDiscussion, signals: (pullRequests: PullRequest[]) => Promise<Signals>, warn: Warn): Promise<string> {
  const map = await fetchDiscussion(ref.owner, ref.repo, ref.number);
  const failures = [...failuresIn(map.body, `[map #${ref.number}](${issueLink(ref)})`), ...failuresInComments(map.comments, "map")];
  const keys = new Map<string, string>();
  const addKey = (value: string) => {
    if (!keys.has(value.toLowerCase())) keys.set(value.toLowerCase(), value);
  };
  boardKeys(map.body).forEach(addKey);
  const unrecorded: Ticket[] = [];
  for (const ticket of await descendants(await fetchIssue(ref.owner, ref.repo, ref.number), fetchIssue)) {
    const [owner, repo] = splitRepository(ticket.repository);
    const { comments } = await fetchDiscussion(owner, repo, ticket.number);
    failures.push(...failuresInComments(comments, `#${ticket.number}`));
    const ticketKeys = comments.flatMap((comment) => recordedPullRequests(comment, warn));
    ticketKeys.forEach(addKey);
    if (!ticketKeys.length && ticket.state === "CLOSED" && ticketType(ticket) === "implement") unrecorded.push(ticket);
  }
  const pullRequests = [...keys.values()].map((value) => ({ repo: value.split("#")[0]!, pr: Number(value.split("#")[1]) }));
  return [...failureTable(failures), "", ...signalLines(pullRequests, await signals(pullRequests), unrecorded)].join("\n");
}

function failuresInComments(comments: Comment[], label: string): Failure[] {
  return comments.flatMap((comment) => failuresIn(comment.body, `[${label}](${comment.url})`));
}

function failuresIn(text: string, where: string): Failure[] {
  return proseLines(text).flatMap((line) => {
    const bold = line.match(boldFailureLine);
    if (bold) return [{ tried: bold[1]!, happened: bold[2]!, where }];
    const bare = line.match(bareFailureLine)?.[1];
    return bare ? [{ tried: bare, happened: "", where }] : [];
  });
}

function failureTable(failures: Failure[]): string[] {
  if (!failures.length) return ["No ❌ lines on the map or its tickets."];
  return ["| Tried | What happened | Where |", "| --- | --- | --- |", ...failures.map(({ tried, happened, where }) => `| ${tableCell(tried)} | ${tableCell(happened)} | ${where} |`)];
}

function boardKeys(mapBody: string): string[] {
  const board = mapBody.split(/^## Stacks\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  return [...board.matchAll(pullRequestKey)].map((match) => `${match[1]}#${match[2]}`);
}

function recordedPullRequests(comment: Comment, warn: Warn): string[] {
  return proseLines(comment.body).flatMap((line) => {
    const match = line.match(pullRequestLine);
    if (match) return [`${match[1]}/${match[2]}#${match[3]}`];
    if (line.startsWith("PR:")) warn(`Skipped "${line.trimEnd()}" in the comment ${comment.url}: a PR: line starts with a pull request URL, with a space before any text, in the form PR: https://github.com/<owner>/<repo>/pull/<number>.`);
    return [];
  });
}

function unrecordedLine(tickets: Ticket[]): string[] {
  if (!tickets.length) return [];
  const links = tickets.map((ticket) => {
    const [owner, repo] = splitRepository(ticket.repository);
    return `[#${ticket.number}](${issueLink({ owner, repo, number: ticket.number })})`;
  });
  return [`- Not checked: no comment on the closed implement tickets ${links.join(", ")} has a usable PR: line, so this report may miss their pull requests.`];
}

function signalLines(pullRequests: PullRequest[], signals: Signals, unrecorded: Ticket[]): string[] {
  if (!pullRequests.length) return ["No stack PRs in the PR: lines of the map's tickets or on its Stacks board.", ...unrecordedLine(unrecorded)];
  const unreviewed = pullRequests.filter((pr) => !signals.review(pr).rounds);
  const lines = pullRequests.flatMap((pr) => {
    const { rounds } = signals.review(pr);
    const parts = [...rounds > 2 ? [`${rounds} review rounds`] : [], ...signals.rollouts(pr)];
    return parts.length ? [`- ${key(pr)}: ${parts.join("; ")}`] : [];
  });
  const quiet = unrecorded.length ? "- partly checked: no stack PR found" : "- none: no stack PR";
  return [
    `PR signals from ${signals.sources.join(" and ")}:`,
    ...lines.length || unreviewed.length === pullRequests.length ? lines : [`${quiet} took more than two review rounds or had a hold or a rollback.`],
    ...unreviewed.length ? [`- No proof ledger on this machine has ${unreviewed.map(key).join(", ")}.`] : [],
    ...unrecordedLine(unrecorded),
  ];
}

export function localReview(home: string, pullRequests: PullRequest[]): PrReview[] {
  return pullRequests.map(({ repo, pr }) => {
    const reviews = join(ledgerRoot(home), repo, String(pr), "reviews");
    const finished = existsSync(reviews) ? readdirSync(reviews).filter((name) => existsSync(join(reviews, name, "findings.md"))) : [];
    return { pr: key({ repo, pr }), rounds: finished.filter(isReviewName).length };
  });
}

function rolloutTrouble(rolloutLog: string, warn: Warn): (pr: PullRequest) => string[] {
  let rollouts: Rollout[] | undefined;
  return ({ repo, pr }) => (rollouts ??= rolloutLog ? validLines(rolloutLog, rolloutShape, warn) : [])
    .filter((entry) => entry.repo === repo && entry.pr === pr && settledRollouts.has(entry.state))
    .map((entry) => `rollout ${entry.state} at ${entry.stage}: ${entry.note}`);
}

function rolloutSource(rolloutLog: string): string {
  if (!rolloutLog) return `no rollout log (${rolloutLogSetting} is empty, so holds and rollbacks are unknown)`;
  return existsSync(rolloutLog) ? `the rollout log ${rolloutLog}` : `no rollout log (${rolloutLog} is missing, so holds and rollbacks are unknown)`;
}

const key = ({ repo, pr }: PullRequest) => `${repo}#${pr}`;

const detailedWarnings = 5;

function validLines<T>(path: string, shape: Shape<T>, warn: Warn): T[] {
  if (!existsSync(path)) return [];
  let skipped = 0;
  const valid = readFileSync(path, "utf8").split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    const skip = (reason: string) => {
      if (++skipped <= detailedWarnings) warn(`Skipped line ${index + 1} of ${path}: ${reason}.`);
      return [];
    };
    let value: unknown;
    try { value = JSON.parse(line); } catch { return skip("not valid JSON"); }
    return matches(value, shape) ? [value as T] : skip("missing or mistyped fields");
  });
  const more = skipped - detailedWarnings;
  if (more > 0) warn(`Skipped ${more} more ${more === 1 ? "line" : "lines"} of ${path}.`);
  return valid;
}

function matches<T>(value: unknown, shape: Shape<T>): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.entries<(field: unknown) => boolean>(shape).every(([field, check]) => check(record[field]));
}

export function expandHome(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}

export async function runLessons(args: string[], io: LessonsIo): Promise<number> {
  const [map, flag, file, ...rest] = args;
  if (!map || rest.length || (flag && (flag !== "--rollouts" || !file))) throw new Error(usage);
  const ref = mapRef(map, usage, io.tracker);
  const rolloutLog = expandHome(file ?? io.rolloutLog(), io.home);
  const signals = async (pullRequests: PullRequest[]): Promise<Signals> => {
    const reviews = new Map(localReview(io.home, pullRequests).map((review) => [review.pr, review]));
    return {
      review: (pr) => reviews.get(key(pr))!,
      rollouts: rolloutTrouble(rolloutLog, io.warn),
      sources: [`the proof ledger on ${io.host}`, rolloutSource(rolloutLog)],
    };
  };
  io.print(await readLessons(ref, io.fetchIssue ?? fetchIssueFromGitHub, io.fetchDiscussion ?? fetchDiscussionFromGitHub, signals, io.warn));
  return 0;
}

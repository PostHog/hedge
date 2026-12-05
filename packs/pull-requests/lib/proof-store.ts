import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unanswered } from "./proof-findings.ts";

export const ledgerRoot = (home: string) => join(home, ".local/state/hedge/proof");

export const isReviewName = (name: string) => /^(\d+|final-\d+)$/.test(name);

export type PullHead = { repository: string | null; branch: string };

export type OpenRound = { repository: string; pr: number; round: string; commit: string; pullHead: PullHead; panel: boolean; confirmation: boolean; base?: string; phase?: string }
  & ({ state: "unfinished" } | { state: "unanswered"; findings: number[] } | { state: "unreadable"; path: string });

const slugPart = /^[A-Za-z0-9_.-]+$/;

function entriesOf(directory: string) {
  try { return readdirSync(directory); } catch { return []; }
}

function textOf(path: string): string | null | undefined {
  try { return readFileSync(path, "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined; }
}

function reservationOf(path: string): { commit: string; pullHead: PullHead; panel: boolean; confirmation: boolean; failed: boolean; base?: string; phase?: string } | undefined {
  try {
    const { commit, pullHead, panel, confirmation, lastFailure, base, phase } = JSON.parse(textOf(path) ?? "") as { commit?: unknown; pullHead?: { repository?: unknown; branch?: unknown }; panel?: unknown; confirmation?: unknown; lastFailure?: unknown; base?: unknown; phase?: unknown };
    const { repository, branch } = pullHead ?? {};
    if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit) || (typeof repository !== "string" && repository !== null) || typeof branch !== "string") return undefined;
    return { commit, pullHead: { repository, branch }, panel: panel === true, confirmation: confirmation === true, failed: typeof lastFailure === "string" && lastFailure !== "", ...typeof base === "string" && /^[0-9a-f]{40}$/.test(base) ? { base } : {}, ...phase === "babysit" ? { phase } : {} };
  } catch { return undefined; }
}

function openRound(directory: string, at: Pick<OpenRound, "repository" | "pr" | "round">, holds: (head: PullHead) => boolean): OpenRound | undefined {
  const reserved = reservationOf(join(directory, "round.json"));
  if (!reserved || !holds(reserved.pullHead)) return undefined;
  const findings = textOf(join(directory, "findings.md"));
  if (findings === null) return reserved.confirmation && reserved.failed ? undefined : { ...at, ...reserved, state: "unfinished" };
  if (findings === undefined) return { ...at, ...reserved, state: "unreadable", path: join(directory, "findings.md") };
  const responses = textOf(join(directory, "responses.md"));
  if (responses === undefined) return { ...at, ...reserved, state: "unreadable", path: join(directory, "responses.md") };
  const open = unanswered(findings, responses ?? "");
  return open.length ? { ...at, ...reserved, state: "unanswered", findings: open } : undefined;
}

export function openRounds(home: string, holds: (head: PullHead) => boolean = () => true): OpenRound[] {
  const root = ledgerRoot(home);
  return entriesOf(root).filter((owner) => slugPart.test(owner)).flatMap((owner) => entriesOf(join(root, owner)).filter((name) => slugPart.test(name)).flatMap((name) => {
    const repo = join(root, owner, name);
    return entriesOf(repo).filter((pr) => /^[1-9]\d*$/.test(pr)).flatMap((pr) => {
      const reviews = join(repo, pr, "reviews");
      return entriesOf(reviews).filter(isReviewName).flatMap((round) => openRound(join(reviews, round), { repository: `${owner}/${name}`, pr: Number(pr), round }, holds) ?? []);
    });
  }));
}

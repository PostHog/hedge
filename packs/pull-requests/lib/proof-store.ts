import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unanswered } from "./proof-findings.ts";

export const ledgerRoot = (home: string) => join(home, ".local/state/hedge/proof");

export const isReviewName = (name: string) => /^(\d+|final-\d+)$/.test(name);

export type OpenRound = { repository: string; pr: number; round: string; commit: string } & ({ state: "unfinished" } | { state: "unanswered"; findings: number[] });

const entriesOf = (directory: string) => {
  try { return readdirSync(directory); }
  catch { return []; }
};

const textOf = (path: string) => {
  try { return readFileSync(path, "utf8"); }
  catch { return undefined; }
};

const named = (directory: string, name: string) => entriesOf(directory).filter((entry) => entry.toLowerCase() === name.toLowerCase());

function reviewedCommit(reservation: string | undefined) {
  try {
    const commit: unknown = JSON.parse(reservation ?? "").commit;
    return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
  } catch { return undefined; }
}

function openRound(directory: string, at: Omit<OpenRound, "state" | "commit">): OpenRound | undefined {
  const commit = reviewedCommit(textOf(join(directory, "round.json")));
  if (!commit) return undefined;
  const findings = textOf(join(directory, "findings.md"));
  if (findings === undefined) return { ...at, commit, state: "unfinished" };
  const open = unanswered(findings, textOf(join(directory, "responses.md")) ?? "");
  return open.length ? { ...at, commit, state: "unanswered", findings: open } : undefined;
}

export function openRounds(home: string, repository: string): OpenRound[] {
  const [owner = "", name = ""] = repository.split("/");
  return named(ledgerRoot(home), owner).flatMap((ownerName) => named(join(ledgerRoot(home), ownerName), name).flatMap((repoName) => {
    const repo = join(ledgerRoot(home), ownerName, repoName);
    return entriesOf(repo).filter((pr) => /^[1-9]\d*$/.test(pr)).flatMap((pr) => {
      const reviews = join(repo, pr, "reviews");
      return entriesOf(reviews).filter(isReviewName).flatMap((round) => openRound(join(reviews, round), { repository: `${ownerName}/${repoName}`, pr: Number(pr), round }) ?? []);
    });
  }));
}

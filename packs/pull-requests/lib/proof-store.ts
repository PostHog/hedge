import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unanswered } from "./proof-findings.ts";

export const ledgerRoot = (home: string) => join(home, ".local/state/hedge/proof");

export const isReviewName = (name: string) => /^(\d+|final-\d+)$/.test(name);

export type OpenRound = { repository: string; pr: number; round: string; commit: string; branch?: string } & ({ state: "unfinished" } | { state: "unanswered"; findings: number[] });

const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function entriesOf(directory: string) {
  try { return readdirSync(directory); }
  catch (error) {
    if (absent(error)) return [];
    throw new Error(`cannot read ${directory}`);
  }
}

function textOf(path: string) {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if (absent(error)) return undefined;
    throw new Error(`cannot read ${path}`);
  }
}

type Reserved = { commit: string; branch?: string };

function reservationOf(path: string): Reserved | undefined {
  const text = textOf(path);
  if (text === undefined) return undefined;
  try {
    const { commit, branch } = JSON.parse(text) as Record<string, unknown>;
    if (typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit)) return { commit, ...typeof branch === "string" && branch ? { branch } : {} };
  } catch {}
  throw new Error(`${path} names no reviewed commit`);
}

function openRound(directory: string, at: Pick<OpenRound, "repository" | "pr" | "round">): OpenRound | undefined {
  const reserved = reservationOf(join(directory, "round.json"));
  if (!reserved) return undefined;
  const findings = textOf(join(directory, "findings.md"));
  if (findings === undefined) return { ...at, ...reserved, state: "unfinished" };
  const open = unanswered(findings, textOf(join(directory, "responses.md")) ?? "");
  return open.length ? { ...at, ...reserved, state: "unanswered", findings: open } : undefined;
}

export function openRounds(home: string): OpenRound[] {
  const root = ledgerRoot(home);
  return entriesOf(root).flatMap((owner) => entriesOf(join(root, owner)).flatMap((name) => {
    const repo = join(root, owner, name);
    return entriesOf(repo).filter((pr) => /^[1-9]\d*$/.test(pr)).flatMap((pr) => {
      const reviews = join(repo, pr, "reviews");
      return entriesOf(reviews).filter(isReviewName).flatMap((round) => openRound(join(reviews, round), { repository: `${owner}/${name}`, pr: Number(pr), round }) ?? []);
    });
  }));
}

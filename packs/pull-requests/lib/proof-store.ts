import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unanswered } from "./proof-findings.ts";

export const ledgerRoot = (home: string) => join(home, ".local/state/hedge/proof");

export const isReviewName = (name: string) => /^(\d+|final-\d+)$/.test(name);

export type PullHead = { repository: string; branch: string };

export type OpenRound = { repository: string; pr: number; round: string; commit: string; pullHead?: PullHead } & ({ state: "unfinished" } | { state: "unanswered"; findings: number[] });

export type Damage = { repository?: string; reason: string };

const slugPart = /^[A-Za-z0-9_.-]+$/;
const isSlug = (value: unknown): value is string => typeof value === "string" && value.split("/").length === 2 && value.split("/").every((part) => slugPart.test(part));
const isBranch = (value: unknown): value is string => typeof value === "string"
  && /^[^\s~^:?*[\\\x00-\x1f\x7f]+$/.test(value) && !/\.\.|@\{|\/\/|\/\.|^[-/.]|[/.]$|\.lock$/.test(value);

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

type Reserved = { commit: string; pullHead?: unknown };

function reservationOf(path: string): Reserved | undefined {
  const text = textOf(path);
  if (text === undefined) return undefined;
  let record: Record<string, unknown> = {};
  try { record = JSON.parse(text) as Record<string, unknown>; } catch {}
  const { commit, pullHead } = record;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${path} names no reviewed commit`);
  return { commit, pullHead };
}

function headOf(path: string, pullHead: unknown): { pullHead?: PullHead } {
  if (pullHead === undefined) return {};
  const { repository, branch } = (pullHead ?? {}) as Record<string, unknown>;
  if (!isSlug(repository) || !isBranch(branch)) throw new Error(`${path} names no valid pull request head`);
  return { pullHead: { repository, branch } };
}

function openRound(directory: string, at: Pick<OpenRound, "repository" | "pr" | "round">): OpenRound | undefined {
  const path = join(directory, "round.json");
  const reserved = reservationOf(path);
  if (!reserved) return undefined;
  const findings = textOf(join(directory, "findings.md"));
  const open = findings === undefined ? undefined : unanswered(findings, textOf(join(directory, "responses.md")) ?? "");
  if (open && !open.length) return undefined;
  const round = { ...at, commit: reserved.commit, ...headOf(path, reserved.pullHead) };
  return open ? { ...round, state: "unanswered", findings: open } : { ...round, state: "unfinished" };
}

export function openRounds(home: string): { open: OpenRound[]; damaged: Damage[] } {
  const open: OpenRound[] = [];
  const damaged: Damage[] = [];
  const reading = <T>(repository: string | undefined, read: () => T[]): T[] => {
    try { return read(); }
    catch (error) {
      damaged.push({ ...repository ? { repository } : {}, reason: (error as Error).message });
      return [];
    }
  };
  const root = ledgerRoot(home);
  for (const owner of reading(undefined, () => entriesOf(root)).filter((part) => slugPart.test(part))) {
    for (const name of reading(undefined, () => entriesOf(join(root, owner))).filter((part) => slugPart.test(part))) {
      const repository = `${owner}/${name}`;
      for (const pr of reading(repository, () => entriesOf(join(root, owner, name))).filter((part) => /^[1-9]\d*$/.test(part))) {
        const reviews = join(root, owner, name, pr, "reviews");
        for (const round of reading(repository, () => entriesOf(reviews)).filter(isReviewName)) {
          open.push(...reading(repository, () => [openRound(join(reviews, round), { repository, pr: Number(pr), round })].flatMap((each) => each ?? [])));
        }
      }
    }
  }
  return { open, damaged };
}

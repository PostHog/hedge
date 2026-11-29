import { alone, decidesAlone, holdText, isUnread, mayDecide, threadMode } from "./authorization.ts";
import { isOneWayDoor, riskCalloutOf, tierOf, type AskClass, type Env, type Tier } from "./decision-ledger.ts";

export type Autonomy = "ask" | "end" | "grade" | "owed" | { retry: string };
export type Grade = { tier: Tier; oneWay: boolean };

export const endTableNote = "the user reads it in hedge decision report, under Decisions";

export const shellQuoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

export const gradeOf = (body: string | undefined): Grade =>
  body === undefined ? { tier: "ungraded", oneWay: false } : { tier: tierOf(body), oneWay: isOneWayDoor(riskCalloutOf(body) ?? "") };

export const decidesAll = (env: Env, repository?: string) => decidesAlone(env, repository);

export function autonomyOf(env: Env, gradeAt: () => Grade, decisionClass: AskClass, kinds?: string[], repository?: string): Autonomy {
  const first = mayDecide(env, decisionClass, [{ repository, tier: "non-critical" }], kinds);
  const unread = first.holds.find(isUnread);
  if (unread) return first.mode === "full" ? { retry: holdText(unread) } : "ask";
  if (!alone(first)) return "ask";
  const { mode, holds } = mayDecide(env, decisionClass, [{ repository, tier: gradeAt().tier }], kinds);
  if (!holds.length) return "end";
  return mode === "full" && holds.every((hold) => hold.name === "ungraded") ? "grade" : "ask";
}

export const keptOwedIn = (env: Env, repository?: string): Autonomy => threadMode(env, repository).mode === "full" ? "owed" : "ask";
export const unreadIn = (env: Env, repository?: string): Autonomy => threadMode(env, repository).mode === "full" ? { retry: "ledger: the decision ledger could not be read; to clear it, run it again when the hub answers" } : "ask";

export const gradeFirst = "In mode full the user is not asked: grade the PR first. Add the merge-risk callout with its Tier line to the PR body";

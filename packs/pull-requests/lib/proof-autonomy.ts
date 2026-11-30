import { decidesAlone } from "./mode.ts";
import { isOneWayDoor, riskCalloutOf, tierOf, type Env, type Tier } from "./decision-ledger.ts";

export type Autonomy = "ask" | "end";
export type Grade = { tier: Tier; oneWay: boolean };

export const endTableNote = "the user reads it in hedge decision report, under Decisions";

export const shellQuoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

export const gradeOf = (body: string | undefined): Grade =>
  body === undefined ? { tier: "ungraded", oneWay: false } : { tier: tierOf(body), oneWay: isOneWayDoor(riskCalloutOf(body) ?? "") };

export const decidesAll = (env: Env, repository?: string) => decidesAlone(env, repository);

export type ReviewAutonomy = Autonomy | "ungraded" | "unread";

export function reviewAutonomy(env: Env, bodyAt: () => string | undefined, repository?: string): ReviewAutonomy {
  if (!decidesAll(env, repository)) return "ask";
  const body = bodyAt();
  if (body === undefined) return "unread";
  return tierOf(body) === "ungraded" ? "ungraded" : "end";
}

export const autonomyOf = (env: Env, gradeAt: () => Grade, repository?: string): Autonomy =>
  decidesAll(env, repository) && gradeAt().tier !== "ungraded" ? "end" : "ask";

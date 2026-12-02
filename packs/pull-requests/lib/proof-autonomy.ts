import type { Mode } from "./mode.ts";
import { isOneWayDoor, riskCalloutOf, tierOf, type Tier } from "./decision-ledger.ts";

export type Autonomy = "ask" | "end";
export type Grade = { tier: Tier; oneWay: boolean };

export const endTableNote = "the user reads it in hedge decision report, under Decisions";

export const shellQuoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

export const gradeOf = (body: string | undefined): Grade =>
  body === undefined ? { tier: "ungraded", oneWay: false } : { tier: tierOf(body), oneWay: isOneWayDoor(riskCalloutOf(body) ?? "") };

export type ReviewAutonomy = Autonomy | "ungraded" | { unread: string };

export function reviewAutonomy(mode: Mode, bodyAt: () => string | Error): ReviewAutonomy {
  if (mode === "supervised") return "ask";
  const body = bodyAt();
  if (body instanceof Error) return { unread: body.message };
  return tierOf(body) === "ungraded" ? "ungraded" : "end";
}

export const autonomyOf = (mode: Mode, gradeAt: () => Grade): Autonomy => mode !== "supervised" && gradeAt().tier !== "ungraded" ? "end" : "ask";

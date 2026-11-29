import { alone, decidesAlone, mayDecide, type Recording } from "./authorization.ts";
import { isOneWayDoor, riskCalloutOf, tierOf, type AskClass, type Env, type Tier } from "./decision-ledger.ts";

export type Autonomy = "ask" | "end";
export type Grade = { tier: Tier; oneWay: boolean };

export const endTableNote = "the user reads it in hedge decision report, under Decisions";

export const shellQuoted = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

export const gradeOf = (body: string | undefined): Grade =>
  body === undefined ? { tier: "ungraded", oneWay: false } : { tier: tierOf(body), oneWay: isOneWayDoor(riskCalloutOf(body) ?? "") };

export const decidesAll = (env: Env, repository?: string) => decidesAlone(env, repository);

export function autonomyOf(env: Env, gradeAt: () => Grade, decisionClass: AskClass, kinds?: string[], repository?: string, extra: Recording = {}): Autonomy {
  const recording: Recording = { recording: true, ...extra };
  if (!alone(mayDecide(env, decisionClass, [{ repository, tier: "non-critical" }], kinds, recording))) return "ask";
  return alone(mayDecide(env, decisionClass, [{ repository, tier: gradeAt().tier }], kinds, recording)) ? "end" : "ask";
}

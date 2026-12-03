import { covers, live, refText, riskCalloutOf, tierOf, type DecisionState, type PrRef } from "./decision-ledger.ts";

export const levels = ["low", "medium", "high"] as const;
export type Level = (typeof levels)[number];
export type ReviewLevel = { level: Level; source: string } | { ungraded: string };
export type ReadLimits = { level: Level; ceiling: number };

export const agentReads = 3;
export const levelLenses: Record<Level, string[]> = {
  low: ["correctness:other", "risk:other"],
  medium: ["correctness:other", "risk:other", "fresh-eyes:same"],
  high: ["fresh-eyes", "correctness", "risk", "design", "anti-overengineering", "security"],
};

export const capOf = ({ level, ceiling }: ReadLimits) => level === "low" ? 2 : level === "medium" ? ceiling : Infinity;

export function levelName(value: string | undefined): Level {
  if (!(levels as readonly (string | undefined)[]).includes(value)) throw new Error(`Name the level: ${levels.join(", ")}, not ${value ?? "nothing"}`);
  return value as Level;
}

const declarationLine = /^[^\p{L}\p{N}]*Merge risk:/iu;

export function gradeOf(callout: string) {
  const declarations = callout.split("\n").filter((line) => declarationLine.test(line));
  if (declarations.length !== 1) return undefined;
  return /^[^\p{L}\p{N}]*Merge risk:[*_]*\s*(low|medium|high|none)(?![\w/-])(?!\s*[/-]\s*(?:low|medium|high|none)\b)/iu.exec(declarations[0]!)?.[1]?.toLowerCase();
}

export function derivedLevel(body: string | undefined): ReviewLevel {
  if (body === undefined) return { ungraded: "the PR body cannot be read" };
  const callout = riskCalloutOf(body);
  if (callout === undefined) return { ungraded: "the PR body has no merge-risk callout" };
  const grade = gradeOf(callout);
  const tier = tierOf(body);
  const missing = [...grade ? [] : ["grade"], ...tier === "ungraded" ? ["Tier line"] : []];
  if (missing.length) return { ungraded: `the merge-risk callout has no ${missing.join(" and no ")}` };
  const level = grade === "high" || tier === "critical" ? "high" : ["low", "none"].includes(grade!) && tier === "non-critical" ? "low" : "medium";
  return { level, source: `derived: merge-risk grade ${grade}, Tier ${tier}` };
}

export const levelQuestion = (ref: PrRef) => `Which review level does ${refText(ref)} get?`;

const asksLevel = (decision: DecisionState, ref: PrRef) => decision.question.toLowerCase() === levelQuestion(ref).toLowerCase();

const setLevelOf = (decisions: DecisionState[], ref: PrRef): ReviewLevel | undefined => {
  const set = decisions.filter((decision) => live(decision) && decision.class === "review" && asksLevel(decision, ref) && covers(decision, ref) && (levels as readonly string[]).includes(decision.answer)).at(-1);
  return set && { level: set.answer as Level, source: `set by ${set.mark} on ${set.at.slice(0, 10)}: ${set.reason ?? set.question}` };
};

export const levelChangedAt = (decisions: DecisionState[], ref: PrRef) =>
  Math.max(-Infinity, ...decisions.filter((decision) => decision.class === "review" && asksLevel(decision, ref) && covers(decision, ref)).flatMap((decision) => [decision.at, decision.voided?.at, decision.reversed?.at]).filter((at) => at !== undefined).map((at) => Date.parse(at)));

export function reviewLevel(body: string | undefined, decisions: DecisionState[], ref: PrRef): ReviewLevel {
  const derived = derivedLevel(body);
  return "ungraded" in derived ? derived : setLevelOf(decisions, ref) ?? derived;
}

export const levelLine = (reading: ReviewLevel) => "ungraded" in reading ? `Review level: ungraded: ${reading.ungraded}` : `Review level: ${reading.level} (${reading.source})`;

export const levelValue = (reading: ReviewLevel) => "ungraded" in reading ? "ungraded" : reading.level;

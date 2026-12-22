import { mergeCardChoice, sameRef, tierOf, type PrRef } from "./decision-ledger.ts";
import { choseOption } from "./pr-card.ts";
import type { CiResult } from "./proof.ts";
import type { ThreadWord } from "./proof-answers.ts";

const line = /^ship it ([\w.-]+\/[\w.-]+)#([1-9]\d*)$/i;

export function shippedPr(text: string): PrRef | undefined {
  const [, repository, pr] = line.exec(text.trimEnd()) ?? [];
  return repository ? { repository, pr: Number(pr) } : undefined;
}

export type PrFacts = { head: string; body: string; edits?: { at: string; body: string }[]; objections: string[]; review?: string };
type TypedLayer = PrRef & { head: string };
export type TypedIO<P = unknown> = {
  typed?: (since: string) => Promise<ThreadWord[]>;
  facts?: (repository: string, pr: number) => Promise<PrFacts>;
  checks?: (layer: TypedLayer, pull: P) => CiResult;
};
export type TypedAt = { unseenGaps: boolean; heldSince?: number };
export type TypedAnswer = { counts: true } | { counts: false; why?: string; wait?: true };
type Stop = Omit<Extract<TypedAnswer, { counts: false }>, "counts">;

function tierAt({ body, edits }: PrFacts, sent: number) {
  if (!edits) return undefined;
  if (!edits.length) return tierOf(body);
  const then = edits.filter(({ at }) => Date.parse(at) <= sent).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  return then && tierOf(then.body);
}

const timeOf = ({ sent, at, source }: ThreadWord) => {
  const time = Date.parse((source === "typed" ? sent : at) ?? "");
  return Number.isNaN(time) ? Infinity : time;
};
const ends = ({ source, text }: ThreadWord) => source === "typed" ? !shippedPr(text) : !choseOption(mergeCardChoice, text);

async function stopped<P>(layer: TypedLayer, pull: P, endedAt: number, sent: number, io: Required<Omit<TypedIO<P>, "typed">>, { unseenGaps, heldSince }: TypedAt): Promise<Stop | undefined> {
  if (heldSince !== undefined && heldSince >= sent) return { why: 'a "Keep it open" is newer' };
  if (endedAt >= sent) return { why: "a newer message or answer in this thread ended it" };
  if (unseenGaps) return { why: "an agent accepted a proof gap that no merge card showed" };
  const facts = await io.facts(layer.repository, layer.pr);
  if (facts.head !== layer.head) return { why: "the PR got another head while Hedge read it", wait: true };
  if (tierOf(facts.body) === "critical" && tierAt(facts, sent) !== "critical") return { why: "the PR is graded critical now, and nothing shows that it was when the message was typed" };
  if (facts.objections.length) return { why: `${facts.objections.join(", ")} requested changes`, wait: true };
  if (facts.review === "REVIEW_REQUIRED") return { why: "a required review is missing", wait: true };
  const { state, detail } = io.checks(layer, pull);
  if (state === "green") return undefined;
  return state === "none" || state === "unknown" ? { why: `its checks do not show that they passed: ${detail}` } : { why: `its checks are not green: ${detail}`, wait: true };
}

export async function typedMergeWord<P extends { createdAt?: string }>(layer: TypedLayer, pull: P, { typed, facts, checks }: TypedIO<P>, at: TypedAt): Promise<TypedAnswer> {
  const created = Date.parse(pull.createdAt ?? "");
  if (!typed || !facts || !checks || Number.isNaN(created)) return { counts: false };
  const words = await typed(new Date(created).toISOString());
  const word = words.findLast(({ source, text, sent }) => {
    const named = source === "typed" ? shippedPr(text) : undefined;
    return named !== undefined && sameRef(named, layer) && Date.parse(sent ?? "") >= created;
  });
  if (!word) return { counts: false };
  const endedAt = words.filter(ends).reduce((latest, other) => Math.max(latest, timeOf(other)), -Infinity);
  const stop = await stopped(layer, pull, endedAt, timeOf(word), { facts, checks }, at);
  return stop ? { counts: false, ...stop } : { counts: true };
}

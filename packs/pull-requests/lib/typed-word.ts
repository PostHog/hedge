import { mergeCardChoice, namesPr, sameRef, tierOf, type PrRef } from "./decision-ledger.ts";
import { choseOption, namedPrs, onePr } from "./pr-card.ts";
import type { CiResult } from "./proof.ts";
import type { ThreadWord } from "./proof-answers.ts";

const slug = "[\\w.-]+";
const url = `https://github\\.com/${slug}/${slug}/pull/[1-9]\\d*/?`;
const short = `(?:${slug}(?:/${slug})?)?#[1-9]\\d*`;
const one = `(?:\\[${short}\\]\\(${url}\\)|${url}|${short})`;
const names = `${one}(?:(?:\\s*[,&]\\s*(?:and\\s+)?|\\s+and\\s+|\\s+(?:[-*]\\s+)?)${one})*`;
const stamped = "(?:stamp it[,.!]*\\s+(?:and\\s+)?)?";
const shipping = new RegExp(`^\\s*${stamped}(?:ship it(?::?\\s+(?:[-*]\\s+)?(${names}))?|(${names})[:,]?\\s+ship it)[\\s.!🚢🚀]*$`, "iu");
const link = new RegExp(`\\[(${short})\\]\\((${url})\\)`, "giu");

export function shipWord(text: string): string | undefined {
  const match = shipping.exec(text);
  const named = match?.[1] ?? match?.[2] ?? "";
  return match && [...named.matchAll(link)].every(([, label, to]) => namesPr(label!, onePr(to!)!)) ? named.replace(link, "$2") : undefined;
}

const mention = new RegExp(`(?:(?<![\\w.-])(?:github\\.com/)?${slug}/${slug}/(?:pull|issues)/|(?:(?<![\\w.-])${slug}(?:/${slug})?)?#)\\d+`, "gi");
const spoken = /(?<![a-z0-9])(?:PR|pull(?:[^a-z0-9]+request)?)(s?)[^a-z0-9]*(?:(?:no|nr|number)[^a-z0-9]*)?(\d+)/gi;

export function namesOnly(message: string, ref: PrRef) {
  const found = message.match(mention) ?? [];
  return found.length > 0 && found.every((text) => namesPr(text, ref)) && [...message.matchAll(spoken)].every(([, plural, pr]) => !plural && Number(pr) === ref.pr);
}

export type LinkedPr = PrRef & { linkedAt?: string };
export type PrFacts = { head: string; body: string; edits?: { at: string; body: string }[]; objections: string[]; review?: string };
type TypedLayer = PrRef & { head: string };
type PrState = { createdAt?: string; closedAt?: string };
export type TypedIO<P extends PrState = PrState> = {
  typed?: (since: string) => Promise<ThreadWord[]>;
  linked?: () => Promise<LinkedPr[]>;
  facts?: (repository: string, pr: number) => Promise<PrFacts>;
  checks?: (layer: TypedLayer, pull: P) => CiResult;
  pull: (repository: string, pr: number) => Promise<P | undefined>;
};
export type TypedAt = { mustName: boolean; unseenGaps: boolean; heldSince?: number };
export type TypedAnswer = { counts: true } | { counts: false; why?: string; wait?: true };
type Stop = Omit<Extract<TypedAnswer, { counts: false }>, "counts">;

const before = (time: string | undefined, sent: number) => Date.parse(time ?? "") <= sent;

async function onlyOne(ref: PrRef, links: LinkedPr[], answered: string, sent: number, io: Pick<TypedIO, "pull">): Promise<string | undefined> {
  for (const other of links) {
    if (sameRef(other, ref)) continue;
    if (!before((await io.pull(other.repository, other.pr))?.closedAt, sent)) return `it names no PR, and this thread also links ${other.repository}#${other.pr}`;
  }
  return namesOnly(answered, ref) ? undefined : "it names no PR, and the message it answers does not name this one alone";
}

async function meaning(named: string, ref: PrRef, links: LinkedPr[], answered: string, sent: number, mustName: boolean, io: Pick<TypedIO, "pull">): Promise<{ why?: string } | undefined> {
  if (namedPrs(named).some((found) => sameRef(found, ref))) return {};
  const linked = links.some((found) => sameRef(found, ref) && before(found.linkedAt, sent));
  if (!named) return { why: mustName ? "it names no PR, and this one must be named" : linked ? await onlyOne(ref, links, answered, sent, io) : "it names no PR, and this thread did not link this one yet" };
  if (!namesPr(named, ref)) return undefined;
  return linked && links.filter((found) => found.pr === ref.pr && namesPr(named, found)).length === 1 ? {} : { why: `it names #${ref.pr} without its repository, and this thread links no single PR it can mean` };
}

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
const ends = ({ source, text }: ThreadWord) => source === "typed" ? shipWord(text) === undefined : !choseOption(mergeCardChoice, text);

async function stopped<P extends PrState>(layer: TypedLayer, pull: P, endedAt: number, sent: number, io: Required<TypedIO<P>>, { unseenGaps, heldSince }: TypedAt): Promise<Stop | undefined> {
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

export async function typedMergeWord<P extends PrState>(layer: TypedLayer, pull: P, io: TypedIO<P>, at: TypedAt): Promise<TypedAnswer> {
  const { typed, linked, facts, checks } = io;
  const created = Date.parse(pull.createdAt ?? "");
  if (!typed || !linked || !facts || !checks || Number.isNaN(created)) return { counts: false };
  const words = await typed(new Date(created).toISOString());
  const endedAt = words.filter(ends).reduce((latest, word) => Math.max(latest, timeOf(word)), -Infinity);
  let first: Stop | undefined;
  for (const word of words.toReversed()) {
    const named = word.source === "typed" ? shipWord(word.text) : undefined;
    const sent = Date.parse(word.sent ?? "");
    if (named === undefined || !(sent >= created)) continue;
    const meant = await meaning(named, layer, await linked(), word.answered, sent, at.mustName, io);
    if (!meant) continue;
    const stop: Stop | undefined = meant.why ? meant : await stopped(layer, pull, endedAt, sent, { ...io, typed, linked, facts, checks }, at);
    if (!stop) return { counts: true };
    if (stop.wait) return { counts: false, ...stop };
    first ??= stop;
  }
  return { counts: false, ...first };
}

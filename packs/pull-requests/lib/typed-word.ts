import { namesPr, sameRef, tierOf, type PrRef } from "./decision-ledger.ts";
import { namedPrs } from "./pr-card.ts";
import type { ThreadWord } from "./proof-answers.ts";

export type TypedRef = { repository?: string; name?: string; pr: number };

const slug = "[\\w.-]+";
const url = `https://github\\.com/(${slug}/${slug})/pull/([1-9]\\d*)/?`;
const short = `(?:(${slug}/${slug})|(${slug}))?#([1-9]\\d*)`;
const bare = (pattern: string) => pattern.replace(/(?<!\\)\((?!\?)/g, "(?:");
const one = bare(`(?:\\[${short}\\]\\(${url}\\)|${url}|${short})`);
const refs = `${one}(?:(?:\\s*[,&]\\s*(?:and\\s+)?|\\s+and\\s+|\\s+(?:[-*]\\s+)?)${one})*`;
const stamped = "(?:stamp it[,.!]*\\s+(?:and\\s+)?)?";
const shipping = new RegExp(`^\\s*${stamped}(?:ship it(?::?\\s+(?:[-*]\\s+)?(${refs}))?|(${refs})[:,]?\\s+ship it)[\\s.!🚢🚀]*$`, "iu");

function refsIn(text: string): TypedRef[] | undefined {
  const found: TypedRef[] = [];
  for (const match of text.matchAll(new RegExp(`\\[${short}\\]\\(${url}\\)|${url}|${short}`, "giu"))) {
    const [, label, labelName, labelPr, linked, linkedPr, plain, plainPr, repository, name, pr] = match;
    if (linked && (labelPr !== linkedPr || (label && label.toLowerCase() !== linked.toLowerCase()) || (labelName && labelName.toLowerCase() !== linked.split("/")[1]!.toLowerCase()))) return undefined;
    const full = linked ?? plain ?? repository;
    found.push({ ...full ? { repository: full } : name ? { name } : {}, pr: Number(linkedPr ?? plainPr ?? pr) });
  }
  return found;
}

const longestWord = 2_000;

export function shipWord(text: string): TypedRef[] | undefined {
  if (text.length > longestWord) return undefined;
  const match = shipping.exec(text);
  return match ? refsIn(match[1] ?? match[2] ?? "") : undefined;
}

export const mayName = (ref: TypedRef, { repository, pr }: PrRef) => ref.pr === pr
  && (ref.repository ? ref.repository.toLowerCase() === repository.toLowerCase() : !ref.name || ref.name.toLowerCase() === repository.split("/")[1]!.toLowerCase());

const withdraws = /\b(?:wait|hold|on hold|stop|pause|cancel|revert|undo|not yet|draft pr|ready pr|mode supervised|supervised mode|changed? my mind|take (?:it|that|this) back|keep\b[^.\n]*\bopen)\b|\b(?:don'?t|do not|never|not|no longer)\b[^.\n]*(?:\b(?:merge|ship|land|enqueue|queue)|#\d)/i;

const holdsOnly = new RegExp(`^\\s*(?:please\\s+)?(?:hold|wait with|(?:don't|do not)\\s+(?:merge|ship|land|enqueue|queue))\\s+(${refs})[\\s.!]*$`, "iu");

export function takesBack(given: string, ref: PrRef): boolean {
  const text = given.replace(/[’ʼ]/g, "'");
  if (!withdraws.test(text)) return false;
  const others = refsIn(holdsOnly.exec(text)?.[1] ?? "");
  return !others?.length || others.some((one) => mayName(one, ref));
}

export type LinkedPr = PrRef & { linkedAt?: string };
export type PrFacts = { body: string; edits?: { at: string; body?: string }[]; objections: string[]; review?: string; waiting: string[] };
type PrState = { open: boolean; createdAt?: string; closedAt?: string };
export type TypedIO = {
  typed?: (since: string) => Promise<ThreadWord[]>;
  linked?: () => Promise<LinkedPr[]>;
  facts?: (repository: string, pr: number) => Promise<PrFacts>;
  pull: (repository: string, pr: number) => Promise<PrState | undefined>;
};
export type TypedAt = { mustName: boolean; unseenGaps: boolean; heldSince?: number };
export type TypedAnswer = { counts: boolean; why?: string };

const mostLinks = 12;
const before = (time: string | undefined, sent: number) => Date.parse(time ?? "") <= sent;

async function onlyOne(ref: PrRef, links: LinkedPr[], word: ThreadWord, sent: number, io: TypedIO): Promise<string | undefined> {
  if (links.length > mostLinks) return `it names no PR, and this thread links more than ${mostLinks}`;
  for (const link of links) {
    if (sameRef(link, ref)) continue;
    const other = await io.pull(link.repository, link.pr);
    if (!other || other.open || !before(other.closedAt, sent)) return `it names no PR, and this thread also links ${link.repository}#${link.pr}`;
  }
  const shown = namedPrs(word.answered);
  return shown.length && !shown.some((one) => sameRef(one, ref)) ? "it names no PR, and it answers a message about another one" : undefined;
}

async function meaning(refs: TypedRef[], ref: PrRef, links: LinkedPr[], word: ThreadWord, sent: number, mustName: boolean, io: TypedIO): Promise<{ why?: string } | undefined> {
  const linked = links.some((link) => sameRef(link, ref) && before(link.linkedAt, sent));
  if (!refs.length) return { why: mustName ? "it names no PR, and this one must be named" : linked ? await onlyOne(ref, links, word, sent, io) : "it names no PR, and this thread did not link this one yet" };
  const near = refs.filter((one) => mayName(one, ref));
  if (!near.length) return undefined;
  if (near.some(({ repository }) => repository)) return {};
  return linked && links.filter((link) => near.some((one) => mayName(one, link))).length === 1 ? {} : { why: `it names #${ref.pr} without its repository, and this thread links no single PR it can mean` };
}

function tierAt({ body, edits }: PrFacts, sent: number) {
  if (!edits) return undefined;
  if (!edits.length) return tierOf(body);
  const then = edits.filter(({ at }) => Date.parse(at) <= sent).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  return then?.body === undefined ? undefined : tierOf(then.body);
}

const isNewer = (word: ThreadWord, sent: number) => !(Date.parse((word.source === "typed" ? word.sent : word.at) ?? "") < sent);
const isAbout = ({ source, answered }: ThreadWord, ref: PrRef) => source === "typed" || !namedPrs(answered).length || namesPr(answered, ref);

function stopped(ref: PrRef, newer: ThreadWord[], sent: number, facts: PrFacts, { unseenGaps, heldSince }: TypedAt): string | undefined {
  if (heldSince !== undefined && heldSince >= sent) return 'a "Keep it open" is newer';
  if (newer.some((word) => isAbout(word, ref) && takesBack(word.text, ref))) return "a newer message or answer takes it back";
  if (unseenGaps) return "an agent accepted a proof gap that no merge card showed";
  if (tierOf(facts.body) === "critical" && tierAt(facts, sent) !== "critical") return "the PR is graded critical now, and nothing shows that it was when the message was typed";
  if (facts.objections.length) return `${facts.objections.join(", ")} requested changes`;
  if (facts.review === "REVIEW_REQUIRED") return "a required review is missing: wait for it, then merge again";
  if (facts.waiting.length) return `these checks are not green: ${facts.waiting.slice(0, 5).join(", ")}. Wait for them, then merge again`;
  return undefined;
}

export async function typedMergeWord(ref: PrRef, io: TypedIO, at: TypedAt): Promise<TypedAnswer> {
  if (!io.typed || !io.linked || !io.facts) return { counts: false };
  const created = Date.parse((await io.pull(ref.repository, ref.pr))?.createdAt ?? "");
  if (Number.isNaN(created)) return { counts: false };
  const words = await io.typed(new Date(created).toISOString());
  let why: string | undefined;
  for (const word of words.toReversed()) {
    const refs = word.source === "typed" ? shipWord(word.text) : undefined;
    const sent = Date.parse(word.sent ?? "");
    if (!refs || !(sent >= created)) continue;
    const meant = await meaning(refs, ref, await io.linked(), word, sent, at.mustName, io);
    if (!meant) continue;
    const stop = meant.why ?? stopped(ref, words.filter((other) => other !== word && isNewer(other, sent)), sent, await io.facts(ref.repository, ref.pr), at);
    if (!stop) return { counts: true };
    why ??= stop;
  }
  return { counts: false, ...why ? { why } : {} };
}

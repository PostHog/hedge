import { answeredCap } from "../../base/lib/t3/index.ts";
import { normalized, refText, type PrRef } from "./decision-ledger.ts";

export const cardLabel = (ref: PrRef) => /_.*_/.test(ref.repository) && /(?<![a-z0-9])_|_(?![a-z0-9])/i.test(ref.repository)
  ? "`" + refText(ref) + "`" : refText(ref);

export type CardContent = { prs: PrRef[]; heads: string[]; held: string[]; gapKinds: string[] };

const prPattern = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)/gi;
const hedged = /\b(?:not|no|dont|never|if|unless|until|once|when|after|only)\b/;
const headPattern = /(?<![0-9a-f/])[0-9a-f]{40}(?![0-9a-f#])/gi;
const heldItem = "d-[a-z0-9]+(?: for [a-z-]+(?:/[a-z-]+)*)?";
const heldPattern = new RegExp(`an agent accepted (${heldItem}(?:, ${heldItem})*)`, "gi");
const gapPattern = /\bit accepts the ([a-z][a-z-]*(?:(?:, | and )[a-z][a-z-]*)*) gaps?\b/i;
const hiddenText = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]|[^\x00-\x7f][^\s[\]()]*#\d/;

const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map((item) => [key(item), item])).values()];

export function cardContent(question: string): CardContent {
  const prs = unique([...question.matchAll(prPattern)].map((match) => ({ repository: (match[1] ?? match[3])!, pr: Number(match[2] ?? match[4]) })), (ref) => refText(ref).toLowerCase());
  const heads = unique([...question.matchAll(headPattern)].map((match) => match[0].toLowerCase()), (head) => head);
  const held = [...question.matchAll(heldPattern)].flatMap((match) => match[1]!.toLowerCase().split(", "));
  const gapKinds = gapPattern.exec(question)?.[1]?.toLowerCase().split(/, | and /) ?? [];
  return { prs, heads, held, gapKinds };
}

const sameRef = (a: PrRef, b: PrRef) => a.repository.toLowerCase() === b.repository.toLowerCase() && a.pr === b.pr;
const validRef = ({ repository, pr }: PrRef) => Number.isSafeInteger(pr) && pr > 0 && !repository.split("/").some((part) => part === "." || part === "..");

export const readable = (question: string) => question.length < answeredCap && !hiddenText.test(question);

export const namesOnly = (question: string, ref: PrRef) => {
  const { prs } = cardContent(question);
  const shown = cardLabel(ref) === refText(ref) || question.includes(cardLabel(ref));
  return readable(question) && validRef(ref) && shown && prs.length === 1 && sameRef(prs[0]!, ref) && !/#0\d/.test(question)
    && [...question.matchAll(/(?<![\w.-])#(\d+)/g)].every((match) => Number(match[1]) === ref.pr);
};

export const mergeWord = /(?<![\w/-])merge(?![\w-])/;
const conditional = /^(?:if|unless|until|once|when|after|only|provided)\b/;

export const asksPlainly = (question: string, words: RegExp) => {
  const sentences = question.split(/(?<=[.?!])\s+/);
  const asking = sentences.filter((sentence) => words.test(normalized(sentence)));
  return asking.length === 1 && !asking.some((sentence) => /["“”]/.test(sentence) || hedged.test(normalized(sentence))) && !sentences.some((sentence) => conditional.test(normalized(sentence)));
};

export const asksAbout = (question: string, words: RegExp) => words.test(normalized(question));

export type YesCard = "merge" | "round" | "gap";

const plainYes = /^(?:yes|yep|yeah|yup|ok|okay|sure|go|go ahead|do it|please do|sounds good|lgtm)$/;
const cardYes: Record<YesCard, RegExp> = {
  merge: /^merge(?: it| this| now| it now)?$/,
  round: /^(?:run (?:it|one more(?: review)? round|another(?: review)? round)|one more(?: review)? round|another(?: review)? round)$/,
  gap: /^accept(?: it| them| the(?: [a-z][a-z-]*)? gaps?)?$/,
};

const bareWords = (words: string) => normalized(words.replace(/\s*\(recommended\)\s*$/i, "")).replace(/[.!,;:]+/g, " ").replace(/\s+/g, " ").trim()
  .replace(/^(?:yes|yep|yeah|ok|okay|sure)\s+(?=\S)/, "").replace(/\s+(?:please|thanks|thank you)$/, "");

export const saysYes = (card: YesCard, words: string) => {
  const said = bareWords(words);
  return plainYes.test(said) || cardYes[card].test(said);
};

export const typedLevel = (words: string) => /^(low|medium|high)$/.exec(bareWords(words))?.[1] as "low" | "medium" | "high" | undefined;

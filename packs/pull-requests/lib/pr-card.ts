import { answeredCap } from "../../base/lib/t3/index.ts";
import { normalized, refText, type PrRef } from "./decision-ledger.ts";

export const cardLabel = (ref: PrRef) => /_.*_/.test(ref.repository) && /(?<![a-z0-9])_|_(?![a-z0-9])/i.test(ref.repository)
  ? "`" + refText(ref) + "`" : refText(ref);

const prToken = "§";
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const validRef = ({ repository, pr }: PrRef) => Number.isSafeInteger(pr) && pr > 0 && !repository.split("/").some((part) => part === "." || part === "..");

export const namedPrs = (question: string) => [...question.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)/gi)]
  .map((match) => ({ repository: (match[1] ?? match[3])!, pr: Number(match[2] ?? match[4]) }));

export const onePr = (question: string): PrRef | undefined => {
  const refs = namedPrs(question);
  return new Set(refs.map((ref) => refText(ref).toLowerCase())).size === 1 ? refs[0] : undefined;
};

export function cardText(question: string, ref: PrRef): string {
  if (question.length >= answeredCap || !/^[\t\r\n -~]+$/.test(question) || !validRef(ref)) return "";
  const url = escaped(`https://github.com/${ref.repository}/pull/${ref.pr}`.toLowerCase());
  const labels = escaped(cardLabel(ref).toLowerCase());
  return question.replace(/\s+/g, " ").trim().toLowerCase()
    .replace(new RegExp(`\\[(?:${labels})\\]\\(${url}\\)`, "g"), prToken)
    .replace(new RegExp(`(?<![\\w/(\\[])${url}(?![\\w/#])`, "g"), prToken)
    .replace(new RegExp(`(?<![\\w./#\\[-])(?:${labels})(?![\\w-])`, "g"), prToken)
    .replace(/[\s?.!]+$/, "");
}

const sha = "([0-9a-f]{40})";
const heldItem = "d-[a-z0-9]+(?: for [a-z-]+(?:/[a-z-]+)*)?";
const kind = "[a-z][a-z-]*";
const mergeGrammar = new RegExp(`^(?:(?:should|shall|can|may) (?:i|we) |ready to )?merge (?:(?:the )?(?:pr|pull request) )?${prToken} at (?:(?:its |the )?head )?${sha}`
  + `(?:\\? an agent accepted (${heldItem}(?:, ${heldItem})*))?(?:[?.] it accepts the (${kind}(?: and ${kind})*) gaps?)?$`);
const levelGrammar = new RegExp(`^(?:which|what) review level (?:does|should) ${prToken} get(?: for the whole pr \\(current head ${sha}\\))?$`);
const reason = (typed: boolean) => typed ? "" : "(?:: .*)?";
const roundGrammar = (typed: boolean) => new RegExp(`^run one more review round\\? ${prToken}${reason(typed)}$`);
const gapGrammar = (typed: boolean) => new RegExp(`^accept the (${kind}(?: and ${kind})*) gaps?\\? ${prToken}${reason(typed)}$`);

export type MergeCard = { head: string; held: string[]; gapKinds: string[] };

export function mergeCardIn(question: string, ref: PrRef): MergeCard | undefined {
  const match = mergeGrammar.exec(cardText(question, ref));
  return match ? { head: match[1]!, held: match[2]?.split(", ") ?? [], gapKinds: match[3]?.split(" and ") ?? [] } : undefined;
}

export const levelCardIn = (question: string, ref: PrRef) => {
  const match = levelGrammar.exec(cardText(question, ref));
  return match ? { head: match[1] } : undefined;
};

const namesAnotherPr = (text: string) => /#\d|\/pull\/\d/.test(text);
const onlyThisPr = (question: string, ref: PrRef) => {
  const text = cardText(question, ref);
  return namesAnotherPr(text) ? "" : text;
};

export const isRoundCardFor = (question: string, ref: PrRef, typed = false) => roundGrammar(typed).test(onlyThisPr(question, ref));

export const gapCardKinds = (question: string, ref: PrRef, typed = false) => gapGrammar(typed).exec(onlyThisPr(question, ref))?.[1]?.split(" and ");

export function askedLast(message: string) {
  const lines = message.split("\n").map((line) => line.replace(/^\s*(?:[-*>]|\d+[.)])\s+/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
  return lines.slice(0, -1).some((line) => /\?(?![\w=&%/-])/.test(line)) ? "" : lines.at(-1) ?? "";
}

export type YesCard = "merge" | "round" | "gap";

const typedYes: Record<YesCard, RegExp> = {
  merge: /^(?:yes|merge)$/,
  round: /^(?:yes|run one more round)$/,
  gap: /^(?:yes|accept the gaps?)$/,
};

const bareWords = (words: string) => normalized(words.replace(/\s+\(recommended\)\s*$/i, "")).replace(/[.!]+$/, "").trim();

export const saysYes = (card: YesCard, words: string) => typedYes[card].test(bareWords(words));

export const choseOption = (option: string, words: string) => [option, `${option} (Recommended)`].map(normalized).includes(normalized(words));

export const typedLevel = (words: string) => /^(low|medium|high)$/.exec(bareWords(words))?.[1] as "low" | "medium" | "high" | undefined;

import { answeredCap } from "../../base/lib/t3/index.ts";
import { isMergeCard, mergeCardQuestion, prLink, refText, type PrRef } from "./decision-ledger.ts";

export const cardText = (question: string) => question.length < answeredCap && /^[\t\r\n -~]+$/.test(question)
  ? question.replace(/\s+/g, " ").trim().toLowerCase() : "";

export const cardLabel = (ref: PrRef) => /_.*_/.test(ref.repository) ? "`" + refText(ref) + "`" : refText(ref);

export function cardNamesPr(slot: string, ref: PrRef) {
  const { repository, pr } = ref;
  if (!Number.isSafeInteger(pr) || pr < 1 || repository.split("/").some((part) => part === "." || part === "..")) return false;
  const label = cardLabel(ref).toLowerCase();
  return slot === label || slot === prLink(ref, label).toLowerCase();
}

const mergeCard = /^(?:(?:should|shall|can|may) (?:i|we) |ready to )?merge (?:(?:the )?(?:pr|pull request) )?(\S+) at (?:(?:its |the )?head )?([0-9a-f]{40})\?(?: an agent accepted (.+)\.)?$/;

export function canonicalMergeCard(question: string, ref: PrRef, head: string) {
  const match = mergeCard.exec(cardText(question));
  if (!match || !cardNamesPr(match[1]!, ref) || match[2] !== head.toLowerCase()) return undefined;
  const held = match[3]?.split(", ") ?? [];
  const ids = held.map((item) => item.split(" ")[0]);
  if (new Set(ids).size !== ids.length) return undefined;
  const stored = mergeCardQuestion(ref, head, held);
  const prompt = mergePrompt(ref, head, held);
  return prompt.length < answeredCap && isMergeCard(stored, ref, head) ? { stored, prompt } : undefined;
}

export const mergePrompt = (ref: PrRef, head: string, held?: string[]) =>
  mergeCardQuestion(ref, head, held, cardLabel(ref));

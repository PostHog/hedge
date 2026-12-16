import { answeredCap } from "../../base/lib/t3/index.ts";
import { prLink, refText, type PrRef } from "./decision-ledger.ts";

export const cardText = (question: string) => question.length < answeredCap && /^[\t\r\n -~]+$/.test(question)
  ? question.replace(/\s+/g, " ").trim().toLowerCase() : "";

export const cardLabel = (ref: PrRef) => /_.*_/.test(ref.repository) && /(?<![a-z0-9])_|_(?![a-z0-9])/i.test(ref.repository)
  ? "`" + refText(ref) + "`" : refText(ref);

export function cardNamesPr(slot: string, ref: PrRef) {
  const { repository, pr } = ref;
  if (!Number.isSafeInteger(pr) || pr < 1 || repository.split("/").some((part) => part === "." || part === "..")) return false;
  const label = cardLabel(ref).toLowerCase();
  return slot === label || slot === prLink(ref, label).toLowerCase();
}

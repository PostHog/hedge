import { answeredCap } from "../../base/lib/t3/index.ts";
import { prLink, refText, type PrRef } from "./decision-ledger.ts";

export const cardText = (question: string) => question.length < answeredCap && /^[\t\r\n -~]+$/.test(question)
  ? question.replace(/\s+/g, " ").trim().toLowerCase() : "";

export function cardNamesPr(slot: string, ref: PrRef) {
  const { repository, pr } = ref;
  if (!Number.isSafeInteger(pr) || pr < 1 || repository.split("/").some((part) => part === "." || part === "..")) return false;
  return slot === refText(ref).toLowerCase() || slot === prLink(ref).toLowerCase();
}

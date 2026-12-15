import { answeredCap } from "../../base/lib/t3/index.ts";
import type { PrRef } from "./decision-ledger.ts";

export const cardText = (question: string) => question.length < answeredCap && /^[\t\r\n -~]+$/.test(question)
  ? question.replace(/\s+/g, " ").trim().toLowerCase() : "";

export function cardNamesPr(slot: string, { repository, pr }: PrRef) {
  if (!Number.isSafeInteger(pr) || pr < 1 || repository.split("/").some((part) => part === "." || part === "..")) return false;
  const repo = repository.toLowerCase();
  const label = `${repo}#${pr}`;
  return slot === label || slot === `[${label}](https://github.com/${repo}/pull/${pr})`;
}

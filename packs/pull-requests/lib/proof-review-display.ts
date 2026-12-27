import type { reviewRecords } from "./proof.ts";
import { answeredFindings, type Answer } from "./proof-findings.ts";

export type ReviewRecord = Awaited<ReturnType<typeof reviewRecords>>[number];
export type ReviewDisplay = Omit<ReviewRecord, "findings"> & {
  findings: { text: string; answer?: Answer }[];
  other?: string;
};

export function reviewDisplay(records: ReviewRecord[]): ReviewDisplay[] {
  return records.map((record) => {
    const { findings, other } = answeredFindings(record.findings, record.responses ?? "");
    return { ...record, findings, ...other ? { other } : {} };
  });
}

import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { checkParents } from "../files/install.ts";
import { writePrivateFile } from "../files/private.ts";
import { capabilities, verdicts, type Capability, type Verdict } from "./approval-ledger.ts";
import { findingCategories, type AuditFinding, type AuditRequest } from "./source-audit.ts";
import { isFullCommitSha, readNoFollow, repoHash, type ImageFormat, type SourceFile, type StaticInspection } from "./source-policy.ts";

export const inspectionsFolder = ".local/state/hedge/source-inspections";
export const approveOption = "Approve pack source";
export const cancelOption = "Cancel";

export type Inspection = {
  version: 1; repo: string; repoKey: string; commitSha: string; capability: Capability; verdict: Verdict; auditDigest: string;
  epoch: number; inspectedAt: string; treeDigest: string; summary: string; findings: AuditFinding[]; packs: string[]; skills: string[]; fromCommitSha?: string;
};
export type Inspected = Extract<StaticInspection, { outcome: "ok" }>;

export class DamagedInspectionError extends Error {}

export function approvalQuestion(inspection: Pick<Inspection, "repoKey" | "commitSha" | "capability" | "verdict" | "auditDigest" | "epoch" | "fromCommitSha">) {
  const { repoKey, commitSha, capability, verdict, auditDigest, epoch, fromCommitSha } = inspection;
  const from = fromCommitSha === undefined ? "" : ` Update from commit ${fromCommitSha}.`;
  return `Approve the pack source ${repoKey} at commit ${commitSha}? Capability: ${capability}. Audit verdict: ${verdict}. Audit digest: ${auditDigest}. Revoke epoch: ${epoch}.${from}`;
}

export const longestQuestion = (inspection: Pick<Inspection, "repoKey" | "commitSha" | "epoch" | "fromCommitSha">) =>
  Math.max(...capabilities.flatMap((capability) => verdicts.map((verdict) => approvalQuestion({ ...inspection, capability, verdict, auditDigest: "0".repeat(64) }).length)));

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export function treeDigest(files: ReadonlyArray<SourceFile>) {
  const rows = [...files].sort((one, other) => (one.path < other.path ? -1 : 1)).map((file) => [file.path, file.mode, sha256(file.bytes)]);
  return sha256(JSON.stringify(rows));
}

export const skillFolders = (files: ReadonlyArray<SourceFile>) => files.map((file) => file.path.match(/^skills\/(.+)\/SKILL\.md$/)?.[1]).filter((path) => path !== undefined).sort();

const inspectionPath = (repoKey: string, commitSha: string) => `${inspectionsFolder}/${repoHash(repoKey)}-${commitSha.toLowerCase()}.json`;

export async function saveInspection(home: string, inspection: Inspection) {
  const path = inspectionPath(inspection.repoKey, inspection.commitSha);
  await checkParents(home, path);
  await mkdir(join(home, inspectionsFolder), { recursive: true, mode: 0o700 });
  await checkParents(home, path);
  await writePrivateFile(join(home, path), `${JSON.stringify(inspection, null, 2)}\n`);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);
const isFinding = (value: unknown) => isRecord(value) && findingCategories.includes(value.category as never) && typeof value.path === "string" && Number.isInteger(value.line) && typeof value.summary === "string";

function isInspection(value: unknown): value is Inspection {
  return isRecord(value) && value.version === 1 && isText(value.repo) && isText(value.repoKey) && typeof value.commitSha === "string" && isFullCommitSha(value.commitSha)
    && capabilities.includes(value.capability as Capability) && verdicts.includes(value.verdict as Verdict) && isText(value.auditDigest) && Number.isSafeInteger(value.epoch) && (value.epoch as number) >= 0
    && typeof value.inspectedAt === "string" && Number.isFinite(Date.parse(value.inspectedAt)) && isText(value.treeDigest) && typeof value.summary === "string"
    && Array.isArray(value.findings) && value.findings.every(isFinding) && isTexts(value.packs) && isTexts(value.skills)
    && (value.fromCommitSha === undefined || (typeof value.fromCommitSha === "string" && isFullCommitSha(value.fromCommitSha) && value.fromCommitSha === value.fromCommitSha.toLowerCase()));
}

export async function readInspection(home: string, repoKey: string, commitSha: string): Promise<Inspection | undefined> {
  const path = inspectionPath(repoKey, commitSha);
  await checkParents(home, path);
  let bytes: Uint8Array;
  try {
    bytes = await readNoFollow(join(home, path), undefined, 1024 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DamagedInspectionError(`~/${path} cannot be read: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    value = undefined;
  }
  if (!isInspection(value) || value.repoKey !== repoKey || value.commitSha !== commitSha.toLowerCase()) throw new DamagedInspectionError(`~/${path} is not an inspection of ${repoKey} at ${commitSha}`);
  return value;
}

const mimeTypes: Record<ImageFormat, string> = { png: "image/png", gif: "image/gif", webp: "image/webp", jpeg: "image/jpeg" };

export function auditRequest(repoKey: string, commitSha: string, inspected: Inspected, diffText?: string, fromCommitSha?: string): AuditRequest {
  const texts = new Map(inspected.textFiles.map((file) => [file.path, file.text]));
  const images = new Map(inspected.imageFiles.map((file) => [file.path, file]));
  const chunks = inspected.chunks.map((chunk, index) => ({
    index: index + 1, total: inspected.chunks.length,
    textFiles: chunk.paths.flatMap((path) => (texts.has(path) ? [{ path, content: texts.get(path)! }] : [])),
    imageFiles: chunk.paths.flatMap((path) => {
      const image = images.get(path);
      return image ? [{ path, mimeType: mimeTypes[image.format], bytes: image.bytes }] : [];
    }),
  }));
  return {
    repoKey, commitSha, capability: inspected.card.capability, capabilitySummary: JSON.stringify(inspected.card, null, 1),
    fileInventory: inspected.chunks.flatMap((chunk) => chunk.paths),
    manifestTexts: inspected.textFiles.filter((file) => /^packs\/[^/]+\/pack\.json$/.test(file.path)).map((file) => ({ path: file.path, content: file.text })),
    chunks, ...(diffText === undefined ? {} : { diffText }), ...(fromCommitSha === undefined ? {} : { fromCommitSha }),
  };
}

import { afterEach, describe, expect, test } from "bun:test";
import { tempDirs } from "../testing/git.ts";
import { approvalQuestion, DamagedInspectionError, longestQuestion, readInspection, saveInspection, type Inspection } from "./source-inspection.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoKey = "github:example/tools";
const commitSha = "a".repeat(40);
const fromCommitSha = "b".repeat(40);
const inspection: Inspection = {
  version: 1, repo: "example/tools", repoKey, commitSha, capability: "content-only", verdict: "caution", auditDigest: "c".repeat(64), epoch: 2,
  inspectedAt: "2026-12-07T10:00:00.000Z", treeDigest: "d".repeat(64), summary: "Fine.", findings: [], packs: ["tools"], skills: [],
};

describe("a pack source inspection", () => {
  test("its question names the commit an update replaces, and the longest question bounds every verdict and capability", () => {
    expect(approvalQuestion(inspection)).toBe(`Approve the pack source ${repoKey} at commit ${commitSha}? Capability: content-only. Audit verdict: caution. Audit digest: ${"c".repeat(64)}. Revoke epoch: 2.`);
    const update = approvalQuestion({ ...inspection, fromCommitSha });
    expect(update).toEndWith(`Revoke epoch: 2. Update from commit ${fromCommitSha}.`);
    expect(longestQuestion({ repoKey, commitSha, epoch: 2, fromCommitSha })).toBe(update.length);
    expect(longestQuestion({ repoKey, commitSha, epoch: 2 })).toBe(approvalQuestion(inspection).length);
  });

  test("keeps the commit an update replaces, and refuses a saved one that is not a full lowercase commit", async () => {
    const home = temp.make("home-");
    await saveInspection(home, { ...inspection, fromCommitSha });
    expect(await readInspection(home, repoKey, commitSha)).toEqual({ ...inspection, fromCommitSha });
    for (const bad of ["main", "B".repeat(40)]) {
      await saveInspection(home, { ...inspection, fromCommitSha: bad });
      expect(await readInspection(home, repoKey, commitSha).catch((error: unknown) => error)).toBeInstanceOf(DamagedInspectionError);
    }
  });
});

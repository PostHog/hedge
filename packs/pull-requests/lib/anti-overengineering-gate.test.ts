import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addedLines, isLockfile } from "./pr-size.ts";
import { startReview } from "./proof.ts";
import { verifyRow } from "./proof-models.ts";
import { rebloatWarning } from "./review-level.ts";
import { checkout, cleanFixtures, fakeModel, graded, models, recordingModel, reviewJson } from "./proof-testing.ts";

afterEach(cleanFixtures);

const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts";
const lines = (count: number, prefix = "v") => Array.from({ length: count }, (_, index) => `export const ${prefix}${index} = ${index};`).join("\n") + "\n";
const lensNames = (output: string) => reviewJson(output).lenses.map(({ name }: { name: string }) => name);
const withExtraModels = (extra: object[]) => JSON.stringify([...models, ...extra]);
const trimRow = { role: "anti-overengineering", work: "Trim bloat", provider: "claude", model: "trim-model", effort: "high" };

test("low panel at 400 non-lockfile added lines runs anti-overengineering on its pinned model row and prints the split hint", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `Adds the module.\n\n${graded("non-critical", "low")}` });
  pr.env.HEDGE_MODELS = withExtraModels([trimRow]);
  pr.env.HEDGE_PROOF_REVIEWER_MODEL = "override-model";
  const claude = recordingModel(pr, "claude", clean);
  const codex = recordingModel(pr, "codex", clean);
  await pr.commit("feature.ts", lines(400));
  await pr.hedge("require", "--none", "--reason", "fixture");

  const started = await pr.hedge("review");
  expect(lensNames(started.output)).toEqual(["combined", "anti-overengineering"]);
  expect(started.output).toContain("note: this diff adds 400 lines; consider splitting it");
  const waited = await pr.hedge("review", "--wait");
  expect(waited.code).toBe(0);
  expect(claude.calls()[0]).toContain("--model trim-model");
  expect(claude.calls()[0]).toContain("--effort high");
  expect(codex.calls()[0]).toContain("-m override-model");
  const antiPrompt = readFileSync(join(pr.pullRequest, "reviews/1/lenses/anti-overengineering.prompt.md"), "utf8");
  expect(antiPrompt).toContain("PR description: Adds the module.");
  expect(antiPrompt).not.toContain("**Tier:** non-critical");
  expect(antiPrompt).not.toContain("Merge risk:");
  expect(antiPrompt).toContain("Grade a substantial cut `major`:");
});

test("custom reviewer command keeps its explicit display label for a pinned anti-overengineering lens", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  pr.env.HEDGE_MODELS = withExtraModels([trimRow]);
  pr.env.HEDGE_PROOF_REVIEWER_MODEL = "public-label";
  await pr.commit("feature.ts", lines(400));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", `${clean}\n`);

  await pr.hedge("review");
  const waited = await pr.hedge("review", "--wait");
  expect(waited.code).toBe(0);
  expect(waited.output).toContain("public-label");
  expect(waited.output).not.toContain("command:");
});

test("lockfile additions do not trigger anti-overengineering and addedLines preserves tabs in pathnames", async () => {
  const numstat = "400\t0\tpnpm-lock.yaml\tfeature.ts\0" + "50\t0\t\tleading-tab.ts\0" + "20\t0\t\0old.ts\0new.ts\0" + "600\t0\tpnpm-lock.yaml\0" + "500\t0\tnpm-shrinkwrap.json\0";
  expect(addedLines(numstat, (path) => !isLockfile(path))).toBe(470);

  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", lines(10));
  await pr.commit("pnpm-lock.yaml", lines(600, "lock"));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts, pnpm-lock.yaml\n");

  const started = await pr.hedge("review");
  expect(lensNames(started.output)).toEqual(["combined"]);
  expect(started.output).not.toContain("consider splitting");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("anti-overengineering runs at most once per PR across explicit, automatic, pre-upgrade combined, and in-flight panels", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.ts", lines(400));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n- major | feature.ts:1 | wrong value | breaks caller | anchor: export const v0 = 0;\nCOVERED: feature.ts\n");

  const first = await pr.hedge("review");
  expect(lensNames(first.output)).toEqual(["correctness", "risk", "fresh-eyes", "anti-overengineering"]);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await pr.commit("feature.ts", lines(405, "w"));
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: a\n2. fixed: b\n3. fixed: c\n4. fixed: d\n");
  await pr.hedge("respond", "--round", "1", "responses.md");

  await expect(pr.hedge("review", "--lens", "anti-overengineering")).rejects.toThrow("already ran in round 1");
  pr.choose("Run one more round");
  const second = await pr.hedge("review", "--override", `2026-10-25 "Run one more round"`);
  expect(lensNames(second.output)).toEqual(["correctness", "risk", "fresh-eyes"]);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);

  const legacy = await checkout();
  legacy.pullRequestState({ body: graded("non-critical", "low") });
  await legacy.commit("feature.ts", lines(10));
  await legacy.hedge("require", "--none", "--reason", "fixture");
  fakeModel(legacy, "REVIEWER", "FINDINGS:\n- major | feature.ts:1 | wrong value | breaks caller | anchor: export const v0 = 0;\nCOVERED: feature.ts\n");
  const legacyRound = reviewJson((await legacy.hedge("review")).output).directory as string;
  expect((await legacy.hedge("review", "--wait")).code).toBe(0);
  const legacyPlanPath = join(legacyRound, "panel.json");
  const legacyPlan = JSON.parse(readFileSync(legacyPlanPath, "utf8")) as { arguments?: string[] };
  writeFileSync(legacyPlanPath, JSON.stringify({ ...legacyPlan, arguments: ["correctness:other", "risk:other", "anti-overengineering:other"] }));
  await legacy.commit("feature.ts", lines(12, "x"));
  writeFileSync(join(legacy.repository, "responses.md"), "1. fixed: a\n");
  await legacy.hedge("respond", "--round", "1", "responses.md");
  await expect(legacy.hedge("review", "--lens", "anti-overengineering")).rejects.toThrow("already ran in round 1");

  const inflight = await checkout();
  inflight.pullRequestState({ body: graded("non-critical", "low") });
  await inflight.commit("feature.ts", lines(400));
  await inflight.hedge("require", "--none", "--reason", "fixture");
  fakeModel(inflight, "REVIEWER", `${clean}\n`);
  const reservedDir = reviewJson((await inflight.hedge("review")).output).directory as string;
  expect((await inflight.hedge("review", "--wait")).code).toBe(0);
  rmSync(join(reservedDir, "panel.json"), { force: true });
  rmSync(join(reservedDir, "panel.staged.json"), { force: true });
  rmSync(join(reservedDir, "findings.md"), { force: true });
  await inflight.commit("feature.ts", lines(402, "y"));
  await expect(inflight.hedge("review", "--lens", "anti-overengineering")).rejects.toThrow("already ran in round 1");

  writeFileSync(join(reservedDir, "findings.md"), "No findings.\n");
  await inflight.commit("feature.ts", lines(404, "z"));
  inflight.choose("Run one more round");
  const afterFallback = await inflight.hedge("review", "--override", `2026-10-25 "Run one more round"`);
  expect(lensNames(afterFallback.output)).toEqual(["combined", "anti-overengineering"]);
  expect((await inflight.hedge("review", "--wait")).code).toBe(0);

  const variant = await checkout();
  variant.pullRequestState({ body: graded("non-critical", "low") });
  await variant.commit("feature.ts", lines(400));
  await variant.hedge("require", "--none", "--reason", "fixture");
  const upperRound = join(variant.home, ".local/state/hedge/proof/Example/Product/42/reviews/1");
  mkdirSync(upperRound, { recursive: true });
  writeFileSync(join(upperRound, "panel.json"), JSON.stringify({ lenses: [{ name: "anti-overengineering" }] }));
  fakeModel(variant, "REVIEWER", `${clean}\n`);
  const underLower = await variant.hedge("review");
  expect(lensNames(underLower.output)).toEqual(["combined"]);
  expect((await variant.hedge("review", "--wait")).code).toBe(0);

  const race = await checkout();
  const raceHead = await race.commit("feature.ts", lines(10));
  await expect(startReview(race.home, { repository: "example/product", pr: 42, commit: raceHead }, {
    scope: "full",
    limits: { level: "low" },
    lockBudget: async (_reviews, step) => step(),
    now: () => new Date("2026-10-25T12:00:00Z"),
    beforeReserve: async () => { throw new Error("claimed under lock"); },
  })).rejects.toThrow("claimed under lock");
  expect(readdirSync(join(race.pullRequest, "reviews"))).toEqual([]);
});

test("resuming a failed pre-upgrade low panel with anti-overengineering inside combined keeps the combined layout", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", lines(10));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "not valid panel output\n");
  const roundDir = reviewJson((await pr.hedge("review")).output).directory as string;
  expect((await pr.hedge("review", "--wait")).code).toBe(1);
  await expect(pr.hedge("review", "--lens", "anti-overengineering")).rejects.toThrow("Cannot add --lens anti-overengineering when retrying a combined panel");
  const aliasParent = join(pr.home, ".local/state/hedge/proof/Example/Product");
  mkdirSync(aliasParent, { recursive: true });
  symlinkSync(pr.pullRequest, join(aliasParent, "42"));
  const planPath = join(roundDir, "panel.json");
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as { arguments?: string[] };
  writeFileSync(planPath, JSON.stringify({ ...plan, arguments: ["correctness:other", "risk:other", "anti-overengineering"] }));

  fakeModel(pr, "REVIEWER", `${clean}\n`);
  const resumed = await pr.hedge("review", "--lens", "anti-overengineering");
  expect(lensNames(resumed.output)).toEqual(["combined"]);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);

  const nonCliAnti = await checkout();
  nonCliAnti.pullRequestState({ body: graded("non-critical", "low") });
  nonCliAnti.env.HEDGE_MODELS = withExtraModels([{ role: "anti-overengineering", work: "Trim bloat", provider: "antigravity", model: "non-cli", effort: "high" }]);
  const fallbackCodex = recordingModel(nonCliAnti, "codex", clean);
  await nonCliAnti.commit("feature.ts", lines(400));
  await nonCliAnti.hedge("require", "--none", "--reason", "fixture");
  await nonCliAnti.hedge("review");
  expect((await nonCliAnti.hedge("review", "--wait")).code).toBe(0);
  expect(fallbackCodex.calls().every((call) => call.includes("-m review-model"))).toBe(true);
});

test("verifyRow honors the cross-family rule and routes submitted-fix verify reads to the verify model", async () => {
  const verifyEntry = { role: "verify", work: "Verify fixes", provider: "codex", model: "verify-codex", effort: "high" };
  const envWithCodexVerify = { HEDGE_MODELS: withExtraModels([verifyEntry]) };
  expect(verifyRow("claude", envWithCodexVerify).model).toBe("verify-codex");
  expect(verifyRow("gpt", envWithCodexVerify).model).toBe("review-codex-model");
  expect(verifyRow("claude", { HEDGE_MODELS: JSON.stringify(models) }).model).toBe("review-model");
  const singleFamily = { HEDGE_MODELS: JSON.stringify([{ role: "review", work: "Review", provider: "claude", model: "base-claude", effort: "high" }, { role: "verify", work: "Verify", provider: "claude", model: "verify-claude", effort: "high" }]) };
  expect(verifyRow("claude", singleFamily).model).toBe("verify-claude");
  const unusableVerify = { HEDGE_MODELS: JSON.stringify([{ role: "review", work: "Review", provider: "claude", model: "base-claude", effort: "high" }, { role: "verify", work: "Verify", provider: "antigravity", model: "non-cli", effort: "high" }]) };
  expect(verifyRow("claude", unusableVerify).model).toBe("base-claude");

  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  pr.env.HEDGE_MODELS = withExtraModels([verifyEntry]);
  const firstCommit = await pr.commit("feature.ts", lines(10));
  await pr.hedge("require", "--none", "--reason", "fixture");
  recordingModel(pr, "codex", "FINDINGS:\n- major | feature.ts:1 | bug | fix it | anchor: export const v0 = 0;\nCOVERED: feature.ts");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await pr.commit("feature.ts", lines(12, "f"));
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: patched\n");
  await pr.hedge("respond", "--round", "1", "responses.md");
  const verify = recordingModel(pr, "codex", "VERIFY:\n- closed 1.1");
  expect((await pr.hedge("review", "--scope", "final", "--base", firstCommit)).code).toBe(0);
  expect(verify.calls().at(-1)).toContain("-m verify-codex");
});

test("rebloatWarning fires only when rebounding immediately from a substantial trim", () => {
  expect(rebloatWarning([], 400)).toBeUndefined();
  expect(rebloatWarning([200, 450], 700)).toBeUndefined();
  expect(rebloatWarning([1200, 750], 900)).toBeUndefined();
  expect(rebloatWarning([1200, 750], 950)).toContain("grew from 750 added lines (trimmed from 1200) back to 950");
  expect(rebloatWarning([500, 200, 240], 280)).toContain("grew from 200 added lines (trimmed from 500) back to 280");
  expect(rebloatWarning([500, 200, 380], 380)).toBeUndefined();
  expect(rebloatWarning([500, 200, 380], 300)).toBeUndefined();
  expect(rebloatWarning([500, 200, 380, 200], 320)).toContain("grew from 200 added lines (trimmed from 380) back to 320");
  expect(rebloatWarning([200, 120], 180)).toBeUndefined();
});

test("re-bloat note survives retry of a failed final read after a trim rebounds", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.ts", lines(500));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n- major | feature.ts:1 | bloated | trim it | anchor: export const v0 = 0;\nCOVERED: feature.ts\n");

  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const trimmedCommit = await pr.commit("feature.ts", lines(200, "t"));
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: a\n2. fixed: b\n3. fixed: c\n4. fixed: d\n");
  await pr.hedge("respond", "--round", "1", "responses.md");

  fakeModel(pr, "REVIEWER", "VERIFY:\n- open 1.1 | still needs tweak\n- closed 1.2\n- closed 1.3\n- closed 1.4\n");
  const second = await pr.hedge("review", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1"));
  expect(second.output).not.toContain("re-bloat");
  await pr.commit("feature.ts", lines(380, "r"));
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed: updated\n");
  await pr.hedge("respond", "--round", "final-1", "responses.md");

  pr.env.HEDGE_PROOF_REVIEWER = "cat >/dev/null; echo boom >&2; exit 1";
  await expect(pr.hedge("review", "--scope", "final", "--base", trimmedCommit)).rejects.toThrow("gave no findings");
  const pendingRoundPath = join(pr.pullRequest, "reviews", "final-2", "round.json");
  const pendingRound = JSON.parse(readFileSync(pendingRoundPath, "utf8")) as Record<string, unknown>;
  writeFileSync(pendingRoundPath, JSON.stringify({ ...pendingRound, prAdded: 390 }));
  fakeModel(pr, "REVIEWER", "VERIFY:\n- closed final-1.1\n");
  const retried = await pr.hedge("review", "--scope", "final", "--base", trimmedCommit);
  expect(retried.output).toContain("grew from 200 added lines (trimmed from 500) back to 390");
});

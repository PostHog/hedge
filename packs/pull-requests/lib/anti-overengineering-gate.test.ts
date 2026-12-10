import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelLabel, verifyRow } from "./proof-models.ts";
import { rebloatWarning } from "./review-level.ts";
import { checkout, cleanFixtures, fakeModel, graded, models, reviewJson } from "./proof-testing.ts";

afterEach(cleanFixtures);

const lines = (count: number, prefix = "v") => Array.from({ length: count }, (_, index) => `export const ${prefix}${index} = ${index};`).join("\n") + "\n";
const lensNames = (output: string) => reviewJson(output).lenses.map(({ name }: { name: string }) => name);
const withExtraModels = (extra: object[]) => JSON.stringify([...models, ...extra]);

test("low panel keeps anti-overengineering separate at 400 non-lockfile added lines and pins its model row", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  pr.env.HEDGE_MODELS = withExtraModels([{ role: "anti-overengineering", work: "Trim bloat", provider: "claude", model: "trim-model", effort: "high" }]);
  pr.env.HEDGE_PROOF_REVIEWER_MODEL = "override-model";
  await pr.commit("feature.ts", lines(400));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");

  const started = await pr.hedge("review");
  expect(lensNames(started.output)).toEqual(["combined", "anti-overengineering"]);
  expect(started.output).toContain("note: this diff adds 400 lines; consider splitting it");
  const plan = JSON.parse(readFileSync(join(reviewJson(started.output).directory, "panel.json"), "utf8")) as { lenses: { name: string; row: { role: string; work: string; provider: string; model: string; effort: "high" }; pinned?: boolean }[] };
  const anti = plan.lenses.find((lens) => lens.name === "anti-overengineering")!;
  const combined = plan.lenses.find((lens) => lens.name === "combined")!;
  expect(anti).toMatchObject({ row: { model: "trim-model" }, pinned: true });
  expect(combined.pinned).toBeUndefined();
  const envWithoutStub = { ...pr.env, HEDGE_PROOF_REVIEWER: undefined };
  expect(modelLabel("reviewer", anti.row, envWithoutStub, anti.pinned)).toBe("trim-model");
  expect(modelLabel("reviewer", combined.row, envWithoutStub, combined.pinned)).toBe("override-model");
  const round = JSON.parse(readFileSync(join(reviewJson(started.output).directory, "round.json"), "utf8")) as { prAdded?: number };
  expect(round.prAdded).toBe(400);
});

test("lockfile additions do not trigger the automatic anti-overengineering lens", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", lines(10));
  await pr.commit("pnpm-lock.yaml", lines(600, "lock"));
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts, pnpm-lock.yaml\n");

  const started = await pr.hedge("review");
  expect(lensNames(started.output)).toEqual(["combined"]);
  expect(started.output).not.toContain("consider splitting");
});

test("anti-overengineering runs at most once per PR both automatically and when passed with --lens", async () => {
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
});

test("verifyRow picks the optional verify row only when it stays cross-family", () => {
  const envWithCodexVerify = { HEDGE_MODELS: withExtraModels([{ role: "verify", work: "Verify fixes", provider: "codex", model: "verify-codex", effort: "high" }]) };
  expect(verifyRow("claude", envWithCodexVerify).model).toBe("verify-codex");
  expect(verifyRow("gpt", envWithCodexVerify).model).toBe("review-codex-model");
  expect(verifyRow("claude", { HEDGE_MODELS: JSON.stringify(models) }).model).toBe("review-model");
  const singleFamily = { HEDGE_MODELS: JSON.stringify([{ role: "review", work: "Review", provider: "claude", model: "base-claude", effort: "high" }, { role: "verify", work: "Verify", provider: "claude", model: "verify-claude", effort: "high" }]) };
  expect(verifyRow("claude", singleFamily).model).toBe("verify-claude");
});

test("rebloatWarning fires only after a substantial trim rebounds", () => {
  expect(rebloatWarning([200, 450], 700)).toBeUndefined();
  expect(rebloatWarning([1200, 750], 900)).toBeUndefined();
  expect(rebloatWarning([1200, 750], 950)).toContain("grew from 750 added lines (trimmed from 1200) back to 950");
  expect(rebloatWarning([200, 120], 180)).toBeUndefined();
});

test("review prints a re-bloat note on a final read after a trimmed round expands again", async () => {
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

  fakeModel(pr, "REVIEWER", "VERIFY:\n- closed final-1.1\n");
  const third = await pr.hedge("review", "--scope", "final", "--base", trimmedCommit);
  expect(third.output).toContain("grew from 200 added lines (trimmed from 500) back to 380");
});

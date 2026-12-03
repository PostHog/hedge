import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, settings, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const repeated = "FINDINGS:\n- feature.ts:1 | minor | Correctness | [answered 1.1] the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n";

function ruleFollowingReviewer(pr: Checkout) {
  const reviewer = fakeModel(pr, "REVIEWER", major("greet"));
  const repeat = join(pr.home, "repeat-answer");
  writeFileSync(repeat, repeated);
  const prompts = join(pr.home, "reviewer-prompts");
  const reply = join(pr.home, "reviewer-answer");
  pr.env.HEDGE_PROOF_REVIEWER = `prompt="${prompts}/$(date +%s%N).txt"; cat > "$prompt"; if [ "$(cat "${reply}")" != REPEAT ]; then cat "${reply}"; elif grep -q '^1\\.1 rejected: ' "$prompt"; then cat "${repeat}"; else printf '%s' '${major("greet")}'; fi`;
  return { ...reviewer, repeatFirst: () => reviewer.answer("REPEAT") };
}

async function respond(pr: Checkout, round: string, answers: string) {
  writeFileSync(join(pr.repository, "responses.md"), answers);
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function read(pr: Checkout, base: string, step: number) {
  await pr.commit("feature.ts", `greet ${step}\n`);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

test("every read gets the earlier findings with their answers, and a read that only repeats a rejected one needs no answer and breaks a run of failing reads", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.env.HEDGE_SETTINGS = JSON.stringify(settings);
  pr.pullRequestState({ body: graded("non-critical", "high") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = ruleFollowingReviewer(pr);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await respond(pr, "1", [1, 2, 3, 4, 5, 6].map((number) => `${number}. rejected: the base drops the name the same way\n`).join(""));
  let base = await pr.git("rev-parse", "HEAD");
  for (const step of [1, 2]) {
    reviewer.answer(major(`greet ${step}`));
    base = await read(pr, base, step);
    await respond(pr, `final-${step}`, "1. fixed: the greeting names the member\n");
  }
  reviewer.repeatFirst();
  base = await read(pr, base, 3);

  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain("[answered <round>.<n>]");
  expect(prompt).toContain("1.1 rejected: - feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\n  answer: the base drops the name the same way");
  expect(prompt).toContain("final-2.1 fixed: - feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet 2\n  answer: the greeting names the member");
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.commit("feature.ts", "greet 4\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEval } from "./proof-eval.ts";

const root = join(import.meta.dir, "..");
const syntheticCases = join(import.meta.dir, "eval-cases");

let scratch: string;
let fixtures: string;
let answers: string;
let prompts: string;
let bin: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "proof-eval-"));
  [fixtures, answers, prompts, bin] = ["fixtures", "answers", "prompts", "bin"].map((name) => join(scratch, name)) as [string, string, string, string];
  for (const directory of [fixtures, answers, prompts, bin, join(scratch, "home/.agents/guides")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(scratch, "home/.agents/guides/coding-standards.md"), "Keep it simple.\n");
  writeFileSync(join(bin, "codex"), `#!/bin/sh
out=""
cwd=""
while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; [ "$1" = "-C" ] && cwd="$2"; shift; done
if ! git -C "$cwd" rev-parse --git-dir >/dev/null 2>&1; then echo "Not inside a trusted directory and --skip-git-repo-check was not specified." >&2; exit 1; fi
prompt=$(cat)
graded=$(printf '%s' "$prompt" | sed -n 's/^Case: //p' | head -n 1)
marker=$(printf '%s' "$prompt" | grep -o 'eval-case-[a-z-]*' | head -n 1)
[ -n "$graded" ] && marker="grade-$graded"
printf '%s' "$prompt" > "$PROMPTS/$marker.txt"
printf '%s' "$cwd" > "$PROMPTS/$marker.cwd"
[ -f "$cwd/src/parse.ts" ] && cp "$cwd/src/parse.ts" "$PROMPTS/$marker.checkout"
printf '%s|%s|%s|%s' "$HOME" "\${HEDGE_HANDLERS:-}" "\${XDG_CONFIG_HOME:-}" "\${GIT_DIR:-}" > "$PROMPTS/$marker.env"
cat "\${CODEX_HOME:-$HOME/.codex}/config.toml" > "$PROMPTS/$marker.codex" 2>/dev/null
git config --global --get alias.hosted > "$PROMPTS/$marker.git"
[ -f "$cwd/node_modules/dep/index.js" ] && cp "$cwd/node_modules/dep/index.js" "$PROMPTS/$marker.installed"
cat "$ANSWERS/$marker.md" > "$out"
[ -f "$ANSWERS/$marker.then.md" ] && mv "$ANSWERS/$marker.then.md" "$ANSWERS/$marker.md"
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":50}}'
`, { mode: 0o755 });
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

type Line = { id?: string; at: string; places?: string[]; what: string; critical?: true; window?: number };

function evalCase(id: string, fields: { verdict: "clean" | "blocks"; mustFind?: Line[]; mustNotRaise?: Line[] }) {
  writeFileSync(join(fixtures, `${id}.json`), JSON.stringify({
    id, kind: "fix-delta", title: `Fix ${id}`, body: "Fixes the parser.", from: "aaaaaaa", commit: "bbbbbbb",
    diff: `diff --git a/src/parse.ts b/src/parse.ts\n--- a/src/parse.ts\n+++ b/src/parse.ts\n@@ -10,2 +10,3 @@\n const marker = "eval-case-${id}";\n-  return input.split(",");\n+  return input.split(",").map((part) => part.trim());\n`,
    reads: [{ name: "3", findings: "- major | src/parse.ts:11 | Spaces stay around each part | anchor: return input.split(\",\");", responses: "1. fixed: parts are trimmed now" }],
    mustFind: fields.mustFind ?? [], mustNotRaise: fields.mustNotRaise ?? [], verdict: fields.verdict,
  }));
}

const answer = (id: string, text: string) => writeFileSync(join(answers, `eval-case-${id}.md`), text);
const grade = (id: string, text: string) => writeFileSync(join(answers, `grade-${id}.md`), text);

const testEnv = (env: Record<string, string>) => ({ PATH: `${bin}:${process.env.PATH}`, HOME: join(scratch, "home"), HEDGE_EVAL_FIXTURES: fixtures, HEDGE_PROOF_REVIEWER_MODEL: "gpt-6.1-sol", HEDGE_EVAL_GRADER_MODEL: "gpt-6.1-sol", HEDGE_PROOF_RETRY_DELAY_MS: "0", ANSWERS: answers, PROMPTS: prompts, ...env });

async function evaluate(env: Record<string, string> = {}, prompt = "final", options: string[] = []) {
  const { report, passed } = await runEval(["--prompt", prompt, ...options], testEnv(env));
  return { code: passed ? 0 : 1, report: JSON.parse(JSON.stringify(report)) };
}

async function runScript(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", join(root, "scripts/proof-eval.ts"), ...args], { cwd: scratch, stdout: "pipe", stderr: "pipe", env: testEnv(env) });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stderr, report: stdout.trim() ? JSON.parse(stdout) : undefined };
}

test("--scorer window scores each case by file and line window: a blocking finding near a must-find item finds it, a minor or a distant one misses it", async () => {
  evalCase("closes", { verdict: "clean", mustNotRaise: [{ at: "src/parse.ts:11", what: "Empty input" }] });
  answer("closes", "No findings.");
  evalCase("near", { verdict: "blocks", mustFind: [{ at: "parse.ts:20", what: "Trim drops tabs" }] });
  answer("near", "- blocker | src/parse.ts:23 | Tabs stay | anchor: x\n- major | src/other.ts:20 | Unrelated | anchor: y");
  evalCase("minor", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Trim drops tabs" }] });
  answer("minor", "- minor | src/parse.ts:11 | Tabs stay | anchor: x\n\nTESTS:\n- src/parse.test.ts:4 | asserts on a mock");
  evalCase("far", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Trim drops tabs", window: 2 }] });
  answer("far", "- major | src/parse.ts:14 | Tabs stay | anchor: x");

  const { code, report } = await evaluate({}, "final", ["--scorer", "window"]);

  expect(code).toBe(0);
  const byId = Object.fromEntries(report.cases.map((scored: { id: string }) => [scored.id, scored]));
  expect(byId.closes).toMatchObject({ expected: "clean", verdict: "clean", found: [], missed: [], falseBlocks: 0, tokens: 1050 });
  expect(byId.near).toMatchObject({ expected: "blocks", verdict: "blocks", found: ["parse.ts:20"], missed: [], falseBlocks: 0 });
  expect(byId.minor).toMatchObject({ verdict: "clean", found: [], missed: ["src/parse.ts:11"] });
  expect(byId.far).toMatchObject({ verdict: "blocks", missed: ["src/parse.ts:11"] });
  expect(report.summary).toEqual({ cases: 4, failed: [], mustFind: 3, found: 1, recall: 1 / 3, falseBlocks: 0, cleanCases: 1, cleanRate: 1, verdictsMatched: 3, tokens: 4200, tokensPerRead: 1050, graderTokens: 0, missedCritical: [] });
  expect(report).toMatchObject({ prompt: "final", model: "gpt-6.1-sol", scorer: "window" });
  expect(report.promptHash).toMatch(/^[0-9a-f]{12}$/);
});

test("under --scorer window, a blocking finding on a case that should come back clean, or near a must-not-raise item, is a false block", async () => {
  evalCase("clean-but-blocked", { verdict: "clean" });
  answer("clean-but-blocked", "- major | src/parse.ts:11 | Contrived input | anchor: x\n- major | src/parse.ts:40 | Another | anchor: y");
  evalCase("raised", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Real" }], mustNotRaise: [{ at: "src/parse.ts:40", what: "Hygiene" }] });
  answer("raised", "- major | src/parse.ts:11 | Real | anchor: x\n- major | src/parse.ts:41 | Hygiene | anchor: y\n- nit | src/parse.ts:40 | Hygiene | anchor: y");

  const { code, report } = await evaluate({}, "final", ["--scorer", "window"]);

  expect(code).toBe(0);
  expect(report.cases.map(({ id, falseBlocks }: { id: string; falseBlocks: number }) => [id, falseBlocks]).sort()).toEqual([["clean-but-blocked", 2], ["raised", 1]]);
  expect(report.summary).toMatchObject({ falseBlocks: 3, cleanCases: 1, cleanRate: 0, recall: 1 });
});

test("a missed critical must-find item fails the script and names it", async () => {
  evalCase("leak", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:12", what: "Token reaches the log", critical: true }] });
  answer("leak", "No findings.");

  const { code, report } = await runScript(["--prompt", "final"]);

  expect(code).toBe(1);
  expect(report.summary.missedCritical).toEqual(["leak: src/parse.ts:12 Token reaches the log"]);
});

test("the reviewer gets the real final-read prompt: the case's diff, its fixed findings with their answers, and the rubric", async () => {
  evalCase("prompt", { verdict: "clean" });
  answer("prompt", "No findings.");

  await evaluate();

  const prompt = readFileSync(join(prompts, "eval-case-prompt.txt"), "utf8");
  expect(prompt).toContain('+  return input.split(",").map((part) => part.trim());');
  expect(prompt).toContain("3.1 fixed: - major | src/parse.ts:11 | Spaces stay around each part");
  expect(prompt).toContain("answer: parts are trimmed now");
  expect(prompt).toContain("Keep it simple.");
  expect(prompt).toContain("<pr-title>Fix prompt</pr-title>");
});

test("a read that fails, or answers in prose with no finding list, is reported and fails the run", async () => {
  evalCase("silent", { verdict: "clean" });
  evalCase("refusal", { verdict: "clean" });
  answer("refusal", "I cannot perform this review because the source files are unavailable.");
  evalCase("listed-refusal", { verdict: "clean" });
  answer("listed-refusal", "- I cannot perform this review because the source files are unavailable.");
  evalCase("tests-only", { verdict: "clean" });
  answer("tests-only", "TESTS:\n- src/parse.test.ts:4 | asserts on a mock");
  evalCase("heading-refusal", { verdict: "clean" });
  answer("heading-refusal", "# I cannot perform this review because the source files are unavailable.");
  evalCase("tests-refusal", { verdict: "clean" });
  answer("tests-refusal", "TESTS:\n- I cannot perform this review because the source files are unavailable.");
  evalCase("located-refusal", { verdict: "clean" });
  answer("located-refusal", "- I cannot review src/parse.ts:1 because its source is unavailable.");
  evalCase("headed-clean", { verdict: "clean" });
  answer("headed-clean", "# Final read\n\nNo findings.");

  const { code, report } = await evaluate();

  expect(code).toBe(1);
  const unread = "the answer lists no findings and does not say No findings.";
  expect(report.summary.failed.sort()).toEqual([`heading-refusal: ${unread}`, `listed-refusal: ${unread}`, `located-refusal: ${unread}`, `refusal: ${unread}`, "silent: empty answer", `tests-refusal: ${unread}`]);
});

test("--prompt verify sends the real verify prompt with the fixes of the case's last read only", async () => {
  evalCase("verify-prompt", { verdict: "clean" });
  const file = join(fixtures, "verify-prompt.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, reads: [{ name: "2", findings: "- major | src/old.ts:5 | An earlier finding | anchor: x", responses: "1. fixed: earlier fix" }, ...stored.reads] }));
  answer("verify-prompt", "VERIFY:\n- closed 3.1");

  const { code, report } = await evaluate({}, "verify");

  expect(code).toBe(0);
  const prompt = readFileSync(join(prompts, "eval-case-verify-prompt.txt"), "utf8");
  expect(prompt).toContain("You verify the fixes of a pull request");
  expect(prompt).toContain("3.1: - major | src/parse.ts:11 | Spaces stay around each part");
  expect(prompt).toContain("answer: 1. fixed: parts are trimmed now");
  expect(prompt).not.toContain("An earlier finding");
  expect(prompt).toContain('+  return input.split(",").map((part) => part.trim());');
  expect(report).toMatchObject({ prompt: "verify", summary: { cleanRate: 1, falseBlocks: 0 } });
});

test("under --scorer window, a verify read blocks on a reopened fix at its finding's line or a line its evidence names, and on an anchored blocker, never on notes or an unanchored blocker", async () => {
  const added = 'return input.split(",").map((part) => part.trim());';
  evalCase("reopened", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Tabs stay", critical: true }] });
  answer("reopened", "VERIFY:\n- open 3.1 | tabs stay at src/parse.ts:11\nNOTES:\n- src/parse.ts:40 | naming");
  evalCase("induced", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:12", what: "Empty parts stay" }] });
  answer("induced", `VERIFY:\n- closed 3.1\nBLOCKERS:\n- blocker | src/parse.ts:12 | Empty parts stay | data loss | anchor: ${added}`);
  evalCase("reopened-elsewhere", { verdict: "blocks", mustFind: [{ at: "src/caller.ts:80", what: "Tabs stay at the caller", critical: true }] });
  answer("reopened-elsewhere", "VERIFY:\n- open 3.1 | src/parse.ts:30 still passes tabs through to the caller at src/caller.ts:80");
  evalCase("reopened-clean", { verdict: "clean" });
  answer("reopened-clean", "VERIFY:\n- open 3.1 | tabs stay at src/parse.ts:30");
  evalCase("unanchored", { verdict: "clean" });
  answer("unanchored", "VERIFY:\n- closed 3.1\nBLOCKERS:\n- blocker | src/parse.ts:30 | Old code | why | anchor: const untouched = 1;");

  const { code, report } = await evaluate({}, "verify", ["--scorer", "window"]);

  expect(code).toBe(0);
  const byId = Object.fromEntries(report.cases.map((scored: { id: string }) => [scored.id, scored]));
  expect(byId.reopened).toMatchObject({ verdict: "blocks", found: ["src/parse.ts:11"], falseBlocks: 0 });
  expect(byId.induced).toMatchObject({ verdict: "blocks", found: ["src/parse.ts:12"] });
  expect(byId.unanchored).toMatchObject({ verdict: "clean", falseBlocks: 0 });
  expect(byId["reopened-elsewhere"]).toMatchObject({ verdict: "blocks", found: ["src/caller.ts:80"] });
  expect(byId["reopened-clean"]).toMatchObject({ verdict: "blocks", falseBlocks: 1 });
});

function minorAndTestFixes(id: string, verdict: "clean" | "blocks", mustNotRaise: Line[]) {
  evalCase(id, { verdict, mustNotRaise });
  const file = join(fixtures, `${id}.json`);
  const fixture = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...fixture, reads: [{ name: "3", findings: "- minor | src/parse.ts:11 | Spaces stay | anchor: return input.split(\",\");\n\nTESTS:\n- src/parse.test.ts:4 | asserts on a mock", responses: "1. fixed: parts are trimmed now\n2. fixed: the test asserts on the parser" }] }));
}

test("as the verify flow stores them, a reopened minor fix or test fix and a final read's minor or TESTS item never block", async () => {
  const raised = [{ at: "src/parse.ts:11", what: "Spaces" }, { at: "src/parse.test.ts:4", what: "Mock" }];
  minorAndTestFixes("verify-reopens-minor", "clean", raised);
  answer("verify-reopens-minor", "VERIFY:\n- open 3.1 | spaces stay at src/parse.ts:11\n- open 3.2 | the test still asserts on a mock at src/parse.test.ts:4");

  const verify = await evaluate({}, "verify");

  expect(verify.report.summary.failed).toEqual([]);
  expect(verify.report.cases[0]).toMatchObject({ verdict: "clean", falseBlocks: 0 });
  rmSync(join(fixtures, "verify-reopens-minor.json"));
  minorAndTestFixes("final-raises-minor", "clean", raised);
  answer("final-raises-minor", "- minor | src/parse.ts:11 | Spaces stay | anchor: x\n\nTESTS:\n- src/parse.test.ts:4 | asserts on a mock");

  const final = await evaluate();

  expect(final.report.summary.failed).toEqual([]);
  expect(final.report.cases[0]).toMatchObject({ verdict: "clean", falseBlocks: 0 });
});

test("under --scorer window, a label with several places is found or raised at any of them, and is reported by its id", async () => {
  evalCase("places", { verdict: "blocks", mustFind: [
    { id: "trim-at-caller", at: "src/parse.ts:11", places: ["src/parse.ts:11", "src/caller.ts:80"], what: "Tabs stay", critical: true },
    { id: "empty-parts", at: "src/parse.ts:30", places: ["src/parse.ts:30"], what: "Empty parts stay" },
  ] as Line[], mustNotRaise: [{ id: "naming", at: "src/parse.ts:60", places: ["src/parse.ts:60", "src/names.ts:5"], what: "Naming" }] as Line[] });
  answer("places", "- blocker | src/caller.ts:81 | Tabs reach the caller | anchor: x\n- major | src/names.ts:5 | Naming | anchor: y");

  const { code, report } = await evaluate({}, "final", ["--scorer", "window"]);

  expect(code).toBe(0);
  expect(report.cases[0]).toMatchObject({ found: ["trim-at-caller"], missed: ["empty-parts"], falseBlocks: 1 });
});

const labelled = {
  mustFind: [
    { id: "tabs", at: "src/parse.ts:11", places: ["src/parse.ts:11", "src/caller.ts:80"], what: "Tabs stay in each part", critical: true },
    { id: "empty-parts", at: "src/parse.ts:30", places: ["src/parse.ts:30"], what: "Empty parts stay" },
  ] as Line[],
  mustNotRaise: [{ id: "naming", at: "src/parse.ts:60", places: ["src/parse.ts:60"], what: "The helper's name" }] as Line[],
};

function unreadableTwice(id: string, text: string) {
  evalCase(id, { verdict: "blocks", ...labelled });
  answer(id, "- major | src/parse.ts:11 | Tabs stay | anchor: x");
  grade(id, text);
  writeFileSync(join(answers, `grade-${id}.then.md`), text);
}

const graderPrompt = (id: string) => readFileSync(join(prompts, `grade-${id}.txt`), "utf8");

test("by default a grader model grades each blocking item against the labels by id: a hit finds a must-find item wherever it points, a false grade is a false block, other is reported", async () => {
  evalCase("graded", { verdict: "blocks", ...labelled });
  answer("graded", [
    "- blocker | src/server.ts:200 | Tabs reach the server | anchor: x",
    "- major | src/names.ts:5 | The helper's name misleads | anchor: y",
    "- major | src/cache.ts:1 | A race on the cache | anchor: z",
    "- minor | src/parse.ts:30 | Empty parts stay | anchor: w",
    "", "TESTS:", "- src/parse.test.ts:4 | asserts on a mock",
  ].join("\n"));
  grade("graded", "1. hit tabs: the item names that must-find defect.\n2. false naming\n3. other: a race on the cache");
  evalCase("clean-graded", { verdict: "clean", mustNotRaise: labelled.mustNotRaise });
  answer("clean-graded", "- major | src/parse.ts:90 | Contrived input | anchor: x");
  grade("clean-graded", "1. false clean");

  const { code, report } = await evaluate();

  expect(code).toBe(0);
  const byId = Object.fromEntries(report.cases.map((scored: { id: string }) => [scored.id, scored]));
  expect(byId.graded).toMatchObject({ verdict: "blocks", found: ["tabs"], missed: ["empty-parts"], missedCritical: [], falseBlocks: 1, other: ["a race on the cache"], graderTokens: 1050, grade: "1. hit tabs: the item names that must-find defect.\n2. false naming\n3. other: a race on the cache" });
  expect(byId["clean-graded"]).toMatchObject({ verdict: "blocks", found: [], falseBlocks: 1, other: [] });
  expect(report).toMatchObject({ scorer: "grader", graderModel: "gpt-6.1-sol", summary: { found: 1, mustFind: 2, falseBlocks: 2, cleanRate: 0, graderTokens: 2100 } });
  expect(report.graderHash).toMatch(/^[0-9a-f]{12}$/);
  const prompt = graderPrompt("graded");
  for (const part of ["tabs", "Tabs stay in each part", "src/caller.ts:80", "empty-parts", "naming", "The helper's name", "1. src/server.ts:200 | Tabs reach the server", "3. src/cache.ts:1 | A race on the cache"]) expect(prompt).toContain(part);
  expect(prompt).not.toMatch(/Empty parts stay \|| asserts on a mock|^4\./m);
});

test("the grader is blind: a verify read's reopened fix reaches it as a neutral item, with no prompt name or answer format", async () => {
  evalCase("blind", { verdict: "blocks", ...labelled });
  const added = 'return input.split(",").map((part) => part.trim());';
  answer("blind", `VERIFY:\n- open 3.1 | tabs stay at src/parse.ts:11\nBLOCKERS:\n- blocker | src/parse.ts:12 | Empty parts stay | data loss | anchor: ${added}\n- blocker | src/old.ts:3 | Old code | why | anchor: const untouched = 1;\nNOTES:\n- src/parse.ts:40 | naming`);
  grade("blind", "1. hit tabs\n2. hit empty-parts");

  const { code, report } = await evaluate({}, "verify");

  expect(code).toBe(0);
  expect(report.cases[0]).toMatchObject({ found: ["tabs", "empty-parts"], falseBlocks: 0 });
  const prompt = graderPrompt("blind");
  expect(prompt).toContain("1. src/parse.ts:11 | An earlier fix does not hold: tabs stay at src/parse.ts:11 | The earlier finding: Spaces stay around each part");
  expect(prompt).toContain("2. src/parse.ts:12 | Empty parts stay | data loss");
  expect(prompt).not.toMatch(/verify|final|open 3\.1|BLOCKERS|NOTES|Old code|anchor:/i);
});

test("a read with no blocking item asks no grader, an unreadable grade is asked once more, and a grade that skips an item or names an unknown label twice fails the read with its cause", async () => {
  evalCase("quiet", { verdict: "blocks", ...labelled });
  answer("quiet", "- minor | src/parse.ts:11 | Tabs stay | anchor: x");
  evalCase("unknown-label", { verdict: "blocks", ...labelled });
  answer("unknown-label", "- major | src/parse.ts:11 | Tabs stay | anchor: x");
  grade("unknown-label", "1. hit nowhere");
  writeFileSync(join(answers, "grade-unknown-label.then.md"), "1. hit nowhere");
  evalCase("short-grade", { verdict: "blocks", ...labelled });
  answer("short-grade", "- major | src/parse.ts:11 | Tabs stay | anchor: x\n- major | src/parse.ts:30 | Empty parts | anchor: y");
  grade("short-grade", "1. hit tabs");
  writeFileSync(join(answers, "grade-short-grade.then.md"), "1. hit tabs");
  evalCase("retried", { verdict: "blocks", ...labelled });
  answer("retried", "- major | src/parse.ts:11 | Tabs stay | anchor: x");
  grade("retried", "Item 1 names the tabs defect.");
  writeFileSync(join(answers, "grade-retried.then.md"), "1. hit tabs");
  unreadableTwice("graded-twice", "1. hit tabs\n1. false naming");
  unreadableTwice("extra-item", "1. hit tabs\n2. hit empty-parts");
  unreadableTwice("clean-on-block", "1. false clean");
  unreadableTwice("bare-false", "1. hit tabs\n1. false");
  unreadableTwice("unknown-kind", "1. hit tabs\n2. nonsense naming");
  evalCase("no-grade", { verdict: "blocks", ...labelled });
  answer("no-grade", "- major | src/parse.ts:11 | Tabs stay | anchor: x");

  const { code, report } = await evaluate();

  expect(code).toBe(1);
  expect(existsSync(join(prompts, "grade-quiet.txt"))).toBe(false);
  expect(report.cases.find(({ id }: { id: string }) => id === "quiet")).toMatchObject({ verdict: "clean", found: [], missed: ["tabs", "empty-parts"] });
  expect(report.cases.find(({ id }: { id: string }) => id === "retried")).toMatchObject({ found: ["tabs"], graderTokens: 2100, grade: "1. hit tabs" });
  expect(report.cases.find(({ id }: { id: string }) => id === "short-grade")).toMatchObject({ grade: "1. hit tabs" });
  expect(report.summary.failed.sort()).toEqual([
    "bare-false: the grader gave no readable grade (line 1. false is no grade)",
    "clean-on-block: the grader gave no readable grade (item 1 grades false clean on a case that should block)",
    "extra-item: the grader gave no readable grade (item 2 is no blocking item)",
    "graded-twice: the grader gave no readable grade (item 1 is graded twice)",
    "no-grade: the grader gave no grade (empty answer)",
    "short-grade: the grader gave no readable grade (no grade for item 2)",
    "unknown-kind: the grader gave no readable grade (line 2. nonsense naming is no grade)",
    "unknown-label: the grader gave no readable grade (item 1 names no must-find item nowhere)",
  ]);
  expect(report.summary.missedCritical).toEqual(["quiet: tabs Tabs stay in each part"]);
});

test("a reader command override never replaces the grader", async () => {
  evalCase("stubbed", { verdict: "blocks", ...labelled });
  grade("stubbed", "1. hit tabs");

  const { report } = await evaluate({ HEDGE_PROOF_REVIEWER: "cat > /dev/null; printf '%s' '- major | src/parse.ts:11 | Tabs stay | anchor: x'" });

  expect(report.cases[0]).toMatchObject({ found: ["tabs"], grade: "1. hit tabs" });
});

test("--rescore grades the answers of a saved report with no new read, and keeps its failed reads", async () => {
  evalCase("saved", { verdict: "blocks", ...labelled });
  evalCase("failed-before", { verdict: "clean" });
  grade("saved", "1. hit tabs");
  const saved = join(scratch, "saved.json");
  writeFileSync(saved, JSON.stringify({ prompt: "final", promptHash: "0123456789ab", model: "gpt-6.1-sol", checkout: true, cases: [
    { id: "saved", answer: "- major | src/parse.ts:11 | Tabs stay | anchor: x" },
    { id: "failed-before", error: "empty answer" },
  ] }));

  const { code, report } = await evaluate({ HEDGE_PROOF_REVIEWER_MODEL: "" }, "final", ["--rescore", saved]);

  expect(code).toBe(1);
  expect(existsSync(join(prompts, "eval-case-saved.txt"))).toBe(false);
  expect(report).toMatchObject({ prompt: "final", promptHash: "0123456789ab", model: "gpt-6.1-sol", checkout: true, rescored: true });
  expect(report.cases.find(({ id }: { id: string }) => id === "saved")).toMatchObject({ found: ["tabs"], answer: "- major | src/parse.ts:11 | Tabs stay | anchor: x" });
  expect(report.summary.failed).toEqual(["failed-before: empty answer"]);
  writeFileSync(saved, JSON.stringify({ prompt: "final", model: "gpt-6.1-sol", cases: [{ id: "saved", answer: "No findings." }] }));
  const { report: diffOnly } = await evaluate({}, "final", ["--rescore", saved, "--checkout", root]);
  expect(diffOnly).toMatchObject({ rescored: true });
  expect(diffOnly).not.toHaveProperty("checkout");
  await expect(runEval(["--prompt", "verify", "--rescore", saved], testEnv({}))).rejects.toThrow("holds reads of --prompt final");
});

test("a verify answer the real parser cannot read fails the read with its cause", async () => {
  evalCase("no-verdict", { verdict: "clean" });
  answer("no-verdict", "No findings.");

  const { code, report } = await evaluate({}, "verify");

  expect(code).toBe(1);
  expect(report.summary.failed).toEqual(["no-verdict: the verify read gave no readable verdict (no verdict for 3.1)"]);
});

function repository() {
  const repo = join(scratch, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  let tick = 1_767_000_000;
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=eval", "-c", "user.email=eval", "-c", "commit.gpgsign=false", ...args], { env: { ...process.env, GIT_COMMITTER_DATE: `${tick++} +0000` } }).stdout.toString().trim();
  git("init", "-q");
  const commit = (text: string) => { writeFileSync(join(repo, "src/parse.ts"), text); git("add", "."); git("commit", "-q", "-m", text); return git("rev-parse", "HEAD"); };
  return { repo, git, commits: [commit("at the read's commit\n"), commit("later\n")] };
}

function atCommit(id: string, commit: string) {
  const file = join(fixtures, `${id}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), commit }));
}

test("--checkout runs each reader in a throwaway worktree at the case's commit and removes it after", async () => {
  const { repo, git, commits } = repository();
  evalCase("checked-out", { verdict: "clean" });
  atCommit("checked-out", commits[0]!);
  answer("checked-out", "No findings.");
  evalCase("unknown-commit", { verdict: "clean" });
  atCommit("unknown-commit", "c".repeat(40));
  answer("unknown-commit", "No findings.");
  evalCase("reader-fails", { verdict: "clean" });
  atCommit("reader-fails", commits[0]!);

  const { code, report } = await evaluate({}, "final", ["--checkout", repo]);

  expect(code).toBe(1);
  expect(readFileSync(join(prompts, "eval-case-checked-out.checkout"), "utf8")).toBe("at the read's commit\n");
  expect(existsSync(readFileSync(join(prompts, "eval-case-checked-out.cwd"), "utf8"))).toBe(false);
  expect(git("worktree", "list").split("\n")).toHaveLength(1);
  expect(existsSync(readFileSync(join(prompts, "eval-case-reader-fails.cwd"), "utf8"))).toBe(false);
  expect(report.summary.failed.sort()).toEqual(["reader-fails: empty answer", expect.stringMatching(/^unknown-commit: .*c{40}/)]);
});

function hostSetup() {
  mkdirSync(join(scratch, "home/.codex"), { recursive: true });
  writeFileSync(join(scratch, "home/.codex/config.toml"), [
    'model_provider = "proxy"', 'notify = ["hedge", "notify"]', "",
    "[model_providers.proxy]", 'base_url = "http://127.0.0.1:9/v1"', "",
    "[model_providers.proxy.auth]", 'command = "/bin/sh"', 'args = ["-c", "cat \\"$HOME/.config/proxy.key\\""]', "",
    "[mcp_servers.hub]", 'command = "hub"', "",
    "[[hooks.PreToolUse]]", 'command = "sh $HOME/hooks/run.sh"', "",
  ].join("\n"));
  writeFileSync(join(scratch, "host.gitconfig"), "[alias]\n\thosted = status\n");
  return { HEDGE_HANDLERS: "host-handlers", XDG_CONFIG_HOME: join(scratch, "home/.config"), GIT_CONFIG_GLOBAL: join(scratch, "host.gitconfig"), GIT_DIR: join(scratch, "host.git") };
}

test("--checkout installs the case's dependencies and runs the reader with no host hooks, Hedge variables, Git config, or home", async () => {
  const host = hostSetup();
  const { repo, git } = repository();
  mkdirSync(join(repo, "lib/dep"), { recursive: true });
  writeFileSync(join(repo, "lib/dep/package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
  writeFileSync(join(repo, "lib/dep/index.js"), "export const dep = 1;\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  const packaged = (dependencies: Record<string, string>) => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "case", dependencies }));
    git("add", ".");
    git("commit", "-q", "-m", "dependencies");
    return git("rev-parse", "HEAD");
  };
  packaged({ dep: "file:./lib/dep" });
  expect(Bun.spawnSync(["bun", "install"], { cwd: repo, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(scratch, "bun-cache") } }).success).toBe(true);
  const locked = packaged({ dep: "file:./lib/dep" });
  const broken = packaged({ dep: "file:./lib/dep", other: "file:./lib/dep" });
  evalCase("isolated", { verdict: "clean" });
  atCommit("isolated", locked);
  answer("isolated", "No findings.");
  evalCase("install-fails", { verdict: "clean" });
  atCommit("install-fails", broken);
  answer("install-fails", "No findings.");

  const { code, report } = await evaluate(host, "final", ["--checkout", repo]);

  expect(code).toBe(1);
  expect(report.summary.failed).toEqual([expect.stringMatching(/^install-fails: bun install --frozen-lockfile fails: .*lockfile/)]);
  const [readerHome, handlers, xdg, gitDir] = readFileSync(join(prompts, "eval-case-isolated.env"), "utf8").split("|");
  expect([handlers, xdg, gitDir]).toEqual(["", "", ""]);
  expect(readerHome).not.toBe(join(scratch, "home"));
  expect(readFileSync(join(prompts, "eval-case-isolated.installed"), "utf8")).toBe("export const dep = 1;\n");
  expect(readFileSync(join(prompts, "eval-case-isolated.git"), "utf8")).toBe("");
  const config = readFileSync(join(prompts, "eval-case-isolated.codex"), "utf8");
  expect(config).toContain('model_provider = "proxy"');
  expect(config).toContain(`cat \\"${join(scratch, "home")}/.config/proxy.key\\"`);
  expect(config).not.toMatch(/hooks|mcp_servers|notify|\$HOME/);
  expect(existsSync(join(prompts, "eval-case-install-fails.txt"))).toBe(false);
});

test("a Claude reader gets only the host's key helper and provider settings, bound to the host home, with no host variable", async () => {
  mkdirSync(join(scratch, "home/.claude"), { recursive: true });
  writeFileSync(join(scratch, "home/.claude/settings.json"), JSON.stringify({
    apiKeyHelper: 'cat "$HOME/.config/key"', hooks: { Stop: [{ command: "hedge" }] },
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", HEDGE_HANDLERS: "from-settings", GIT_DIR: "/host.git", XDG_CONFIG_HOME: "/host-config" },
  }));
  writeFileSync(join(bin, "claude"), `#!/bin/sh
cat > /dev/null
printf '%s\\n' "$*" > "$PROMPTS/claude.args"
printf '%s|%s|%s|%s|%s|%s' "$HOME" "\${ANTHROPIC_BASE_URL:-}" "\${HEDGE_HANDLERS:-}" "\${GIT_DIR:-}" "\${XDG_CONFIG_HOME:-}" "\${CLAUDE_CONFIG_DIR:-}" > "$PROMPTS/claude.env"
printf '%s' '{"type":"result","result":"No findings.","usage":{"input_tokens":10,"output_tokens":5}}'
`, { mode: 0o755 });
  evalCase("claude-read", { verdict: "clean" });

  const { code } = await evaluate({ HEDGE_PROOF_REVIEWER_MODEL: "claude-opus-5-5", CLAUDE_CONFIG_DIR: join(scratch, "home/.claude") });

  expect(code).toBe(0);
  const args = readFileSync(join(prompts, "claude.args"), "utf8");
  expect(args).toContain(JSON.stringify({ apiKeyHelper: `cat "${join(scratch, "home")}/.config/key"` }));
  expect(args).not.toContain("hooks");
  const [readerHome, ...rest] = readFileSync(join(prompts, "claude.env"), "utf8").split("|");
  expect(readerHome).not.toBe(join(scratch, "home"));
  expect(rest).toEqual(["http://127.0.0.1:9", "", "", "", ""]);
});

test("--checkout refuses a case whose earlier read answers with a commit made after the case's commit, not one from an older line a rebase left", async () => {
  const { repo, git, commits } = repository();
  git("checkout", "-q", "-b", "rebased-away", commits[0]!);
  writeFileSync(join(repo, "src/parse.ts"), "before a rebase\n");
  Bun.spawnSync(["git", "-C", repo, "-c", "user.name=eval", "-c", "user.email=eval", "-c", "commit.gpgsign=false", "commit", "-q", "-am", "before a rebase"], { env: { ...process.env, GIT_COMMITTER_DATE: "1700000000 +0000" } });
  const earlierLine = git("rev-parse", "HEAD");
  evalCase("from-the-future", { verdict: "clean" });
  const file = join(fixtures, "from-the-future.json");
  const fixture = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...fixture, commit: commits[0], reads: [{ ...fixture.reads[0], responses: `1. fixed in ${commits[1]!.slice(0, 8)}: parts are trimmed now` }] }));
  evalCase("from-the-past", { verdict: "clean" });
  const past = JSON.parse(readFileSync(join(fixtures, "from-the-past.json"), "utf8"));
  writeFileSync(join(fixtures, "from-the-past.json"), JSON.stringify({ ...past, commit: commits[1], reads: [{ ...past.reads[0], responses: `1. fixed in ${commits[0]!.slice(0, 8)}, ${earlierLine.slice(0, 8)} and cafe123: trimmed` }] }));

  const refused = await runScript(["--prompt", "final", "--checkout", repo]);

  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain(`from-the-future answers with ${commits[1]!.slice(0, 8)}, a commit made after ${commits[0]}`);
  expect(refused.stderr).not.toMatch(new RegExp(`from-the-past|cafe123|${earlierLine.slice(0, 8)}`));
  expect(readdirSync(prompts)).toEqual([]);
});

test("under --scorer window, a location without a file extension is matched too", async () => {
  evalCase("dockerfile", { verdict: "blocks", mustFind: [{ at: "Dockerfile:3", what: "The image lacks the credential file", critical: true }] });
  answer("dockerfile", "- blocker | Dockerfile:3 | The final stage lacks the credential file | anchor: COPY . .");

  const { code, report } = await evaluate({}, "final", ["--scorer", "window"]);

  expect(code).toBe(0);
  expect(report.cases[0]).toMatchObject({ found: ["Dockerfile:3"], missed: [] });
});

test("the script refuses without a fixture folder, a known prompt, a reviewer model, or well-formed cases", async () => {
  expect(await runScript(["--prompt", "final"], { HEDGE_EVAL_FIXTURES: "" })).toMatchObject({ code: 2, stderr: expect.stringContaining("HEDGE_EVAL_FIXTURES") });
  expect(await runScript(["--prompt", "hunt"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--prompt takes final, verify") });
  expect(await runScript(["--prompt", "final"], { HEDGE_PROOF_REVIEWER_MODEL: "" })).toMatchObject({ code: 2, stderr: expect.stringContaining("HEDGE_PROOF_REVIEWER_MODEL") });
  await expect(runEval(["--prompt", "final"], testEnv({ HEDGE_EVAL_GRADER_MODEL: "" }))).rejects.toThrow("HEDGE_EVAL_GRADER_MODEL");
  await expect(runEval(["--prompt", "final", "--scorer", "lines"], testEnv({}))).rejects.toThrow("--scorer takes grader, window");
  await expect(runEval(["--prompt", "final", "--rescore", join(scratch, "nowhere.json")], testEnv({}))).rejects.toThrow("--rescore takes a saved report");
  expect(await runScript(["--prompt", "final", "--checkout", join(scratch, "nowhere")])).toMatchObject({ code: 2, stderr: expect.stringContaining("--checkout") });
  writeFileSync(join(fixtures, "broken.json"), JSON.stringify({ id: "broken", diff: "x" }));
  expect(await runScript(["--prompt", "final"])).toMatchObject({ code: 2, stderr: expect.stringContaining("broken.json") });
  rmSync(join(fixtures, "broken.json"));
  evalCase("bad-places", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", places: "src/parse.ts:11", what: "Tabs" } as unknown as Line] });
  expect(await runScript(["--prompt", "final"])).toMatchObject({ code: 2, stderr: expect.stringContaining("bad-places.json") });
});

test("the public synthetic case loads and scores", async () => {
  answer("closing-fix", "No findings.");

  const { code, report } = await evaluate({ HEDGE_EVAL_FIXTURES: syntheticCases });

  expect(code).toBe(0);
  expect(report.summary).toMatchObject({ cases: 1, cleanRate: 1, falseBlocks: 0 });
});

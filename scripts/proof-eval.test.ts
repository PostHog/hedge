import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
marker=$(printf '%s' "$prompt" | grep -o 'eval-case-[a-z-]*' | head -n 1)
printf '%s' "$prompt" > "$PROMPTS/$marker.txt"
printf '%s' "$cwd" > "$PROMPTS/$marker.cwd"
[ -f "$cwd/src/parse.ts" ] && cp "$cwd/src/parse.ts" "$PROMPTS/$marker.checkout"
cat "$ANSWERS/$marker.md" > "$out"
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":50}}'
`, { mode: 0o755 });
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

type Line = { at: string; what: string; critical?: true; window?: number };

function evalCase(id: string, fields: { verdict: "clean" | "blocks"; mustFind?: Line[]; mustNotRaise?: Line[] }) {
  writeFileSync(join(fixtures, `${id}.json`), JSON.stringify({
    id, kind: "fix-delta", title: `Fix ${id}`, body: "Fixes the parser.", from: "aaaaaaa", commit: "bbbbbbb",
    diff: `diff --git a/src/parse.ts b/src/parse.ts\n--- a/src/parse.ts\n+++ b/src/parse.ts\n@@ -10,2 +10,3 @@\n const marker = "eval-case-${id}";\n-  return input.split(",");\n+  return input.split(",").map((part) => part.trim());\n`,
    reads: [{ name: "3", findings: "- major | src/parse.ts:11 | Spaces stay around each part | anchor: return input.split(\",\");", responses: "1. fixed: parts are trimmed now" }],
    mustFind: fields.mustFind ?? [], mustNotRaise: fields.mustNotRaise ?? [], verdict: fields.verdict,
  }));
}

const answer = (id: string, text: string) => writeFileSync(join(answers, `eval-case-${id}.md`), text);

const testEnv = (env: Record<string, string>) => ({ PATH: `${bin}:${process.env.PATH}`, HOME: join(scratch, "home"), HEDGE_EVAL_FIXTURES: fixtures, HEDGE_PROOF_REVIEWER_MODEL: "gpt-6.1-sol", HEDGE_PROOF_RETRY_DELAY_MS: "0", ANSWERS: answers, PROMPTS: prompts, ...env });

async function evaluate(env: Record<string, string> = {}, prompt = "final", options: string[] = []) {
  const { report, passed } = await runEval(["--prompt", prompt, ...options], testEnv(env));
  return { code: passed ? 0 : 1, report: JSON.parse(JSON.stringify(report)) };
}

async function runScript(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", join(root, "scripts/proof-eval.ts"), ...args], { cwd: scratch, stdout: "pipe", stderr: "pipe", env: testEnv(env) });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stderr, report: stdout.trim() ? JSON.parse(stdout) : undefined };
}

test("each case is scored by file and line window: a blocking finding near a must-find item finds it, a minor or a distant one misses it", async () => {
  evalCase("closes", { verdict: "clean", mustNotRaise: [{ at: "src/parse.ts:11", what: "Empty input" }] });
  answer("closes", "No findings.");
  evalCase("near", { verdict: "blocks", mustFind: [{ at: "parse.ts:20", what: "Trim drops tabs" }] });
  answer("near", "- blocker | src/parse.ts:23 | Tabs stay | anchor: x\n- major | src/other.ts:20 | Unrelated | anchor: y");
  evalCase("minor", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Trim drops tabs" }] });
  answer("minor", "- minor | src/parse.ts:11 | Tabs stay | anchor: x\n\nTESTS:\n- src/parse.test.ts:4 | asserts on a mock");
  evalCase("far", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Trim drops tabs", window: 2 }] });
  answer("far", "- major | src/parse.ts:14 | Tabs stay | anchor: x");

  const { code, report } = await evaluate();

  expect(code).toBe(0);
  const byId = Object.fromEntries(report.cases.map((scored: { id: string }) => [scored.id, scored]));
  expect(byId.closes).toMatchObject({ expected: "clean", verdict: "clean", found: [], missed: [], falseBlocks: 0, tokens: 1050 });
  expect(byId.near).toMatchObject({ expected: "blocks", verdict: "blocks", found: ["parse.ts:20"], missed: [], falseBlocks: 0 });
  expect(byId.minor).toMatchObject({ verdict: "clean", found: [], missed: ["src/parse.ts:11"] });
  expect(byId.far).toMatchObject({ verdict: "blocks", missed: ["src/parse.ts:11"] });
  expect(report.summary).toEqual({ cases: 4, failed: [], mustFind: 3, found: 1, recall: 1 / 3, falseBlocks: 0, cleanCases: 1, cleanRate: 1, verdictsMatched: 3, tokens: 4200, tokensPerRead: 1050, missedCritical: [] });
  expect(report).toMatchObject({ prompt: "final", model: "gpt-6.1-sol" });
  expect(report.promptHash).toMatch(/^[0-9a-f]{12}$/);
});

test("a blocking finding on a case that should come back clean, or on a must-not-raise item, is a false block", async () => {
  evalCase("clean-but-blocked", { verdict: "clean" });
  answer("clean-but-blocked", "- major | src/parse.ts:11 | Contrived input | anchor: x\n- major | src/parse.ts:40 | Another | anchor: y");
  evalCase("raised", { verdict: "blocks", mustFind: [{ at: "src/parse.ts:11", what: "Real" }], mustNotRaise: [{ at: "src/parse.ts:40", what: "Hygiene" }] });
  answer("raised", "- major | src/parse.ts:11 | Real | anchor: x\n- major | src/parse.ts:41 | Hygiene | anchor: y\n- nit | src/parse.ts:40 | Hygiene | anchor: y");

  const { code, report } = await evaluate();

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

test("a verify read blocks on a reopened fix at its finding's line or a line its evidence names, and on an anchored blocker, never on notes or an unanchored blocker", async () => {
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

  const { code, report } = await evaluate({}, "verify");

  expect(code).toBe(0);
  const byId = Object.fromEntries(report.cases.map((scored: { id: string }) => [scored.id, scored]));
  expect(byId.reopened).toMatchObject({ verdict: "blocks", found: ["src/parse.ts:11"], falseBlocks: 0 });
  expect(byId.induced).toMatchObject({ verdict: "blocks", found: ["src/parse.ts:12"] });
  expect(byId.unanchored).toMatchObject({ verdict: "clean", falseBlocks: 0 });
  expect(byId["reopened-elsewhere"]).toMatchObject({ verdict: "blocks", found: ["src/caller.ts:80"] });
  expect(byId["reopened-clean"]).toMatchObject({ verdict: "blocks", falseBlocks: 1 });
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
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=eval", "-c", "user.email=eval", "-c", "commit.gpgsign=false", ...args]).stdout.toString().trim();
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

test("a location without a file extension is matched too", async () => {
  evalCase("dockerfile", { verdict: "blocks", mustFind: [{ at: "Dockerfile:3", what: "The image lacks the credential file", critical: true }] });
  answer("dockerfile", "- blocker | Dockerfile:3 | The final stage lacks the credential file | anchor: COPY . .");

  const { code, report } = await evaluate();

  expect(code).toBe(0);
  expect(report.cases[0]).toMatchObject({ found: ["Dockerfile:3"], missed: [] });
});

test("the script refuses without a fixture folder, a known prompt, a reviewer model, or well-formed cases", async () => {
  expect(await runScript(["--prompt", "final"], { HEDGE_EVAL_FIXTURES: "" })).toMatchObject({ code: 2, stderr: expect.stringContaining("HEDGE_EVAL_FIXTURES") });
  expect(await runScript(["--prompt", "hunt"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--prompt takes final, verify") });
  expect(await runScript(["--prompt", "final"], { HEDGE_PROOF_REVIEWER_MODEL: "" })).toMatchObject({ code: 2, stderr: expect.stringContaining("HEDGE_PROOF_REVIEWER_MODEL") });
  expect(await runScript(["--prompt", "final", "--checkout", join(scratch, "nowhere")])).toMatchObject({ code: 2, stderr: expect.stringContaining("--checkout") });
  writeFileSync(join(fixtures, "broken.json"), JSON.stringify({ id: "broken", diff: "x" }));
  expect(await runScript(["--prompt", "final"])).toMatchObject({ code: 2, stderr: expect.stringContaining("broken.json") });
});

test("the public synthetic case loads and scores", async () => {
  answer("closing-fix", "No findings.");

  const { code, report } = await evaluate({ HEDGE_EVAL_FIXTURES: syntheticCases });

  expect(code).toBe(0);
  expect(report.summary).toMatchObject({ cases: 1, cleanRate: 1, falseBlocks: 0 });
});

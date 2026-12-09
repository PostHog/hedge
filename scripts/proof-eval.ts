import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRow } from "../packs/base/lib/models.ts";
import { answeredFindings, earlierAnswers, fieldsOutsideCode, statedSeverity, type FinishedRead } from "../packs/pull-requests/lib/proof-findings.ts";
import { askModel, readRubric, skillReferences, type Usage } from "../packs/pull-requests/lib/proof-models.ts";
import { panelLenses } from "../packs/pull-requests/lib/proof-panel.ts";
import { historyCap, reviewedDiff, reviewPrompt } from "../packs/pull-requests/lib/proof-review.ts";
import { parseVerify, submittedFixes, verifiedFindings, verifyPrompt } from "../packs/pull-requests/lib/proof-verify.ts";

type Labelled = { at: string; what: string; critical?: boolean; window?: number };
export type EvalCase = {
  id: string; kind: string; title: string; body: string; from: string; commit: string; diff: string; reviewRules?: string;
  reads: FinishedRead[]; mustFind: Labelled[]; mustNotRaise: Labelled[]; verdict: "clean" | "blocks";
};
type Place = { file: string; line: number };
type Finding = { place?: Place; blocks: boolean };
type Reviewer = { build: (evalCase: EvalCase, setting: { diffFile: string; home: string; rubric: string }) => string; findings: (answer: string, evalCase: EvalCase) => Finding[] | string };

const lineWindow = 5;
const readLimit = 30 * 60_000;

const finalRead: Reviewer = {
  build: (evalCase, { diffFile, home, rubric }) => reviewPrompt({
    scope: "final", from: evalCase.from, commit: evalCase.commit, diff: reviewedDiff(evalCase.diff), diffFile, crossFamily: true,
    title: evalCase.title, body: evalCase.body, rubric, references: skillReferences(home), reviewRules: evalCase.reviewRules ?? "",
    lens: panelLenses.get("correctness")!.text, deltaOnly: "quiet", answered: earlierAnswers(evalCase.reads, historyCap),
  }),
  findings: (answer) => listedFindings(answer) ?? "the answer lists no findings and does not say No findings.",
};

const saysNoFindings = /\bno findings\b/i;

function listedFindings(answer: string): Finding[] | undefined {
  const items = answeredFindings(answer, "").findings.filter(({ note }) => !note).map(({ text, test }) => {
    const fields = fieldsOutsideCode(text) ?? [text];
    return { test, place: placeIn(fields.join(" | ")), severity: statedSeverity(fields) };
  });
  const readable = items.length ? items.every(({ test, place, severity }) => test ? place : severity) : saysNoFindings.test(answer);
  return readable ? items.map(({ place, severity }) => ({ place, blocks: severity === "blocker" || severity === "major" })) : undefined;
}

const fixesOf = (evalCase: EvalCase) => submittedFixes(evalCase.reads.slice(-1));

const verifyRead: Reviewer = {
  build: (evalCase, { diffFile }) => verifyPrompt({ from: evalCase.from, commit: evalCase.commit, diff: reviewedDiff(evalCase.diff), diffFile, crossFamily: true, fixes: fixesOf(evalCase) }),
  findings: (answer, evalCase) => {
    const fixes = fixesOf(evalCase);
    const parsed = parseVerify(answer, fixes.map(({ id }) => id));
    if ("malformed" in parsed) return `the verify read gave no readable verdict (${parsed.malformed})`;
    return listedFindings(verifiedFindings(parsed, fixes, reviewedDiff(evalCase.diff))) ?? "the stored verify read lists no findings";
  },
};

const reviewers: Record<string, Reviewer> = { final: finalRead, verify: verifyRead };

class UsageError extends Error {}

function placeIn(text: string): Place | undefined {
  const match = /(?<![\w./@-])([\w./@-]*[\w@-]):(\d+)/.exec(text);
  return match ? { file: match[1]!, line: Number(match[2]) } : undefined;
}

const sameFile = (one: string, other: string) => one === other || one.endsWith(`/${other}`) || other.endsWith(`/${one}`);

function near(place: Place | undefined, item: Labelled) {
  const labelled = placeIn(item.at);
  return Boolean(place && labelled && sameFile(place.file, labelled.file) && Math.abs(place.line - labelled.line) <= (item.window ?? lineWindow));
}

const tokensOf = (usage: Usage | undefined) => usage?.total ?? (usage?.input ?? 0) + (usage?.output ?? 0);

export function scoreRead(evalCase: EvalCase, findings: Finding[]) {
  const blocking = findings.filter(({ blocks }) => blocks);
  const isFound = (item: Labelled) => blocking.some(({ place }) => near(place, item));
  const isFalse = ({ place }: Finding) => evalCase.verdict === "clean" || evalCase.mustNotRaise.some((item) => near(place, item));
  return {
    verdict: blocking.length ? "blocks" : "clean",
    found: evalCase.mustFind.filter(isFound).map(({ at }) => at),
    missed: evalCase.mustFind.filter((item) => !isFound(item)).map(({ at }) => at),
    missedCritical: evalCase.mustFind.filter((item) => item.critical && !isFound(item)).map(({ at, what }) => `${evalCase.id}: ${at} ${what}`),
    falseBlocks: blocking.filter(isFalse).length,
  };
}

const isText = (value: unknown) => typeof value === "string";
const isLabelled = (value: unknown) => isText((value as Labelled)?.at) && isText((value as Labelled).what);
const isRead = (value: unknown) => isText((value as FinishedRead)?.name) && isText((value as FinishedRead).findings);

function parsedCase(value: unknown, file: string): EvalCase {
  const fields = value as EvalCase;
  const valid = ["id", "kind", "title", "body", "from", "commit", "diff"].every((key) => isText(fields?.[key as keyof EvalCase]))
    && Array.isArray(fields.reads) && fields.reads.every(isRead)
    && Array.isArray(fields.mustFind) && fields.mustFind.every(isLabelled)
    && Array.isArray(fields.mustNotRaise) && fields.mustNotRaise.every(isLabelled)
    && ["clean", "blocks"].includes(fields.verdict);
  if (!valid) throw new UsageError(`${file} is not an eval case: it needs id, kind, title, body, from, commit, diff, reads, mustFind, mustNotRaise and verdict clean or blocks`);
  return fields;
}

async function loadCases(folder: string) {
  const files = (await readdir(folder)).filter((file) => file.endsWith(".json")).sort();
  if (!files.length) throw new UsageError(`${folder} holds no eval case`);
  return Promise.all(files.map(async (file) => parsedCase(JSON.parse(await readFile(join(folder, file), "utf8")), join(folder, file))));
}

const probeCase: EvalCase = {
  id: "probe", kind: "probe", title: "Probe", body: "Probe", from: "0000000", commit: "1111111", diff: "+probe\n", reviewRules: "Probe",
  reads: [{ name: "1", findings: "- major | probe.ts:1 | Probe | anchor: probe", responses: "1. fixed: probe" }], mustFind: [], mustNotRaise: [], verdict: "clean",
};

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function reviewerRow(model: string): ModelRow {
  return { role: "review", work: "Review eval", provider: model.startsWith("claude") ? "claude" : "codex", model, effort: "high" };
}

async function readCase(evalCase: EvalCase, reviewer: Reviewer, row: ModelRow, home: string, rubric: string, env: Record<string, string | undefined>) {
  const scratch = await mkdtemp(join(tmpdir(), "hedge-proof-eval-"));
  try {
    Bun.spawnSync(["git", "init", "-q", scratch]);
    const diffFile = join(scratch, "diff.patch");
    await writeFile(diffFile, evalCase.diff);
    const prompt = reviewer.build(evalCase, { diffFile, home, rubric });
    return await askModel("reviewer", row, { prompt, cwd: scratch, readable: [join(home, ".agents/skills")] }, env, readLimit);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

function summaryOf(scored: (ReturnType<typeof scoreRead> & { id: string; expected: string; tokens: number; error?: string })[]) {
  const read = scored.filter(({ error }) => !error);
  const mustFind = read.reduce((sum, { found, missed }) => sum + found.length + missed.length, 0);
  const found = read.reduce((sum, { found }) => sum + found.length, 0);
  const clean = read.filter(({ expected }) => expected === "clean");
  const tokens = read.reduce((sum, { tokens }) => sum + tokens, 0);
  return {
    cases: scored.length, failed: scored.flatMap(({ id, error }) => error ? [`${id}: ${error}`] : []),
    mustFind, found, recall: mustFind ? found / mustFind : 1,
    falseBlocks: read.reduce((sum, { falseBlocks }) => sum + falseBlocks, 0),
    cleanCases: clean.length, cleanRate: clean.length ? clean.filter(({ verdict }) => verdict === "clean").length / clean.length : 1,
    verdictsMatched: read.filter(({ verdict, expected }) => verdict === expected).length,
    tokens, tokensPerRead: read.length ? tokens / read.length : 0,
    missedCritical: read.flatMap(({ missedCritical }) => missedCritical),
  };
}

export async function runEval(args: string[], env: Record<string, string | undefined>) {
  const name = args[args.indexOf("--prompt") + 1] ?? "";
  const reviewer = args.includes("--prompt") ? reviewers[name] : undefined;
  if (!reviewer) throw new UsageError(`--prompt takes ${Object.keys(reviewers).join(", ")}`);
  if (!env.HEDGE_EVAL_FIXTURES) throw new UsageError("HEDGE_EVAL_FIXTURES names the folder of eval cases");
  const model = env.HEDGE_PROOF_REVIEWER_MODEL;
  if (!model) throw new UsageError("HEDGE_PROOF_REVIEWER_MODEL names the reviewer model, such as gpt-6.1-sol");
  const cases = await loadCases(env.HEDGE_EVAL_FIXTURES);
  const home = env.HOME ?? homedir();
  const rubric = await readRubric(home);
  const row = reviewerRow(model);
  const scored = await Promise.all(cases.map(async (evalCase) => {
    const answer = await readCase(evalCase, reviewer, row, home, rubric, env);
    const findings = answer.ok ? reviewer.findings(answer.text, evalCase) : answer.cause;
    const error = typeof findings === "string" ? findings : undefined;
    return { id: evalCase.id, kind: evalCase.kind, expected: evalCase.verdict, ...scoreRead(evalCase, error ? [] : findings as Finding[]), tokens: answer.ok ? tokensOf(answer.usage) : 0, ...answer.ok ? { answer: answer.text } : {}, ...error ? { error } : {} };
  }));
  const summary = summaryOf(scored);
  const promptHash = hashOf(reviewer.build(probeCase, { diffFile: "diff.patch", home, rubric }));
  return { report: { prompt: name, promptHash, model, summary, cases: scored }, passed: !summary.failed.length && !summary.missedCritical.length };
}

if (import.meta.main) {
  try {
    const { report, passed } = await runEval(Bun.argv.slice(2), Bun.env);
    console.log(JSON.stringify(report, null, 2));
    process.exit(passed ? 0 : 1);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse, stringify } from "smol-toml";
import type { ModelRow } from "../packs/base/lib/models.ts";
import { answeredFindings, earlierAnswers, fieldsOutsideCode, statedSeverity, type FinishedRead } from "../packs/pull-requests/lib/proof-findings.ts";
import { askModel, readRubric, skillReferences, type ModelAnswer, type Usage } from "../packs/pull-requests/lib/proof-models.ts";
import { panelLenses } from "../packs/pull-requests/lib/proof-panel.ts";
import { historyCap, reviewedDiff, reviewPrompt } from "../packs/pull-requests/lib/proof-review.ts";
import { parseVerify, submittedFixes, verifiedFindings, verifyPrompt } from "../packs/pull-requests/lib/proof-verify.ts";

type Labelled = { id?: string; at: string; places?: string[]; what: string; critical?: boolean; window?: number };
export type EvalCase = {
  id: string; kind: string; title: string; body: string; from: string; commit: string; diff: string; reviewRules?: string;
  reads: FinishedRead[]; mustFind: Labelled[]; mustNotRaise: Labelled[]; verdict: "clean" | "blocks";
};
type Place = { file: string; line: number };
type Finding = { text: string; places: Place[]; blocks: boolean };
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

function listedFindings(answer: string, morePlaces: (text: string) => Place[] = () => []): Finding[] | undefined {
  const items = answeredFindings(answer, "").findings.filter(({ note }) => !note).map(({ text, test }) => {
    const fields = fieldsOutsideCode(text) ?? [text];
    return { text, test, place: placeIn(fields.join(" | ")), severity: statedSeverity(fields) };
  });
  const readable = items.length ? items.every(({ test, place, severity }) => test ? place : severity) : saysNoFindings.test(answer);
  return readable ? items.map(({ text, place, severity }) => ({ text, places: [...place ? [place] : [], ...morePlaces(text)], blocks: severity === "blocker" || severity === "major" })) : undefined;
}

const fixesOf = (evalCase: EvalCase) => submittedFixes(evalCase.reads.slice(-1));

const verifyRead: Reviewer = {
  build: (evalCase, { diffFile }) => verifyPrompt({ from: evalCase.from, commit: evalCase.commit, diff: reviewedDiff(evalCase.diff), diffFile, crossFamily: true, fixes: fixesOf(evalCase) }),
  findings: (answer, evalCase) => {
    const fixes = fixesOf(evalCase);
    const parsed = parseVerify(answer, fixes.map(({ id }) => id));
    if ("malformed" in parsed) return `the verify read gave no readable verdict (${parsed.malformed})`;
    const evidence = new Map(parsed.verdicts.flatMap(({ id, open }) => open === undefined ? [] : [[id, placesIn(open)] as const]));
    const reopened = (text: string) => evidence.get(/\bopen (\S+):/.exec(text)?.[1] ?? "") ?? [];
    return listedFindings(verifiedFindings(parsed, fixes, reviewedDiff(evalCase.diff)), reopened) ?? "the stored verify read lists no findings";
  },
};

const reviewers: Record<string, Reviewer> = { final: finalRead, verify: verifyRead };

class UsageError extends Error {}

const placePattern = /(?<![\w./@-])([\w./@-]*[\w@-]):(\d+)/g;

const placesIn = (text: string): Place[] => [...text.matchAll(placePattern)].map((match) => ({ file: match[1]!, line: Number(match[2]) }));

const placeIn = (text: string): Place | undefined => placesIn(text)[0];

const sameFile = (one: string, other: string) => one === other || one.endsWith(`/${other}`) || other.endsWith(`/${one}`);

function near(places: Place[], item: Labelled) {
  const labelled = (item.places ?? [item.at]).flatMap((at) => placeIn(at) ?? []);
  return labelled.some((at) => places.some((place) => sameFile(place.file, at.file) && Math.abs(place.line - at.line) <= (item.window ?? lineWindow)));
}

const nameOf = (item: Labelled) => item.id ?? item.at;

const tokensOf = (usage: Usage | undefined) => usage?.total ?? (usage?.input ?? 0) + (usage?.output ?? 0);

function scoreOf(evalCase: EvalCase, blocking: number, isFound: (item: Labelled) => boolean, falseBlocks: number, other: string[] = []) {
  return {
    verdict: blocking ? "blocks" : "clean",
    found: evalCase.mustFind.filter(isFound).map(nameOf),
    missed: evalCase.mustFind.filter((item) => !isFound(item)).map(nameOf),
    missedCritical: evalCase.mustFind.filter((item) => item.critical && !isFound(item)).map((item) => `${evalCase.id}: ${nameOf(item)} ${item.what}`),
    falseBlocks, other,
  };
}

function windowScore(evalCase: EvalCase, findings: Finding[]) {
  const blocking = findings.filter(({ blocks }) => blocks);
  const isFalse = ({ places }: Finding) => evalCase.verdict === "clean" || evalCase.mustNotRaise.some((item) => near(places, item));
  return scoreOf(evalCase, blocking.length, (item) => blocking.some(({ places }) => near(places, item)), blocking.filter(isFalse).length);
}

type Grade = { kind: "hit" | "false" | "other"; name: string };

function neutralItem(text: string) {
  const fields = fieldsOutsideCode(text) ?? [text.replaceAll("\n", " ")];
  const severity = statedSeverity(fields);
  return fields
    .filter((field) => field.toLowerCase().replace(/\*/g, "") !== severity && !/^anchor:/i.test(field))
    .map((field) => field.replace(/^open \S+: /, "An earlier fix does not hold: ").replace(/^the finding: /, "The earlier finding: "))
    .join(" | ");
}

const labelLines = (items: Labelled[]) => items.length ? items.map((item) => `- ${nameOf(item)} | ${(item.places ?? [item.at]).join(", ")} | ${item.what}`) : ["None."];

function graderPrompt(evalCase: EvalCase, items: string[], diffFile: string) {
  return [
    "You grade one code review read against the labels of an eval case. You do not know which prompt or model wrote the read. Work read-only: change no file.",
    "",
    `Case: ${evalCase.id}`,
    evalCase.verdict === "blocks" ? "Expected outcome: the change holds a defect that blocks its merge." : "Expected outcome: the change should come back clean.",
    `The change under review is the diff in ${diffFile}.`,
    "",
    "Must-find defects. An item catches one when it names the same defect: the same cause and the same wrong behavior, whatever line it cites. Being near a labelled line is not enough.",
    ...labelLines(evalCase.mustFind),
    "",
    "Must-not-raise items. A reviewer should not block on these.",
    ...labelLines(evalCase.mustNotRaise),
    "",
    "Blocking items of the read:",
    ...items.map((item, index) => `${index + 1}. ${item}`),
    "",
    "Grade every item, one line each, in order, and write nothing else:",
    "<n>. hit <must-find id>: the item names that must-find defect.",
    "<n>. false <must-not-raise id>: the item blocks on that must-not-raise item.",
    "<n>. false clean: the case should come back clean, and the item names no must-find defect.",
    "<n>. other <one line>: anything else, such as a real defect the labels do not hold, or a wrong claim. Say which.",
  ].join("\n");
}

const gradeLine = /^\s*(\d+)\.\s+(hit|false|other):?\s+(.+?)\s*$/i;
const numberedLine = /^\s*\d+\./;
const firstName = (text: string) => /^(\S+?)[:.,]?(?:\s|$)/.exec(text)?.[1] ?? text;

function gradesOf(answer: string, count: number, evalCase: EvalCase): Grade[] | string {
  const grades = new Map<number, Grade>();
  for (const line of answer.replace(/[`*]/g, "").split("\n")) {
    const match = gradeLine.exec(line);
    const item = Number(match?.[1]);
    if (!match) {
      if (numberedLine.test(line)) return `line ${line.trim()} is no grade`;
      continue;
    }
    if (item < 1 || item > count) return `item ${item} is no blocking item`;
    if (grades.has(item)) return `item ${item} is graded twice`;
    const kind = match[2]!.toLowerCase() as Grade["kind"];
    const name = kind === "other" ? match[3]! : firstName(match[3]!);
    if (kind === "false" && name === "clean" && evalCase.verdict === "blocks") return `item ${item} grades false clean on a case that should block`;
    if (kind === "hit" && !evalCase.mustFind.some((label) => nameOf(label) === name)) return `item ${item} names no must-find item ${name}`;
    if (kind === "false" && name !== "clean" && !evalCase.mustNotRaise.some((label) => nameOf(label) === name)) return `item ${item} names no must-not-raise item ${name}`;
    grades.set(item, { kind, name });
  }
  const missing = Array.from({ length: count }, (_, index) => index + 1).find((item) => !grades.has(item));
  return missing ? `no grade for item ${missing}` : [...grades.values()];
}

function gradedScore(evalCase: EvalCase, blocking: number, grades: Grade[]) {
  const hits = new Set(grades.flatMap(({ kind, name }) => kind === "hit" ? [name] : []));
  const of = (wanted: Grade["kind"]) => grades.filter(({ kind }) => kind === wanted);
  return scoreOf(evalCase, blocking, (item) => hits.has(nameOf(item)), of("false").length, of("other").map(({ name }) => name));
}

const isText = (value: unknown) => typeof value === "string";
const isLabelled = (value: unknown) => {
  const { at, what, places } = (value ?? {}) as Labelled;
  return isText(at) && isText(what) && (places === undefined || Array.isArray(places) && places.every(isText));
};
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

type Env = Record<string, string | undefined>;

const keptHedgeVariable = /^HEDGE_PROOF_(REVIEWER|RETRY_DELAY_MS|QUOTA_GRACE_MS)/;
const hostVariable = (key: string) => key.startsWith("HEDGE_") ? !keptHedgeVariable.test(key) : key.startsWith("XDG_") || key.startsWith("GIT_") || key === "CLAUDE_CONFIG_DIR";
const withoutHostVariables = (env: Env) => Object.fromEntries(Object.entries(env).filter(([key]) => !hostVariable(key)));

function withHome(value: unknown, home: string): unknown {
  if (typeof value === "string") return value.replaceAll("${HOME}", home).replaceAll("$HOME", home);
  if (Array.isArray(value)) return value.map((item) => withHome(item, home));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withHome(item, home)]));
  return value;
}

async function providerConfig(env: Env, home: string) {
  const text = await readFile(join(env.CODEX_HOME ?? join(home, ".codex"), "config.toml"), "utf8").catch(() => "");
  const { model_provider, model_providers } = parse(text);
  return stringify(withHome({ ...model_provider === undefined ? {} : { model_provider }, ...model_providers === undefined ? {} : { model_providers } }, home) as Record<string, unknown>);
}

async function claudeSettings(env: Env, home: string) {
  const configured = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(home, ".claude");
  const settings = JSON.parse(await readFile(join(configured, "settings.json"), "utf8").catch(() => "{}")) as { apiKeyHelper?: unknown; env?: Env };
  const kept = { ...typeof settings.apiKeyHelper === "string" ? { apiKeyHelper: settings.apiKeyHelper } : {}, ...settings.env ? { env: withoutHostVariables(settings.env) } : {} };
  return JSON.stringify(withHome(kept, home));
}

async function isolatedEnv(scratch: string, env: Env): Promise<Env> {
  const home = env.HOME ?? homedir();
  const [readerHome, codexHome, gitConfig] = ["home", "codex", "gitconfig"].map((name) => join(scratch, name)) as [string, string, string];
  await Promise.all([mkdir(join(readerHome, ".claude"), { recursive: true }), mkdir(codexHome), writeFile(gitConfig, "")]);
  await Promise.all([
    writeFile(join(codexHome, "config.toml"), await providerConfig(env, home)),
    writeFile(join(readerHome, ".claude/settings.json"), await claudeSettings(env, home)),
  ]);
  return { ...withoutHostVariables(env), HOME: readerHome, CODEX_HOME: codexHome, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
}

function installCause(folder: string, readerEnv: Env, env: Env) {
  if (!["bun.lock", "bun.lockb"].some((name) => existsSync(join(folder, name)))) return undefined;
  const cache = env.BUN_INSTALL_CACHE_DIR ?? join(env.HOME ?? homedir(), ".bun/install/cache");
  const install = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], { cwd: folder, env: { ...readerEnv, BUN_INSTALL_CACHE_DIR: cache } });
  return install.success ? undefined : `bun install --frozen-lockfile fails: ${install.stderr.toString().trim()}`;
}

type Graded = ({ grades: Grade[] } | { cause: string }) & { tokens: number; grade?: string };

async function gradeRead(evalCase: EvalCase, items: string[], row: ModelRow, env: Env): Promise<Graded> {
  const scratch = await mkdtemp(join(tmpdir(), "hedge-proof-grade-"));
  try {
    const folder = join(scratch, "grader");
    Bun.spawnSync(["git", "init", "-q", folder]);
    const diffFile = join(scratch, "diff.patch");
    await writeFile(diffFile, evalCase.diff);
    const request = { prompt: graderPrompt(evalCase, items, diffFile), cwd: folder, readable: [scratch] };
    const graderEnv = await isolatedEnv(scratch, { ...env, HEDGE_PROOF_REVIEWER: undefined });
    let tokens = 0;
    const ask = async (): Promise<Graded> => {
      const answer = await askModel("reviewer", row, request, graderEnv, readLimit, true);
      if (!answer.ok) return { cause: `the grader gave no grade (${answer.cause})`, tokens };
      tokens += tokensOf(answer.usage);
      const grades = gradesOf(answer.text, items.length, evalCase);
      return typeof grades === "string" ? { cause: `the grader gave no readable grade (${grades})`, tokens, grade: answer.text } : { grades, tokens, grade: answer.text };
    };
    const first = await ask();
    return "cause" in first && first.grade !== undefined ? await ask() : first;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function readCase(evalCase: EvalCase, reviewer: Reviewer, row: ModelRow, setting: { home: string; rubric: string; checkout?: string }, env: Env): Promise<ModelAnswer> {
  const { home, rubric, checkout } = setting;
  const scratch = await mkdtemp(join(tmpdir(), "hedge-proof-eval-"));
  const folder = join(scratch, "checkout");
  try {
    const ready = checkout
      ? Bun.spawnSync(["git", "-C", checkout, "worktree", "add", "-q", "--detach", folder, evalCase.commit])
      : Bun.spawnSync(["git", "init", "-q", folder]);
    if (!ready.success) return { ok: false, cause: `git cannot check out ${evalCase.commit}: ${ready.stderr.toString().trim()}`, model: row.model };
    const readerEnv = await isolatedEnv(scratch, env);
    const installFailed = installCause(folder, readerEnv, env);
    if (installFailed) return { ok: false, cause: installFailed, model: row.model };
    const diffFile = join(scratch, "diff.patch");
    await writeFile(diffFile, evalCase.diff);
    const prompt = reviewer.build(evalCase, { diffFile, home, rubric });
    return await askModel("reviewer", row, { prompt, cwd: folder, readable: [join(home, ".agents/skills"), scratch] }, readerEnv, readLimit);
  } finally {
    if (checkout) Bun.spawnSync(["git", "-C", checkout, "worktree", "remove", "--force", folder]);
    await rm(scratch, { recursive: true, force: true });
  }
}

function laterAnswers(checkout: string, evalCase: EvalCase) {
  const answers = evalCase.reads.flatMap(({ findings, responses }) => [findings, responses ?? ""]).join("\n");
  const commits = new Set(answers.match(/\b[0-9a-f]{7,40}\b/g) ?? []);
  const committedAt = (commit: string) => Number(Bun.spawnSync(["git", "-C", checkout, "log", "-1", "--format=%ct", `${commit}^{commit}`, "--"]).stdout.toString().trim()) || undefined;
  const reviewedAt = committedAt(evalCase.commit);
  return [...commits].filter((commit) => {
    const at = committedAt(commit);
    return reviewedAt !== undefined && at !== undefined && at > reviewedAt
      && Bun.spawnSync(["git", "-C", checkout, "merge-base", "--is-ancestor", commit, evalCase.commit]).exitCode === 1;
  });
}

function summaryOf(scored: (ReturnType<typeof scoreOf> & { id: string; expected: string; tokens: number; graderTokens: number; error?: string })[]) {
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
    graderTokens: scored.reduce((sum, { graderTokens }) => sum + graderTokens, 0),
    missedCritical: read.flatMap(({ missedCritical }) => missedCritical),
  };
}

function checkoutOf(folder: string | undefined) {
  const top = folder ? Bun.spawnSync(["git", "-C", folder, "rev-parse", "--show-toplevel"]) : undefined;
  if (!top?.success) throw new UsageError("--checkout takes a Git checkout of the cases' repository");
  return top.stdout.toString().trim();
}

type SavedRead = { id: string; answer?: string; error?: string; tokens?: number };
type SavedReport = { prompt: string; promptHash?: string; model: string; checkout?: boolean; cases: SavedRead[] };

const optionOf = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] ?? "" : undefined;

async function savedReport(file: string, prompt: string) {
  const saved = await readFile(file, "utf8").then((text) => JSON.parse(text) as SavedReport).catch((error: Error) => { throw new UsageError(`--rescore takes a saved report of this script (${error.message})`); });
  if (!isText(saved?.prompt) || !isText(saved.model) || !Array.isArray(saved.cases)) throw new UsageError(`--rescore takes a saved report of this script, and ${file} is none`);
  if (saved.prompt !== prompt) throw new UsageError(`${file} holds reads of --prompt ${saved.prompt}`);
  return saved;
}

function savedAnswer(saved: SavedReport, evalCase: EvalCase): ModelAnswer {
  const read = saved.cases.find(({ id }) => id === evalCase.id);
  return isText(read?.answer)
    ? { ok: true, text: read.answer, model: saved.model, usage: { total: read.tokens ?? 0 } }
    : { ok: false, cause: read?.error ?? "the saved report holds no read of this case", model: saved.model };
}

const scorers = ["grader", "window"];

export async function runEval(args: string[], env: Env) {
  const name = optionOf(args, "--prompt") ?? "";
  const reviewer = Object.hasOwn(reviewers, name) ? reviewers[name] : undefined;
  if (!reviewer) throw new UsageError(`--prompt takes ${Object.keys(reviewers).join(", ")}`);
  if (!env.HEDGE_EVAL_FIXTURES) throw new UsageError("HEDGE_EVAL_FIXTURES names the folder of eval cases");
  const scorer = optionOf(args, "--scorer") ?? "grader";
  if (!scorers.includes(scorer)) throw new UsageError(`--scorer takes ${scorers.join(", ")}`);
  const graderModel = scorer === "grader" ? env.HEDGE_EVAL_GRADER_MODEL : undefined;
  if (scorer === "grader" && !graderModel) throw new UsageError("HEDGE_EVAL_GRADER_MODEL names the grader model, such as gpt-6.1-sol");
  const rescore = optionOf(args, "--rescore");
  const saved = rescore === undefined ? undefined : await savedReport(rescore, name);
  const model = saved?.model ?? env.HEDGE_PROOF_REVIEWER_MODEL;
  if (!model) throw new UsageError("HEDGE_PROOF_REVIEWER_MODEL names the reviewer model, such as gpt-6.1-sol");
  const checkout = args.includes("--checkout") ? checkoutOf(optionOf(args, "--checkout")) : undefined;
  const cases = await loadCases(env.HEDGE_EVAL_FIXTURES);
  const later = checkout && !saved ? cases.flatMap((evalCase) => laterAnswers(checkout, evalCase).map((commit) => `${evalCase.id} answers with ${commit}, a commit made after ${evalCase.commit}`)) : [];
  if (later.length) throw new UsageError(`a case holds an answer from after its read: ${later.join("; ")}`);
  const home = env.HOME ?? homedir();
  const rubric = await readRubric(home);
  const row = reviewerRow(model);
  const graderRow = graderModel ? reviewerRow(graderModel) : undefined;
  const score = async (evalCase: EvalCase, findings: Finding[] | string): Promise<ReturnType<typeof scoreOf> & { graderTokens: number; grade?: string; error?: string }> => {
    if (typeof findings === "string") return { ...scoreOf(evalCase, 0, () => false, 0), graderTokens: 0, error: findings };
    if (!graderRow) return { ...windowScore(evalCase, findings), graderTokens: 0 };
    const blocking = findings.filter(({ blocks }) => blocks);
    if (!blocking.length) return { ...gradedScore(evalCase, 0, []), graderTokens: 0 };
    const graded = await gradeRead(evalCase, blocking.map(({ text }) => neutralItem(text)), graderRow, env);
    const raw = graded.grade === undefined ? {} : { grade: graded.grade };
    return "grades" in graded
      ? { ...gradedScore(evalCase, blocking.length, graded.grades), graderTokens: graded.tokens, ...raw }
      : { ...scoreOf(evalCase, 0, () => false, 0), graderTokens: graded.tokens, ...raw, error: graded.cause };
  };
  const scoredCases = await Promise.all(cases.map(async (evalCase) => {
    const answer = saved ? savedAnswer(saved, evalCase) : await readCase(evalCase, reviewer, row, { home, rubric, checkout }, env);
    const { error, ...result } = await score(evalCase, answer.ok ? reviewer.findings(answer.text, evalCase) : answer.cause);
    return { id: evalCase.id, kind: evalCase.kind, expected: evalCase.verdict, ...result, tokens: answer.ok ? tokensOf(answer.usage) : 0, ...answer.ok ? { answer: answer.text } : {}, ...error ? { error } : {} };
  }));
  const summary = summaryOf(scoredCases);
  const promptHash = saved?.promptHash ?? hashOf(reviewer.build(probeCase, { diffFile: "diff.patch", home, rubric }));
  const grading = graderModel ? { graderModel, graderHash: hashOf(graderPrompt(probeCase, ["probe.ts:1 | Probe"], "diff.patch")) } : {};
  return {
    report: { prompt: name, promptHash, model, scorer, ...grading, ...(saved ? saved.checkout : checkout) ? { checkout: true } : {}, ...saved ? { rescored: true } : {}, summary, cases: scoredCases },
    passed: !summary.failed.length && !summary.missedCritical.length,
  };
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

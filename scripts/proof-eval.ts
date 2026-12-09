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
type Finding = { places: Place[]; blocks: boolean };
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
  return readable ? items.map(({ text, place, severity }) => ({ places: [...place ? [place] : [], ...morePlaces(text)], blocks: severity === "blocker" || severity === "major" })) : undefined;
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

export function scoreRead(evalCase: EvalCase, findings: Finding[]) {
  const blocking = findings.filter(({ blocks }) => blocks);
  const isFound = (item: Labelled) => blocking.some(({ places }) => near(places, item));
  const isFalse = ({ places }: Finding) => evalCase.verdict === "clean" || evalCase.mustNotRaise.some((item) => near(places, item));
  return {
    verdict: blocking.length ? "blocks" : "clean",
    found: evalCase.mustFind.filter(isFound).map(nameOf),
    missed: evalCase.mustFind.filter((item) => !isFound(item)).map(nameOf),
    missedCritical: evalCase.mustFind.filter((item) => item.critical && !isFound(item)).map((item) => `${evalCase.id}: ${nameOf(item)} ${item.what}`),
    falseBlocks: blocking.filter(isFalse).length,
  };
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

function checkoutOf(folder: string | undefined) {
  const top = folder ? Bun.spawnSync(["git", "-C", folder, "rev-parse", "--show-toplevel"]) : undefined;
  if (!top?.success) throw new UsageError("--checkout takes a Git checkout of the cases' repository");
  return top.stdout.toString().trim();
}

export async function runEval(args: string[], env: Env) {
  const name = args[args.indexOf("--prompt") + 1] ?? "";
  const reviewer = args.includes("--prompt") ? reviewers[name] : undefined;
  if (!reviewer) throw new UsageError(`--prompt takes ${Object.keys(reviewers).join(", ")}`);
  if (!env.HEDGE_EVAL_FIXTURES) throw new UsageError("HEDGE_EVAL_FIXTURES names the folder of eval cases");
  const model = env.HEDGE_PROOF_REVIEWER_MODEL;
  if (!model) throw new UsageError("HEDGE_PROOF_REVIEWER_MODEL names the reviewer model, such as gpt-6.1-sol");
  const checkout = args.includes("--checkout") ? checkoutOf(args[args.indexOf("--checkout") + 1]) : undefined;
  const cases = await loadCases(env.HEDGE_EVAL_FIXTURES);
  const later = checkout ? cases.flatMap((evalCase) => laterAnswers(checkout, evalCase).map((commit) => `${evalCase.id} answers with ${commit}, a commit made after ${evalCase.commit}`)) : [];
  if (later.length) throw new UsageError(`a case holds an answer from after its read: ${later.join("; ")}`);
  const home = env.HOME ?? homedir();
  const rubric = await readRubric(home);
  const row = reviewerRow(model);
  const scored = await Promise.all(cases.map(async (evalCase) => {
    const answer = await readCase(evalCase, reviewer, row, { home, rubric, checkout }, env);
    const findings = answer.ok ? reviewer.findings(answer.text, evalCase) : answer.cause;
    const error = typeof findings === "string" ? findings : undefined;
    return { id: evalCase.id, kind: evalCase.kind, expected: evalCase.verdict, ...scoreRead(evalCase, error ? [] : findings as Finding[]), tokens: answer.ok ? tokensOf(answer.usage) : 0, ...answer.ok ? { answer: answer.text } : {}, ...error ? { error } : {} };
  }));
  const summary = summaryOf(scored);
  const promptHash = hashOf(reviewer.build(probeCase, { diffFile: "diff.patch", home, rubric }));
  return { report: { prompt: name, promptHash, model, ...checkout ? { checkout: true } : {}, summary, cases: scored }, passed: !summary.failed.length && !summary.missedCritical.length };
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

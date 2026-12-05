import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { ModelRow } from "../../base/lib/models.ts";
import { numberSetting } from "../../base/lib/settings.ts";
import { covers, gateReasons, hubLedger, refText, riskCalloutOf, tierOf, type Env, type GateRow, type Ledger, type PrRef, type Ssh } from "./decision-ledger.ts";
import { ciOf, readPullRequest, type PullRequest, type Run } from "./pr-ci.ts";
import { ghThrough } from "./gh.ts";
import { openBotFindings } from "./pr-threads.ts";
import { askGap, authorOf, ciRunningCode, gateOutcomePath, overrideReads, saveOverridable, conditionName, decisionsStatus, isStandingCondition, judgeDirectory, judgeGap, judgeGapProof, listStanding, prDirectory, proofGate, pullRequestDirectory, readDecisions, readJson, pinnedLevel, readsOf, receiptOf, reviewRecords, withBrokenConditions, writeJson, type Decisions, type JudgeSummary, type ProofIdentity, type ProofSummary, type PushedHead } from "./proof.ts";
import { answeredFindings } from "./proof-findings.ts";
import { displayEntry } from "./proof-display.ts";
import { isAttachmentRecord } from "./proof-publish.ts";
import { receiptMarker } from "./proof-receipt.ts";
import { baseRefs, cleanBaseMerge, diffOf, mergeBase, pullRequestDetails, remotesOf, topLevel } from "./proof-checkout.ts";
import { gitCommitReader, quietCommitIn, sameTreeIn, testOnlyRange } from "./proof-delta.ts";
import { isCommitSha, measureGrowth, type Growth } from "./proof-end-table.ts";
import { autonomyOf } from "./proof-autonomy.ts";
import type { Modes } from "./mode.ts";
import { heldNames, mergeCardLine, readTimeline } from "./proof-merge-card.ts";
import { effectiveLevel, levelLine, levelValue, type Level, type ReviewLevel } from "./review-level.ts";
import { judge, judgeSpent, readCriticalPaths, type JudgeInput } from "./proof-judge.ts";
import { withRoundLock, type RoundLock } from "./proof-panel.ts";
import { askModel, modelLabel, otherFamily, readRiskRubric, readRubric, reviewerRow, skillReferences } from "./proof-models.ts";

export type GateContext = { home: string; cwd: string; env: Env; run: Run; now?: () => Date; ssh?: Ssh };
export type JudgingContext = GateContext & { lock: () => Promise<RoundLock>; modes: Modes };
export type FinalGate = { code: number; reason: string; lines: string[]; verdict: string; summary: ProofSummary; cardOf?: () => string; seenGaps?: string[]; failedRow?: Pick<GateRow, "reasons" | "overridable"> };

type Checked = Awaited<ReturnType<typeof proofGate>>;
type Judged = { code: number; lines: string[]; covered: string; judge: JudgeSummary; reason?: string };
type GateKey = { head: string; base: string; baseSha: string; tier: string; callout: string; landed: boolean; fingerprint: string; format: 3 };
type Condition = Checked["conditions"][number];
type SavedGate = { key: GateKey; gate: FinalGate; conditions: Condition[] };

export const reviewLimit = (env: Env) => numberSetting("pull-requests.reviewTimeoutMinutes", env) * 60_000;

const savedPath = gateOutcomePath;
const unhashed = new Set(["gate-outcome", "gate-record", "judge", "carried", "receipt.json", displayEntry]);

async function proofFiles(home: string, ref: PrRef) {
  const root = prDirectory(home, ref);
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => !unhashed.has(path.split(sep)[0]!) && !isAttachmentRecord(path)).sort();
  const hash = createHash("sha256");
  for (const path of files) hash.update(`${path}\0`).update(await readFile(join(root, path))).update("\0");
  return hash.digest("hex");
}

async function fingerprintOf(home: string, ref: PrRef, files: string, decisions: Decisions) {
  const covering = Array.isArray(decisions) ? decisions.filter((decision) => covers(decision, ref)) : "unreachable";
  return createHash("sha256").update(JSON.stringify({ files, covering, standing: await listStanding(home) })).digest("hex");
}

const keyOf = (pull: PullRequest, landed: boolean, fingerprint: string): GateKey =>
  ({ head: pull.head, base: pull.base, baseSha: pull.baseSha, tier: tierOf(pull.body), callout: createHash("sha256").update(riskCalloutOf(pull.body) ?? "").digest("hex"), landed, fingerprint, format: 3 });

export async function finalGate(head: ProofIdentity, context: JudgingContext, { landed = false }: { landed?: boolean } = {}): Promise<FinalGate> {
  const { home, env, run, now, ssh } = context;
  const startedAt = now?.() ?? new Date();
  let pull: PullRequest | undefined;
  const pushedHead = pushedHeadOf(head, run, (read) => { pull ??= read; });
  const files = await proofFiles(home, head);
  const readsBefore = await overrideReads(home, head);
  const checked = await proofGate(home, head, {
    landed, cleanBaseMerge: cleanBaseMerge(head, run), quietCommit: quietCommitIn(run, () => baseRefs(head, run)), sameTree: sameTreeIn(run), ci: () => ciOf(home, head, run, now?.() ?? new Date(), env),
    pushedHead, openBotFindings: botFindingsOf(head, run), ledger: hubLedger(home, env, ssh), now: now?.(),
  });
  const verdict: Judged = checked.code === 0 ? await judgeHead(head, checked, context, pull as PullRequest | undefined) : { code: checked.code, lines: [], covered: "", judge: { state: "skipped", lines: [] }, reason: checked.failure };
  const reread = verdict.code === 0 ? pushedHead() : undefined;
  const removed = reread && "error" in reread ? { line: `decisions: cannot read the PR body again after the judge (${reread.error}); run the gate again` } : reread && decisionsStatus(head, reread);
  const judged: Judged = removed ? { ...verdict, code: 1, lines: [...verdict.lines, removed.line], reason: removed.line } : verdict;
  const shown = pull === undefined ? undefined : receiptMarker((pull as PullRequest).body);
  const stale = shown && shown.head !== head.commit ? [`receipt: the PR body shows the receipt of ${shown.head.slice(0, 7)}, not HEAD ${head.commit.slice(0, 7)}. Refresh it with hedge proof receipt`] : [];
  const growth = await measureGrowth(home, head, run, pull?.baseSha);
  const reason = judged.code === 0 ? "pass" : judged.reason?.replace(/\s*[\r\n]+\s*/g, " ").trim() || `exit ${judged.code} without a named check`;
  const level = effectiveLevel((pull as PullRequest | undefined)?.body, Array.isArray(checked.decisions) ? checked.decisions : undefined, head, await pinnedLevel(home, head));
  const judgeFailures = judged.lines.filter((line) => /^judge [a-z]+: fail\b/.test(line));
  const onHistory = (commit: string) => run(["git", "merge-base", "--is-ancestor", commit, head.commit]).code === 0;
  const unmet = checked.code !== 0 && checked.onlyUnreviewedHead ? await overrideUnmet(checked, level, () => readsBefore.ceilingSpent({ level: (level as { level: Level }).level }, onHistory), readsBefore.unsettled, async () => (await judgeGap(home, head, now?.() ?? new Date(), checked.decisions, checked.tier))?.condition !== undefined, () => judgeSpent(judgeDirectory(home, head), numberSetting("pull-requests.reviewCeiling", env))) : undefined;
  const overridable = unmet?.length === 0;
  const judgeNames = judgeFailures.map((line) => /^judge [a-z]+: fail/.exec(line)![0]);
  const judgeReasons = [...judgeNames, ...judgeFailures.includes(judged.reason ?? "") ? [] : [reason]];
  const reasons = gateReasons([...checked.code !== 0 ? checked.blocking : judgeReasons, ...unmet ?? []]);
  const gate = {
    code: judged.code,
    reason,
    ...judged.code === 0 ? {} : { failedRow: { reasons, ...overridable ? { overridable: true as const } : {} } },
    lines: [level ? levelLine(level) : "Review level: unknown: the decision ledger cannot be read, so hedge cannot tell whether a level is set", ...checked.lines, ...judged.lines, ...stale, ...unmeasured(head, run, pull, growth, landed)],
    verdict: verdictOf(judged.code, reason, `${checked.summary}; judge: ${judged.covered}`),
    summary: { ...checked.proofSummary, ...removed ? { decisions: removed.line } : {}, code: judged.code, judge: judged.judge, growth, reviewLevel: level ? levelValue(level) : "unknown", reads: await readsOf(home, head), gatedAt: (now?.() ?? new Date()).toISOString() },
  };
  if (!landed) await saveOverridable(home, head, head.commit, overridable, startedAt);
  if (!pull) return gate;
  const read = pull as PullRequest;
  await writeJson(savedPath(home, head, head.commit), { key: keyOf(read, landed, await fingerprintOf(home, head, files, checked.decisions)), gate, conditions: checked.conditions } satisfies SavedGate);
  if (gate.code !== 0) return gate;
  const seenGaps = Array.isArray(checked.decisions) ? checked.decisions.filter((decision) => decision.mark === "🤖" && decision.class === "proof-gap" && covers(decision, head)).map((decision) => decision.id) : [];
  const held = Array.isArray(checked.decisions) ? heldNames(gate.summary, checked.decisions) : [];
  return { ...gate, seenGaps, cardOf: () => mergeCardLine({ ref: head, summary: gate.summary, body: read.body, timeline: readTimeline(head, read, run), held }, now?.() ?? new Date()) };
}

async function overrideUnmet(checked: Checked, level: ReviewLevel | undefined, ceilingSpent: () => boolean, unsettled: () => Promise<string | undefined>, judgeCondition: () => Promise<boolean>, judgeSpent: () => Promise<boolean>) {
  if (level === undefined || "ungraded" in level) return ["override: hedge cannot tell the review level"];
  return [
    ...Array.isArray(checked.decisions) ? [] : ["override: hedge cannot read the decision ledger"],
    ...checked.ci.state === "green" ? [] : [`override: CI is ${checked.ci.state}, not green`],
    ...checked.conditions.length || await judgeCondition() ? ["override: an accepted gap has a condition that only the judge checks"] : [],
    ...ceilingSpent() ? [] : ["override: the read ceiling is not spent in finished reads after a full panel on HEAD's history"],
    ...await judgeSpent() ? ["override: the judge budget is spent"] : [],
    ...[await unsettled()].filter((line) => line !== undefined),
  ];
}

const verdictOf = (code: number, reason: string, covered: string) =>
  code === 0 ? `gate: pass (${covered})`
    : code === ciRunningCode ? `gate: pending (exit ${code}): ${reason}. Run the gate again with --wait <minutes>, such as --wait 10, to wait for CI to finish`
    : `gate: fail (exit ${code}): ${reason}`;

function unmeasured(head: ProofIdentity, run: Run, pull: PullRequest | undefined, growth: Growth, landed: boolean) {
  if (growth.final || !isCommitSha(pull?.baseSha) || run(["env", "GIT_NO_LAZY_FETCH=1", "git", "cat-file", "-e", `${pull.baseSha}^{commit}`]).code === 0) return [];
  const remote = remotesOf(head.repository, run)[0] ?? `<a remote of ${head.repository}>`;
  return [`growth: unknown at HEAD, since the base commit ${pull.baseSha.slice(0, 7)} that GitHub reports is not in this checkout. Run git fetch ${remote} ${pull.baseSha}, then hedge proof gate${landed ? " --landed" : ""} again`];
}

const botFindingsOf = (head: PrRef, run: Run) => () => openBotFindings({ repo: head.repository, pr: head.pr }, ghThrough(run));

const pushedHeadOf = (head: ProofIdentity, run: Run, seen: (pull: PullRequest) => void = () => {}) => (): PushedHead => {
  try {
    const read = readPullRequest(head, run);
    seen(read);
    return { commit: read.head, body: read.body };
  } catch (error) { return { error: (error as Error).message }; }
};

export async function currentSummary(ref: PrRef, pull: PullRequest, ledger: Ledger, context: GateContext): Promise<ProofSummary | undefined> {
  const saved = await savedGate(context.home, ref, pull, ledger);
  if (!saved) return undefined;
  const { home, env, run, now } = context;
  const head = { ...ref, commit: pull.head };
  let readAsSaved = true;
  const live = await proofGate(home, head, {
    landed: pull.state === "merged", cleanBaseMerge: cleanBaseMerge(head, run), quietCommit: quietCommitIn(run, () => baseRefs(head, run)), sameTree: sameTreeIn(run),
    ci: () => ciOf(home, head, run, now?.() ?? new Date(), env),
    pushedHead: pushedHeadOf(head, run, (read) => { readAsSaved &&= JSON.stringify(keyOf(read, saved.key.landed, saved.key.fingerprint)) === JSON.stringify(saved.key); }), openBotFindings: botFindingsOf(head, run),
    ledger, now: now?.(),
  });
  const judged = readAsSaved && JSON.stringify(live.conditions) === JSON.stringify(saved.conditions) && live.proofSummary.ci.line === saved.gate.summary.ci.line && JSON.stringify(live.proofSummary.ci.checks) === JSON.stringify(saved.gate.summary.ci.checks);
  const receipt = await receiptOf(home, ref);
  return { ...saved.gate.summary, ...receipt ? { receipt } : {}, ...live.proofSummary, code: live.code !== 0 ? live.code : judged ? saved.gate.code : 1 };
}

export async function receiptSummary(head: ProofIdentity, pull: PullRequest, ledger: Ledger, context: GateContext): Promise<{ summary: ProofSummary; gated: boolean }> {
  const current = await currentSummary(head, pull, ledger, context);
  if (current) return { summary: current, gated: true };
  const { home, env, run, now } = context;
  const live = await proofGate(home, head, {
    landed: pull.state === "merged", cleanBaseMerge: cleanBaseMerge(head, run), quietCommit: quietCommitIn(run, () => baseRefs(head, run)), sameTree: sameTreeIn(run),
    ci: () => ciOf(home, head, run, now?.() ?? new Date(), env), pushedHead: pushedHeadOf(head, run), openBotFindings: botFindingsOf(head, run), ledger, now: now?.(),
  });
  return { summary: { ...live.proofSummary, code: live.code, judge: { state: "skipped", lines: [] } }, gated: false };
}

async function savedGate(home: string, ref: PrRef, pull: PullRequest, ledger: Ledger): Promise<SavedGate | undefined> {
  const saved = await readJson<SavedGate | undefined>(savedPath(home, ref, pull.head), undefined);
  if (!saved) return undefined;
  const key = keyOf(pull, pull.state === "merged", await fingerprintOf(home, ref, await proofFiles(home, ref), await readDecisions(ledger)));
  return JSON.stringify(saved.key) === JSON.stringify(key) ? saved : undefined;
}

async function judgeHead(head: ProofIdentity, checked: Checked, context: JudgingContext, snapshot?: PullRequest): Promise<Judged> {
  const { home, env, run, now } = context;
  const author = await authorOf(home, head);
  const row = reviewerRow(author, env);
  const riskRubric = await readRiskRubric(home);
  const today = now?.() ?? new Date();
  const weighedGap = await judgeGap(home, head, today, checked.decisions, checked.tier);
  const body = "missing" in riskRubric
    ? (snapshot && snapshot.state !== "merged" && riskCalloutOf(snapshot.body) !== undefined ? snapshot.body : undefined)
    : (snapshot?.body ?? pullRequestDetails(head, run).body);
  const reviews = await reviewRecords(home, head);
  const hasKnown = reviews.some((review) => Boolean(review.responses) && answeredFindings(review.findings, review.responses!).findings.some((finding) => finding.answer?.verdict === "known"));
  const known = {
    ..."missing" in riskRubric ? { body } : { riskRubric: riskRubric.rubric, body },
    commit: head.commit, crossFamily: otherFamily(row, author), ci: checked.ci, owed: checked.owed!, ledger: checked.lines,
    evidence: checked.evidence, reviews, rubric: await readRubric(home), references: skillReferences(home), hasKnown,
    conditions: [...checked.conditions, ...weighedGap?.condition ? [weighedGap.condition] : []], criticalPaths: await readCriticalPaths(home, head.repository, env),
  };
  const { mode } = await context.modes(head.repository);
  const outcome = await judgeDiff(head, known, row, context);
  const verdict = (lines: string[], gap?: JudgeSummary["gap"]): JudgeSummary => ({ state: outcome.state, model: outcome.model, ...gap ? { gap } : {}, lines });
  if ("missing" in riskRubric) outcome.lines.push(`judge risk: not asked; ${riskRubric.missing} is not installed`);
  const reason = outcome.lines.find((line) => /^judge [a-z]+: fail\b/.test(line)) ?? outcome.lines[0];
  if (outcome.state === "pass") return { code: 0, lines: outcome.lines, covered: `pass by ${outcome.model}`, judge: verdict(outcome.lines) };
  const spentUnchecked = outcome.unchecked ?? [];
  if (spentUnchecked.length) {
    const line = `judge gap: the judge budget is spent, so no judge checks the condition of ${spentUnchecked.map(conditionName).join(" or ")}, and no judge gap passes the gate while it rests on one. ${endSpent(spentUnchecked)}`;
    const lines = [...outcome.lines, line];
    const open = weighedGap && { ...weighedGap, acceptance: undefined, line: `not accepted (the judge budget is spent, so no judge checks the condition of ${spentUnchecked.map(conditionName).join(" or ")})` };
    return { code: 1, lines, covered: "", judge: verdict(lines, open && judgeGapProof(head.commit, open)), reason: line };
  }
  const gap = weighedGap && withBrokenConditions(weighedGap, outcome.broken);
  const unchecked = outcome.held ? [...new Set(known.conditions.map(({ id }) => id))] : [];
  if (gap?.acceptance && unchecked.length) {
    const line = `not accepted (the secret guard held the judge prompt, so no judge checked the condition of ${unchecked.map(conditionName).join(" and ")})`;
    const lines = [...outcome.lines, `judge gap: ${line}: ${gap.reason}. ${endUnchecked(unchecked)}`];
    return { code: 3, lines, covered: "", judge: verdict(lines, judgeGapProof(head.commit, { ...gap, acceptance: undefined, line })), reason: `judge gap: ${line}` };
  }
  if (gap?.acceptance) {
    const lines = [...outcome.lines, `judge gap: ${gap.acceptance.line}: ${gap.reason}`];
    return { code: 0, lines, covered: `${outcome.state} accepted by ${gap.acceptance.by}`, judge: verdict(lines, judgeGapProof(head.commit, gap)) };
  }
  if (gap) {
    const lines = [...outcome.lines, `judge gap: ${gap.line}: ${gap.reason}. ${gap.broken ? endBroken(gap.broken) : askGap(head, "judge", gap.reason, gap.kept ? "ask" : autonomyOf(mode, () => checked.grade))}`];
    return { code: 3, lines, covered: "", judge: verdict(lines, judgeGapProof(head.commit, gap)), reason: `judge gap: ${gap.line}: ${gap.reason}` };
  }
  const hint = checked.tier === "ungraded"
    ? `judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why>, then grade the PR with merge-risk before you decide it: an agent never decides on an ungraded PR`
    : mode === "supervised"
    ? "judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why> and ask the user; in mode supervised an agent decides nothing alone"
    : `judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why> and decide it with hedge decision record --mark 🤖 --class proof-gap --kind judge --pr ${refText(head)} --question <q> --answer <a> --rejected <option> --reason <why>`;
  const lines = [...outcome.lines, hint];
  return { code: 1, lines, covered: "", judge: verdict(lines), reason };
}

async function judgeDiff(head: ProofIdentity, known: Omit<JudgeInput, "cwd" | "from" | "diff" | "testOnly">, row: ModelRow, context: JudgingContext) {
  const { home, cwd, env, run, now, lock } = context;
  const from = mergeBase(head, run);
  const directory = judgeDirectory(home, head);
  const testOnly = testOnlyRange(gitCommitReader(run, () => baseRefs(head, run)), from, known.commit);
  return judge({ ...known, cwd: topLevel(run) ?? cwd, from, diff: diffOf(from, known.commit, run), testOnly }, {
    ask: (request) => askModel("judge", row, request, env, reviewLimit(env)), model: modelLabel("judge", row, env),
    directory, commit: known.commit, now: now?.() ?? new Date(), failLimit: numberSetting("pull-requests.reviewCeiling", env),
    serialize: async (step) => { await mkdir(directory, { recursive: true, mode: 0o700 }); return withRoundLock(directory, await lock(), step); },
  });
}

function endSpent(ids: string[]) {
  const decisions = ids.filter((id) => !isStandingCondition(id));
  const rules = ids.filter(isStandingCondition);
  return [
    ...decisions.length ? [`End ${decisions.map(conditionName).join(" and ")} with hedge decision void <id> --reason <why>, then decide it again without a condition`] : [],
    ...rules.length ? [`Only the user can raise pull-requests.reviewCeiling, so the judge runs again and checks ${rules.join(" and ")}`] : [],
  ].join(". ");
}

function endUnchecked(ids: string[]) {
  const rules = ids.filter(isStandingCondition);
  const decisions = endBroken(ids.filter((id) => !isStandingCondition(id)));
  return [...decisions ? [decisions] : [], ...rules.length ? [`Remove the value the secret guard matches so the judge can check ${rules.join(" and ")}, then run hedge proof gate again`] : []].join(". ");
}

function endBroken(ids: string[]) {
  const decisions = ids.filter((id) => !isStandingCondition(id));
  const rules = ids.filter(isStandingCondition);
  return [
    ...decisions.length ? [`End ${decisions.map(conditionName).join(" and ")} with hedge decision void <id> --reason <why its condition no longer holds>, then decide or ask again`] : [],
    ...rules.length ? [`Meet the condition of ${rules.join(" and ")} that the judge names, then run hedge proof gate again`] : [],
  ].join(". ");
}

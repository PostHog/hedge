import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunScript } from "../../../src/runner/bun.ts";
import { hubLedger, tierOf, type Ledger } from "./decision-ledger.ts";
import { runGh, type Gh } from "./gh.ts";
import { admitBotRound, recordBotRound, reviewLevelOf, type BotAdmission, type ProofIdentity } from "./proof.ts";

type Env = Record<string, string | undefined>;
export type ReviewBotAction = "review" | "stamp" | "forecast";
export type ReviewBotRequest = { action: ReviewBotAction; repo: string; pr?: number; branch?: string; paths?: string; minutes: number; deep: boolean; request: boolean };
export type ReviewRound =
  | { outcome: "reviewed" | "other-head"; asked: string; reviewed: string; exitCode: number }
  | { outcome: "no-answer" | "crashed"; asked: string; exitCode: number }
  | { outcome: "failed"; asked?: string; reason: string; exitCode: number };
export type ReviewBudget = { home: string; ledger: () => Ledger; now: () => Date };
type HandlerResult = { outcome: "reviewed"; head: string } | { outcome: "failed"; reason: string } | { outcome: "no-answer" };

const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const usage = "Usage: hedge pr review|stamp --repo <owner/repo> --pr <number> [--deep] [--minutes <n>], or hedge pr forecast --repo <owner/repo> (--pr <number> [--request] | --branch <name> | --paths <file>)";
const fallbackSetting: Record<ReviewBotAction, string> = { review: "pull-requests.reviewFallback", stamp: "pull-requests.stampFallback", forecast: "pull-requests.reviewFallback" };
const defaultFallback: Record<ReviewBotAction, string> = {
  review: "Ask for a review the way the repo's docs say.",
  stamp: "Ask for an approval the way the repo's docs say.",
  forecast: "Ask for a review the way the repo's docs say.",
};
const noBot: Record<ReviewBotAction, string> = { review: "No review bot is on for this machine.", stamp: "No review bot is on for this machine.", forecast: "No review bot is on for this machine, so there is no forecast." };

export function parseReviewBotArgs(action: ReviewBotAction, args: string[]): ReviewBotRequest {
  const request: Partial<ReviewBotRequest> = { action, minutes: 15, deep: false, request: false };
  const rest = [...args];
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--deep" && action === "review") { request.deep = true; continue; }
    if (arg === "--request" && action === "forecast") { request.request = true; continue; }
    const value = rest.shift();
    if (arg === "--repo" && value && /^[^/\s]+\/[^/\s]+$/.test(value)) { request.repo = value; continue; }
    if (arg === "--pr" && value && /^\d+$/.test(value)) { request.pr = Number(value); continue; }
    if (arg === "--branch" && action === "forecast" && value && !value.startsWith("-")) { request.branch = value; continue; }
    if (arg === "--paths" && action === "forecast" && value) { request.paths = value; continue; }
    if (arg === "--minutes" && action !== "forecast" && value && /^[1-9]\d*$/.test(value)) { request.minutes = Number(value); continue; }
    throw new Error(usage);
  }
  const sources = [request.pr, request.branch, request.paths].filter((source) => source !== undefined).length;
  if (!request.repo || sources !== 1 || (request.request && !request.pr)) throw new Error(usage);
  return request as ReviewBotRequest;
}

function source(request: ReviewBotRequest): string[] {
  if (request.branch !== undefined) return ["--branch", request.branch];
  if (request.paths !== undefined) return ["--paths", request.paths];
  return ["--pr", String(request.pr)];
}

export function handlerArgs(request: ReviewBotRequest): string[] {
  if (request.action === "forecast") return ["forecast", "--repo", request.repo, ...source(request), ...(request.request ? ["--request"] : [])];
  return [request.action, "--repo", request.repo, ...source(request), "--minutes", String(request.minutes), ...(request.deep ? ["--deep"] : [])];
}

export async function askReviewBot(request: ReviewBotRequest, home: string, env: Env = Bun.env): Promise<number> {
  if (request.action === "review") return (await reviewRound(request, env, runGh, { home, ledger: () => hubLedger(home, env), now: () => new Date() })).exitCode;
  const handler = handlerOf(env);
  if (handler) return runHandler(handler, handlerArgs(request), env);
  printFallback(request, env);
  return 2;
}

export async function reviewRound(request: ReviewBotRequest, env: Env, gh: Gh, budget: ReviewBudget): Promise<ReviewRound> {
  const handler = handlerOf(env);
  if (!handler) {
    printFallback(request, env);
    return { outcome: "failed", reason: noBot.review, exitCode: 2 };
  }
  let pull: { body: string; head: string };
  try { pull = await readPull(request, gh); }
  catch (error) {
    const reason = `GitHub did not name the head commit of ${request.repo}#${request.pr}, so this asks the review bot nothing: ${(error as Error).message}`;
    console.log(reason);
    return { outcome: "failed", reason, exitCode: 1 };
  }
  const identity = { repository: request.repo, pr: request.pr!, commit: pull.head };
  const admission = await admissionOf(identity, pull.body, budget);
  if ("refusal" in admission) {
    console.log(admission.refusal);
    return { outcome: "failed", asked: pull.head, reason: admission.refusal, exitCode: 1 };
  }
  const deep = request.deep || tierOf(pull.body) === "critical";
  if (deep && !request.deep) console.log("The merge-risk Tier is critical, so this asks for a Deep review.");
  const dir = mkdtempSync(join(tmpdir(), "hedge-review-"));
  try {
    const path = join(dir, "result.json");
    const exitCode = await runHandler(handler, handlerArgs({ ...request, deep }), { ...env, HEDGE_REVIEW_RESULT: path });
    const round = roundOf(pull.head, readResult(path), exitCode);
    if (round.outcome === "reviewed" && !admission.counted) await recordBotRound(budget.home, identity, admission);
    return round;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function admissionOf(identity: ProofIdentity, body: string, { home, ledger, now }: ReviewBudget): Promise<BotAdmission | { refusal: string }> {
  try { return await admitBotRound(home, identity, () => reviewLevelOf(home, identity, body, ledger()), now()); }
  catch (error) { return { refusal: (error as Error).message }; }
}

async function readPull(request: ReviewBotRequest, gh: Gh): Promise<{ body: string; head: string }> {
  const pull = JSON.parse(await gh(["api", "--hostname", "github.com", `repos/${request.repo}/pulls/${request.pr}`])) as { body?: string | null; head?: { sha?: unknown } };
  const head = pull.head?.sha;
  if (typeof head !== "string" || !commit.test(head)) throw new Error(`the PR names no head commit: ${JSON.stringify(head ?? null)}`);
  return { body: pull.body ?? "", head };
}

function readResult(path: string): HandlerResult | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (value.outcome === "reviewed" && typeof value.head === "string" && commit.test(value.head)) return { outcome: "reviewed", head: value.head };
    if (value.outcome === "failed" && typeof value.reason === "string") return { outcome: "failed", reason: value.reason };
    if (value.outcome === "no-answer") return { outcome: "no-answer" };
  } catch {}
  return undefined;
}

function roundOf(asked: string, result: HandlerResult | undefined, exitCode: number): ReviewRound {
  if (!result) {
    console.log(`The review bot handler exited ${exitCode} without a result, so no review of ${asked} is known.`);
    return { outcome: "crashed", asked, exitCode };
  }
  if (result.outcome === "failed") return { outcome: "failed", asked, reason: result.reason, exitCode };
  if (result.outcome === "no-answer") return { outcome: "no-answer", asked, exitCode };
  if (result.head === asked) return { outcome: "reviewed", asked, reviewed: asked, exitCode };
  console.log(`The review bot reviewed ${result.head}, not the head ${asked} it was asked about.`);
  return { outcome: "other-head", asked, reviewed: result.head, exitCode: 1 };
}

function handlerOf(env: Env): string | undefined {
  return (JSON.parse(env.HEDGE_HANDLERS || "{}") as Record<string, string>)["review-bot"];
}

function printFallback(request: ReviewBotRequest, env: Env): void {
  const fallback = fallbackText(request.action, env);
  console.log(`${noBot[request.action]} ${fallback.replaceAll("{repo}", request.repo).replaceAll("{pr}", String(request.pr ?? request.branch ?? request.paths))}`);
}

export async function runHandler(handler: string, args: string[], env: Env): Promise<number> {
  const child = Bun.spawn(bunScript(handler, ...args), { stdio: ["inherit", "inherit", "inherit"], env });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  process.on("SIGINT", forward).on("SIGTERM", forward);
  try { return await child.exited; }
  finally { process.off("SIGINT", forward).off("SIGTERM", forward); }
}

function fallbackText(action: ReviewBotAction, env: Env): string {
  const value = (JSON.parse(env.HEDGE_SETTINGS || "{}") as Record<string, unknown>)[fallbackSetting[action]];
  return typeof value === "string" && value.trim() ? value : defaultFallback[action];
}

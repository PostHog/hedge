import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import type { Run } from "../../pull-requests/lib/pr-ci.ts";
import { carryLimits, pushCarry, reviewBudget, type ReviewBudget } from "../../pull-requests/lib/proof.ts";
import { remotesOf } from "../../pull-requests/lib/proof-checkout.ts";
import { carryBreaks, gitCommitReader, quietStep, sameTreeIn, type CarryBreak } from "../../pull-requests/lib/proof-delta.ts";
import { reviewedPulls, type ReviewedPull } from "../../pull-requests/lib/proof-store.ts";
import { movesRefs, pushesIn, type Landing, type Pushed } from "./git.ts";
import { updates } from "./round.ts";

export const unreadPushVariable = "HEDGE_PUSH_UNREAD";

const short = (commit: string) => commit.slice(0, 12);

function gitIn({ dir, selectors }: Pushed): Run {
  return (command) => {
    const at = command.indexOf("git");
    const withSelectors = at < 0 ? command : [...command.slice(0, at + 1), ...selectors, "-c", "core.fsmonitor=false", ...command.slice(at + 1)];
    const result = Bun.spawnSync(withSelectors, { cwd: dir, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    if (result.exitCode === null || result.exitCode >= 128) throw new Error(`${command.join(" ")} failed: ${result.stderr.toString().trim()}`);
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
}

const commitOf = (run: Run, source: string) => {
  const resolved = run(["git", "rev-parse", "--verify", "--quiet", "--end-of-options", `${source}^{commit}`]);
  return resolved.code === 0 ? resolved.stdout.trim() : undefined;
};

const mergesSince = (run: Run, commit: string, reviewed: string[]) => run(["git", "rev-list", "--merges", "-n", "1", commit, "--not", ...reviewed]).stdout.trim() !== "";

const optedOut = ({ env, prefixed }: Pushed) => {
  const reason = env.get(unreadPushVariable);
  return prefixed.has(unreadPushVariable) && reason !== undefined && reason.trim() !== "" && !/[$`]/.test(reason);
};

type Unread = { pull: ReviewedPull; branch: string; budget: ReviewBudget; moving?: true; commit?: string; from?: string; breaks?: CarryBreak[] };

async function unreadPush(home: string, pull: ReviewedPull, { branch, source }: Landing, run: Run, moving: boolean): Promise<Unread | undefined> {
  const baseRef = pull.pullHead.baseRef;
  if (!baseRef) return undefined;
  const budget = await reviewBudget(home, pull);
  if (!budget || budget.spent < budget.cap) return undefined;
  if (moving) return { pull, branch, budget, moving };
  const commit = commitOf(run, source);
  const bases = remotesOf(pull.repository, run).map((remote) => `refs/remotes/${remote}/${baseRef}`).filter((ref) => commitOf(run, ref));
  if (!commit || !bases.length) return undefined;
  const reader = gitCommitReader(run, () => bases);
  const sameTree = sameTreeIn(run);
  const { reviewed, carried } = await pushCarry(home, { repository: pull.repository, pr: pull.pr, commit }, (step) => quietStep(reader, step), sameTree);
  const latest = reviewed.at(-1);
  if (carried || !latest || reader.inBase(latest) || mergesSince(run, commit, reviewed)) return undefined;
  const restored = (at: string) => sameTree(at, new Set([latest]), carryLimits.quiet) !== undefined;
  const { from, breaks } = carryBreaks(reader, commit, new Set(reviewed), restored);
  return from ? { pull, branch, budget, commit, from, breaks } : undefined;
}

const spent = ({ pull, budget }: Unread) => `Hedge blocked this push: ${pull.repository}#${pull.pr} has spent its review budget of ${budget.cap} reads at review level ${budget.level}, `;

function refusal(unread: Unread) {
  const { branch, commit = "", from = "", breaks = [] } = unread;
  if (unread.moving) return `${spent(unread)}and this command also runs a Git command that moves a branch, so Hedge cannot check that the pushed commit carries the last read. Run the push in a command of its own.`;
  const lead = `${spent(unread)}and pushing ${short(commit)} to ${branch} does not carry the last read of ${short(from)}, so hedge proof gate will hold the PR with "HEAD not reviewed".`;
  const named = breaks.length
    ? `The commits that break the carry:\n${breaks.map(({ commit: at, why }) => `- ${short(at)}: ${why}`).join("\n")}`
    : "The commits since the read are more quiet commits than the gate carries a read across.";
  const ways = "Drop each such commit, or revert it exactly with git revert <sha>, so the revert undoes it file for file, and push again. "
    + `Or push anyway, with the reason on the push command: ${unreadPushVariable}='<why>' git push <remote> <branch>. The change then stays unread: the gate holds HEAD until a read checks it, and a finding that read leaves open goes under Known issues.`;
  return redactSecrets(`${lead}\n${named}\n${ways}`);
}

export async function carryRisk(command: string, cwd: string, home: string): Promise<string | undefined> {
  const moving = movesRefs(command, cwd);
  for (const pushed of pushesIn(command, cwd)) {
    if (optedOut(pushed)) continue;
    const pulls = reviewedPulls(home, updates(pushed));
    if (!pulls.length) continue;
    const run = gitIn(pushed);
    for (const landing of pushed.landing) {
      for (const pull of pulls.filter(({ pullHead }) => pullHead.branch === landing.branch)) {
        const unread = await unreadPush(home, pull, landing, run, moving).catch(() => undefined);
        if (unread) return refusal(unread);
      }
    }
  }
  return undefined;
}

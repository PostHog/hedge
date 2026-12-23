import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import type { Run } from "../../pull-requests/lib/pr-ci.ts";
import { carryLimits, pushCarry, reviewBudget, type ReviewBudget } from "../../pull-requests/lib/proof.ts";
import { remotesOf } from "../../pull-requests/lib/proof-checkout.ts";
import { carryBreaks, gitCommitReader, quietStep, sameTreeIn, type CarryBreak } from "../../pull-requests/lib/proof-delta.ts";
import { reviewedPulls, type ReviewedPull } from "../../pull-requests/lib/proof-store.ts";
import { runsGitBesidesPush, pushesIn, type Landing, type Pushed } from "./git.ts";
import { pushesTo, updates } from "./round.ts";

export const unreadPushVariable = "HEDGE_PUSH_UNREAD";

const short = (commit: string) => commit.slice(0, 12);

function gitIn({ dir, selectors }: Pushed): Run {
  return (command) => {
    const at = command.indexOf("git");
    const withSelectors = at < 0 ? command : [...command.slice(0, at + 1), ...selectors, "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...command.slice(at + 1)];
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

type Unread = { pull: ReviewedPull; budget: ReviewBudget; moving?: true; branch?: string; commit?: string; from?: string; breaks?: CarryBreak[] };

async function unreadPush(home: string, pull: ReviewedPull, landing: Landing | undefined, run: Run): Promise<Unread | undefined> {
  const baseRef = pull.pullHead.baseRef;
  if (!baseRef) return undefined;
  const budget = await reviewBudget(home, pull);
  if (!budget || budget.spent < budget.cap) return undefined;
  const bases = remotesOf(pull.repository, run).map((remote) => `refs/remotes/${remote}/${baseRef}`).filter((ref) => commitOf(run, ref));
  if (!bases.length || !commitOf(run, pull.commit)) return undefined;
  const reader = gitCommitReader(run, () => bases);
  if (reader.inBase(pull.commit)) return undefined;
  if (!landing) return { pull, budget, moving: true };
  const commit = commitOf(run, landing.source);
  if (!commit) return undefined;
  const sameTree = sameTreeIn(run);
  const found = await pushCarry(home, { repository: pull.repository, pr: pull.pr, commit }, (step) => quietStep(reader, step), sameTree);
  const reviewed = found.reviewed.filter((at) => commitOf(run, at));
  const latest = reviewed.at(-1);
  if (found.carried || !latest || mergesSince(run, commit, reviewed)) return undefined;
  const restored = (at: string) => sameTree(at, new Set([latest]), carryLimits.quiet) !== undefined;
  const { from, breaks } = carryBreaks(reader, commit, new Set(reviewed), restored);
  return from ? { pull, budget, branch: landing.branch, commit, from, breaks } : undefined;
}

const spent = ({ pull, budget }: Unread) => `Hedge blocked this push: ${pull.repository}#${pull.pr} has spent its review budget of ${budget.cap} reads at review level ${budget.level}${budget.danger ? " with a danger read" : ""}, `;

const pushAlone = "Hedge blocked this push: a pull request of this repository has spent its review budget and its last read has not reached the base branch, and this command also runs another Git command, which can move a branch or change where the push goes, so Hedge cannot tell which commit the push sends or whether it carries that read. Run the push in a command of its own.";

function refusal(unread: Unread) {
  const { branch = "", commit = "", from = "", breaks = [] } = unread;
  if (unread.moving) return pushAlone;
  const lead = `${spent(unread)}and pushing ${short(commit)} to ${branch} does not carry the last read of ${short(from)}, so hedge proof gate will hold the PR with "HEAD not reviewed".`;
  const named = breaks.length
    ? `The commits that break the carry:\n${breaks.map(({ commit: at, why }) => `- ${short(at)}: ${why}`).join("\n")}`
    : "The commits since the read are more quiet commits than the gate carries a read across.";
  const ways = "Drop each such commit, or revert it exactly with git revert <sha>, so the revert undoes it file for file, and push again. "
    + `In Auto or Full, check a blocker fix before pushing with hedge proof review --scope final --base ${from}. The one closing read also covers a late review bot finding on that head. See hedge proof review --help. `
    + `Or push anyway, with the reason on the push command: ${unreadPushVariable}='<why>' git push <remote> <branch>. The change then stays unread: the gate holds HEAD until a read checks it, and a finding that read leaves open goes under Known issues.`;
  return redactSecrets(`${lead}\n${named}\n${ways}`);
}

export async function carryRisk(command: string, cwd: string, home: string, off?: string): Promise<string | undefined> {
  const moving = runsGitBesidesPush(command, cwd);
  for (const pushed of pushesIn(command, cwd)) {
    if (optedOut(pushed)) continue;
    const pulls = reviewedPulls(home, moving ? pushesTo(pushed) : updates(pushed)).filter((pull) => pull.repository.toLowerCase() !== off);
    if (!pulls.length) continue;
    const run = gitIn(pushed);
    const checks = moving
      ? pulls.map((pull) => ({ pull, landing: undefined }))
      : pushed.landing.flatMap((landing) => pulls.filter(({ pullHead }) => pullHead.branch === landing.branch).map((pull) => ({ pull, landing })));
    for (const { pull, landing } of checks) {
      const unread = await unreadPush(home, pull, landing, run).catch(() => undefined);
      if (unread) return refusal(unread);
    }
  }
  return undefined;
}

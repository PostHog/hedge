import type { Run } from "../../pull-requests/lib/pr-ci.ts";
import { carryLimits, pushCarry, type PushCarry } from "../../pull-requests/lib/proof.ts";
import { baseMergeOnto, remotesOf } from "../../pull-requests/lib/proof-checkout.ts";
import { carryBreaks, conflictMergeReason, gitCommitReader, otherMergeReason, quietStep, sameTreeIn, type CarryBreak } from "../../pull-requests/lib/proof-delta.ts";
import { reviewedPulls, type ReviewedPull } from "../../pull-requests/lib/proof-store.ts";
import { movesRefs, pushesIn, type Landing, type Pushed } from "./git.ts";
import { updates } from "./round.ts";

export const unreadPushVariable = "HEDGE_PUSH_UNREAD";

const short = (commit: string) => commit.slice(0, 12);
const programSettings = "^(merge\\..+\\.driver|merge\\.renormalize|filter\\..+)$";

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

const runsPrograms = (run: Run) => run(["git", "config", "--get-regexp", programSettings]).stdout.trim() !== "";

const reasoned = (reason: string | undefined) => reason !== undefined && reason.trim() !== "" && !/[$`]/.test(reason);

type Unread = { pull: ReviewedPull; branch: string; status: PushCarry; moving?: true; commit?: string; from?: string; breaks?: CarryBreak[] };

async function unreadPush(home: string, pull: ReviewedPull, { branch, source }: Landing, run: Run, moving: boolean): Promise<Unread | undefined> {
  const baseRef = pull.pullHead.baseRef;
  const commit = baseRef && commitOf(run, source);
  if (!baseRef || !commit || runsPrograms(run)) return undefined;
  const bases = remotesOf(pull.repository, run).map((remote) => `refs/remotes/${remote}/${baseRef}`).filter((ref) => commitOf(run, ref));
  if (!bases.length) return undefined;
  const reader = gitCommitReader(run, () => bases);
  const clean = baseMergeOnto(run, () => bases);
  const sameTree = sameTreeIn(run);
  const status = await pushCarry(home, { repository: pull.repository, pr: pull.pr, commit }, { cleanBaseMerge: clean, quietCommit: (step) => quietStep(reader, step), sameTree });
  if (!status || status.spent < status.cap) return undefined;
  if (moving) return { pull, branch, status, moving };
  const latest = status.reviewed.at(-1);
  if (status.carried || !latest || reader.inBase(latest)) return undefined;
  const restored = (at: string) => sameTree(at, new Set([latest]), carryLimits.quiet) !== undefined;
  const { from, breaks } = carryBreaks(reader, commit, new Set(status.reviewed), { clean, resolved: baseMergeOnto(run, () => bases, true) }, restored);
  if (!from || breaks.some(({ why }) => why === otherMergeReason)) return undefined;
  return { pull, branch, status, commit, from, breaks };
}

const budget = ({ pull, status }: Unread) => `Hedge blocked this push: ${pull.repository}#${pull.pr} has spent its review budget of ${status.cap} reads at review level ${status.level}, `;

function refusal(unread: Unread) {
  const { pull, branch, commit = "", from = "", breaks = [] } = unread;
  if (unread.moving) return `${budget(unread)}and this command also runs a Git command that moves a branch, so Hedge cannot check that the pushed commit carries the last read. Run the push in a command of its own.`;
  const lead = `${budget(unread)}and pushing ${short(commit)} to ${branch} does not carry the last read of ${short(from)}, so hedge proof gate will hold the PR with "HEAD not reviewed".`;
  const named = breaks.length
    ? `The commits that break the carry:\n${breaks.map(({ commit: at, why }) => `- ${short(at)}: ${why}`).join("\n")}`
    : "The commits since the read are more quiet commits or base merges than the gate carries a read across.";
  const conflict = breaks.length === 1 && breaks[0]!.why === conflictMergeReason
    ? ` For a merge of the base with a conflict resolution, run its own final read before the push: hedge proof review --repo ${pull.repository} --pr ${pull.pr} --scope final --base <the last reviewed commit>, which counts against no cap.`
    : "";
  const ways = `Drop each such commit, or revert one that is not a merge exactly with git revert <sha>, so the revert undoes it file for file, and push again.${conflict} `
    + `Or push anyway, with the reason on the push command: ${unreadPushVariable}='<why>' git push <remote> <branch>. The change then stays unread: the gate holds HEAD until a read checks it, and a finding that read leaves open goes under Known issues.`;
  return `${lead}\n${named}\n${ways}`;
}

export async function carryRisk(command: string, cwd: string, home: string): Promise<string | undefined> {
  const moving = movesRefs(command, cwd);
  for (const pushed of pushesIn(command, cwd)) {
    if (reasoned(pushed.env.get(unreadPushVariable))) continue;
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

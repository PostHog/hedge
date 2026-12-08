import type { Run } from "../../pull-requests/lib/pr-ci.ts";
import { pushCarry, type PushCarry } from "../../pull-requests/lib/proof.ts";
import { baseMergeOnto, remotesOf } from "../../pull-requests/lib/proof-checkout.ts";
import { carryBreaks, conflictMergeReason, gitCommitReader, quietStep, sameTreeIn, type CarryBreak } from "../../pull-requests/lib/proof-delta.ts";
import { reviewedPulls, type ReviewedPull } from "../../pull-requests/lib/proof-store.ts";
import { pushesIn, type Landing, type Pushed } from "./git.ts";
import { updates } from "./round.ts";

export const unreadPushVariable = "HEDGE_PUSH_UNREAD";

const short = (commit: string) => commit.slice(0, 12);

function gitIn({ dir, selectors }: Pushed): Run {
  return (command) => {
    const at = command.indexOf("git");
    const withSelectors = at < 0 ? command : [...command.slice(0, at + 1), ...selectors, ...command.slice(at + 1)];
    const result = Bun.spawnSync(withSelectors, { cwd: dir, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    return { code: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
}

const commitOf = (run: Run, source: string) => {
  const resolved = run(["git", "rev-parse", "--verify", "--quiet", "--end-of-options", `${source}^{commit}`]);
  return resolved.code === 0 ? resolved.stdout.trim() : undefined;
};

type Unread = { pull: ReviewedPull; branch: string; commit: string; status: PushCarry; from?: string; breaks: CarryBreak[] };

async function unreadPush(home: string, pull: ReviewedPull, { branch, source }: Landing, run: Run): Promise<Unread | undefined> {
  const baseRef = pull.pullHead.baseRef;
  const commit = baseRef && commitOf(run, source);
  if (!baseRef || !commit) return undefined;
  const bases = () => remotesOf(pull.repository, run).map((remote) => `refs/remotes/${remote}/${baseRef}`);
  const reader = gitCommitReader(run, bases);
  const clean = baseMergeOnto(run, bases);
  const status = await pushCarry(home, { repository: pull.repository, pr: pull.pr, commit }, { cleanBaseMerge: clean, quietCommit: (step) => quietStep(reader, step), sameTree: sameTreeIn(run) });
  if (!status || status.spent < status.cap || status.carried) return undefined;
  const latest = status.reviewed.at(-1);
  if (!latest || reader.inBase(latest) || !status.reviewed.some((reviewed) => reader.isAncestor(reviewed, commit))) return undefined;
  return { pull, branch, commit, status, ...carryBreaks(reader, commit, new Set(status.reviewed), { clean, resolved: baseMergeOnto(run, bases, true) }) };
}

const breakLine = ({ commit, subject, why }: CarryBreak) => `- ${short(commit)} "${subject}": ${why}`;

function refusal({ pull, branch, commit, status, from, breaks }: Unread) {
  const lead = `Hedge blocked this push: ${pull.repository}#${pull.pr} has spent its review budget of ${status.cap} reads at review level ${status.level}, `
    + `and pushing ${short(commit)} to ${branch} does not carry the last read${from ? ` of ${short(from)}` : ""}, so hedge proof gate will hold the PR with "HEAD not reviewed".`;
  const named = breaks.length
    ? `The commits that break the carry:\n${breaks.map(breakLine).join("\n")}`
    : from ? "The commits since the read are more quiet commits or base merges than the gate carries a read across." : "No commit a read covered is on the history of the commit you push.";
  const conflict = breaks.some(({ why }) => why === conflictMergeReason)
    ? ` For a merge of the base with a conflict resolution, run its own final read before the push: hedge proof review --repo ${pull.repository} --pr ${pull.pr} --scope final --base <the last reviewed commit>, which counts against no cap.`
    : "";
  const ways = `Drop each such commit, or revert it exactly with git revert <sha>, so the revert undoes it file for file, and push again.${conflict} `
    + `Or push anyway, with the reason on the push command: ${unreadPushVariable}='<why>' git push <remote> <branch>. The change then stays unread: the gate holds HEAD until a read checks it, and a finding that read leaves open goes under Known issues.`;
  return `${lead}\n${named}\n${ways}`;
}

export async function carryRisk(command: string, cwd: string, home: string): Promise<string | undefined> {
  for (const pushed of pushesIn(command, cwd)) {
    if (pushed.env.get(unreadPushVariable)?.trim()) continue;
    const run = gitIn(pushed);
    for (const landing of pushed.landing) {
      for (const pull of reviewedPulls(home, (head) => head.branch === landing.branch && updates(pushed)(head))) {
        const unread = await unreadPush(home, pull, landing, run).catch(() => undefined);
        if (unread) return refusal(unread);
      }
    }
  }
  return undefined;
}

import { openRounds, type OpenRound } from "../../pull-requests/lib/proof-store.ts";
import { pushesIn, type Pushed, type ReadRepo, readRepo } from "./git.ts";

const defaultBranches = ["HEAD", "main", "master"];

function gitSays(pushed: Pushed, args: string[]) {
  return Bun.spawnSync(["git", ...pushed.selectors, ...args], { cwd: pushed.dir, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exitCode === 0;
}

const contains = (pushed: Pushed, revision: string, commit: string) => gitSays(pushed, ["merge-base", "--is-ancestor", commit, revision]);

const landed = (pushed: Pushed, commit: string) => defaultBranches.some((branch) => {
  const tip = `refs/remotes/${pushed.remote ?? "origin"}/${branch}`;
  return gitSays(pushed, ["rev-parse", "-q", "--verify", tip]) && contains(pushed, tip, commit);
});

const holds = (pushed: Pushed, round: OpenRound) => pushed.revisions.some((revision) => contains(pushed, revision, round.commit)) && !landed(pushed, round.commit);

const finish = (round: OpenRound) => round.state === "unfinished"
  ? "has no findings yet. Wait for its reviewers with `hedge proof review --wait`, run a failed review again with `hedge proof review`, or save the findings of a review you ran yourself with `hedge proof review-finish`. Then fix or answer each blocker and major finding"
  : `leaves findings ${round.findings.join(", ")} unanswered. Fix each in a local commit, or reject it, and answer each with \`hedge proof respond --repo ${round.repository} --pr ${round.pr} --round ${round.round} <responses.md>\``;

const roundReason = (round: OpenRound, person: string) => `Hedge blocked this push: review round ${round.round} of ${round.repository}#${round.pr} on ${round.commit.slice(0, 12)} ${finish(round)}. `
  + "Batch the whole round locally and push once, in a command of its own, so CI runs once per round. "
  + `If the round is stale or you must push now, stop and ask ${person}.`;

export function roundRisk(command: string, cwd: string, person: string, home: string, read: ReadRepo = readRepo): string | undefined {
  for (const pushed of pushesIn(command, cwd, read)) {
    const open = pushed.repositories.flatMap((repository) => openRounds(home, repository));
    const held = open.find((round) => holds(pushed, round));
    if (held) return roundReason(held, person);
  }
  return undefined;
}

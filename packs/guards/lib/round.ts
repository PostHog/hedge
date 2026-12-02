import { openRounds, type OpenRound } from "../../pull-requests/lib/proof-store.ts";
import { pushesIn, type Pushed, type ReadRepo, readRepo } from "./git.ts";

const updates = (pushed: Pushed) => (round: OpenRound) => pushed.destinations.includes(round.pullHead.branch)
  && (pushed.unplaced || pushed.repositories.some((repository) => repository.toLowerCase() === round.pullHead.repository.toLowerCase()));

const target = (round: OpenRound) => `--repo ${round.repository} --pr ${round.pr}`;

const finish = (round: OpenRound) => round.state === "unreadable"
  ? `has a record Hedge cannot read ${round.path}. Make it readable, then fix or answer each finding that is not minor or nit`
  : round.state === "unfinished"
  ? `has no findings yet. Wait for its reviewers with \`hedge proof review --wait ${target(round)} --round ${round.round}\`, `
    + `run a failed review again with \`hedge proof review ${target(round)} --commit ${round.commit}\`, `
    + `or save the findings of a review you ran yourself with \`hedge proof review-finish ${target(round)} --commit ${round.commit} --round ${round.round} --reviewer <model> <findings.md>\`. `
    + "Then fix or answer each finding that is not minor or nit"
  : `leaves findings ${round.findings.join(", ")} unanswered. Fix each in a local commit, or reject it, and answer each with \`hedge proof respond ${target(round)} --round ${round.round} <responses.md>\``;

const roundReason = (round: OpenRound, person: string) => `Hedge blocked this push: review round ${round.round} of ${round.repository}#${round.pr} on ${round.commit.slice(0, 12)} ${finish(round)}. `
  + "Batch the whole round locally and push once, in a command of its own, so CI runs once per round. "
  + `If the round is stale or you must push now, stop and ask ${person}.`;

export function roundRisk(command: string, cwd: string, person: string, home: string, read: ReadRepo = readRepo): string | undefined {
  const pushes = pushesIn(command, cwd, read).filter((pushed) => pushed.destinations.length > 0 && (pushed.unplaced || pushed.repositories.length > 0));
  if (!pushes.length) return undefined;
  const open = openRounds(home);
  const held = pushes.flatMap((pushed) => open.find(updates(pushed)) ?? [])[0];
  return held ? roundReason(held, person) : undefined;
}

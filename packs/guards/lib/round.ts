import { openRounds, type OpenRound, type PullHead } from "../../pull-requests/lib/proof-store.ts";
import { pushesIn, type Pushed } from "./git.ts";

const named = (pushed: Pushed, head: PullHead) => pushed.repositories.some((repository) => repository.toLowerCase() === head.repository?.toLowerCase());

export const updates = (pushed: Pushed) => (head: PullHead) => pushed.destinations.includes(head.branch) && (pushed.unplaced || head.repository === null || named(pushed, head));

export const pushesTo = (pushed: Pushed) => (head: PullHead) => !pushed.unplaced && named(pushed, head);

const target = (round: OpenRound) => `--repo ${round.repository} --pr ${round.pr}`;

const finish = (round: OpenRound) => round.state === "unreadable"
  ? `has a record Hedge cannot read ${round.path}. Make it readable, then fix or answer each finding that is not minor or nit`
  : round.state === "unfinished"
  ? (round.panel
    ? `has no findings yet. Wait for its reviewers with \`hedge proof review --wait ${target(round)} --round ${round.round}\`, or run a failed review again with \`hedge proof review ${target(round)} --commit ${round.commit}\`. `
    : `has no findings yet. Run a failed review again with \`hedge proof review ${target(round)} --commit ${round.commit}${round.confirmation && round.base ? ` --scope final --base ${round.base}${round.phase ? ` --phase ${round.phase}` : ""}` : ""}\``
      + (round.confirmation ? ". " : `, or save the findings of a review you ran yourself with \`hedge proof review-finish ${target(round)} --commit ${round.commit} --round ${round.round} --reviewer <model> <findings.md>\`. `))
    + "Then fix or answer each finding that is not minor or nit"
  : `leaves findings ${round.findings.join(", ")} unanswered. Fix each in a local commit, or reject it, and answer each with \`hedge proof respond ${target(round)} --round ${round.round} <responses.md>\``;

const roundReason = (round: OpenRound, person: string) => `Hedge blocked this push: review round ${round.round} of ${round.repository}#${round.pr} on ${round.commit.slice(0, 12)} ${finish(round)}. `
  + "Batch the whole round locally and push once, in a command of its own, so CI runs once per round. "
  + `If the round is stale or you must push now, stop and ask ${person}.`;

export function roundRisk(command: string, cwd: string, person: string, home: string): string | undefined {
  const pushes = pushesIn(command, cwd).filter((pushed) => pushed.destinations.length > 0 && (pushed.unplaced || pushed.repositories.length > 0));
  if (!pushes.length) return undefined;
  const held = openRounds(home, (head) => pushes.some((pushed) => updates(pushed)(head)))[0];
  return held ? roundReason(held, person) : undefined;
}

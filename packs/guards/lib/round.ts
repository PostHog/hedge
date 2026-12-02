import { type Damage, openRounds, type OpenRound } from "../../pull-requests/lib/proof-store.ts";
import { githubSlug, pushesIn, type Pushed, type ReadRepo, readRepo } from "./git.ts";

function checkoutRepositories(pushed: Pushed) {
  const result = Bun.spawnSync(["git", ...pushed.selectors, "config", "--get-regexp", "^remote\\..*\\.(push)?url$"], { cwd: pushed.dir, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
  const urls = result.exitCode === 0 ? result.stdout.toString().split("\n").map((line) => line.slice(line.indexOf(" ") + 1)) : [];
  return new Set([...pushed.repositories, ...urls.flatMap((url) => githubSlug(url) ?? [])].map((slug) => slug.toLowerCase()));
}

const updates = (pushed: Pushed) => (round: OpenRound) => round.pullHead !== undefined
  && pushed.destinations.includes(round.pullHead.branch)
  && pushed.repositories.some((repository) => repository.toLowerCase() === round.pullHead!.repository.toLowerCase());

const target = (round: OpenRound) => `--repo ${round.repository} --pr ${round.pr}`;

const finish = (round: OpenRound) => round.state === "unfinished"
  ? `has no findings yet. Wait for its reviewers with \`hedge proof review --wait ${target(round)} --round ${round.round.startsWith("final-") ? "final" : round.round}\`, `
    + `run a failed review again with \`hedge proof review ${target(round)} --commit ${round.commit}\`, `
    + `or save the findings of a review you ran yourself with \`hedge proof review-finish ${target(round)} --commit ${round.commit} --round ${round.round} --reviewer <model> <findings.md>\`. `
    + "Then fix or answer each blocker and major finding"
  : `leaves findings ${round.findings.join(", ")} unanswered. Fix each in a local commit, or reject it, and answer each with \`hedge proof respond ${target(round)} --round ${round.round} <responses.md>\``;

const roundReason = (round: OpenRound, person: string) => `Hedge blocked this push: review round ${round.round} of ${round.repository}#${round.pr} on ${round.commit.slice(0, 12)} ${finish(round)}. `
  + "Batch the whole round locally and push once, in a command of its own, so CI runs once per round. "
  + `If the round is stale or you must push now, stop and ask ${person}.`;

const concerns = (checkout: Set<string>) => (damage: Damage) => damage.repository === undefined || checkout.has(damage.repository.toLowerCase());

export function roundRisk(command: string, cwd: string, person: string, home: string, read: ReadRepo = readRepo): string | undefined {
  const pushes = pushesIn(command, cwd, read).filter((pushed) => pushed.destinations.length > 0);
  if (!pushes.length) return undefined;
  const { open, damaged } = openRounds(home);
  for (const pushed of pushes) {
    const held = open.find(updates(pushed));
    if (held) return roundReason(held, person);
    const damage = damaged.length ? damaged.find(concerns(checkoutRepositories(pushed))) : undefined;
    if (damage) throw new Error(damage.reason);
  }
  return undefined;
}

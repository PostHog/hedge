import { openRounds, type OpenRound } from "../../pull-requests/lib/proof-store.ts";
import { githubSlug, pushesIn, type Pushed, type ReadRepo, readRepo } from "./git.ts";

function git(pushed: Pushed, args: string[]) {
  const result = Bun.spawnSync(["git", ...pushed.selectors, ...args], { cwd: pushed.dir, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
  return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
}

const resolves = (pushed: Pushed, revision: string) => git(pushed, ["rev-parse", "-q", "--verify", `${revision}^{commit}`]) !== undefined;

const contains = (pushed: Pushed, revision: string, commit: string) => git(pushed, ["merge-base", "--is-ancestor", commit, revision]) !== undefined;

function defaultTips(pushed: Pushed) {
  const remotes = (git(pushed, ["remote"]) ?? "").split("\n").filter(Boolean);
  return remotes.flatMap((remote) => [`refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`].find((tip) => resolves(pushed, tip)) ?? []);
}

function remoteRepositories(pushed: Pushed) {
  const urls = (git(pushed, ["config", "--get-regexp", "^remote\\..*\\.(push)?url$"]) ?? "").split("\n").map((line) => line.slice(line.indexOf(" ") + 1));
  return new Set([...pushed.repositories, ...urls.flatMap((url) => githubSlug(url) ?? [])].map((slug) => slug.toLowerCase()));
}

function holdsOf(pushed: Pushed) {
  const sent = pushed.revisions.map((revision) => resolves(pushed, revision) ? revision : "HEAD");
  const tips = defaultTips(pushed);
  const repositories = remoteRepositories(pushed);
  const landed = (round: OpenRound) => tips.some((tip) => contains(pushed, tip, round.commit));
  const onBranch = (round: OpenRound) => round.branch !== undefined && pushed.destinations.includes(round.branch) && repositories.has(round.repository.toLowerCase());
  return (round: OpenRound) => (onBranch(round) || sent.some((revision) => contains(pushed, revision, round.commit))) && !landed(round);
}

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

export function roundRisk(command: string, cwd: string, person: string, home: string, read: ReadRepo = readRepo): string | undefined {
  const pushes = pushesIn(command, cwd, read);
  if (!pushes.length) return undefined;
  const open = openRounds(home);
  if (!open.length) return undefined;
  for (const pushed of pushes) {
    const held = open.find(holdsOf(pushed));
    if (held) return roundReason(held, person);
  }
  return undefined;
}

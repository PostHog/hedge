import { readTurnItems, t3CliRunner, withT3Session, type TurnItem } from "../../base/lib/t3/index.ts";
import { sameThread } from "./decision-ledger.ts";
import { chainOf, t3Threads, type ReadThreads } from "./mode.ts";
import { authorOf, type CiResult, type ProofIdentity } from "./proof.ts";
import { ciOf, readPullRequest, type Run } from "./pr-ci.ts";
import type { Family } from "./proof-models.ts";

export type CheckAnswer = { text: string; driver?: string; run?: string };
export type FinalAnswer = (thread: string) => Promise<CheckAnswer | undefined>;
export type OverrideTrail = { threads: ReadThreads; finalAnswer: FinalAnswer; author: (head: ProofIdentity) => Promise<Family>; ci: (head: ProofIdentity) => CiResult };

const t3ReadMs = 3_000;
const familyOfDriver = new Map<string, Family>([["claudeAgent", "claude"], ["codex", "gpt"]]);

export function finalAnswerOf(items: TurnItem[], thread: string): CheckAnswer | undefined {
  const own = items.filter(({ item }) => item.threadId === thread);
  const latestRun = own.at(-1)?.item.runId;
  if (!latestRun) return undefined;
  const found = own.findLast(({ item }) => item.runId === latestRun && item.type === "assistant_message" && item.phase !== "commentary"
    && item.streaming !== true && item.status === "completed" && Boolean(item.text))?.item;
  return found && { text: found.text!, run: latestRun, ...found.nativeItemRef?.driver ? { driver: found.nativeItemRef.driver } : {} };
}

export const t3FinalAnswer = (home: string): FinalAnswer => (thread) =>
  withT3Session(async (client) => finalAnswerOf(await readTurnItems(client, thread, () => false), thread), { home, ttl: "1m", timeoutMs: t3ReadMs, runCli: t3CliRunner({ timeoutMs: t3ReadMs }) });

export const t3OverrideTrail = (home: string, ci: OverrideTrail["ci"], threads: ReadThreads = t3Threads(home), finalAnswer: FinalAnswer = t3FinalAnswer(home)): OverrideTrail =>
  ({ threads, finalAnswer, author: (head) => authorOf(home, head), ci });

const verdictLine = (verdict: "Approve" | "Reject", { repository, pr, commit }: ProofIdentity) => `${verdict} ${repository}#${pr} at ${commit}`;
const bare = (line: string) => line.trim().replace(/^[`*_]+|[`*_.]+$/g, "").toLowerCase();
function openFenceAfter(lines: string[]) {
  let open: string | undefined;
  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) continue;
    if (!open) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = undefined;
  }
  return open;
}

function verdictOf(answer: string, head: ProofIdentity) {
  const lines = answer.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  if (lines.map(bare).includes(bare(verdictLine("Reject", head)))) return "rejected";
  const last = lines.at(-1);
  const plain = last !== undefined && last === last.trimStart() && openFenceAfter(lines) === undefined;
  return plain && bare(last) === bare(verdictLine("Approve", head)) ? "approved" : undefined;
}

export const ciAtHead = (home: string, run: Run, env: Record<string, string | undefined>, now: () => Date = () => new Date()) => (head: ProofIdentity): CiResult => {
  const ci = ciOf(home, head, run, now(), env);
  try {
    const moved = readPullRequest(head, run).head;
    return moved === head.commit ? ci : { state: "unknown", detail: `the PR's head moved to ${moved} while its CI was read` };
  } catch (error) {
    return { state: "unknown", detail: (error as Error).message };
  }
};

export async function trailProblem(head: ProofIdentity, recorder: string, link: string | undefined, trail: OverrideTrail): Promise<string | undefined> {
  if (!link) return "it names no check thread: record it with --link and the T3 thread of the cross-family check that read the head";
  if (sameThread(link, recorder)) return `its check thread ${link} is this thread: an independent check runs in a thread this thread started, on the family that did not write the PR`;
  const listed = await trail.threads(link);
  const checker = listed.find((thread) => sameThread(thread.id, link));
  if (!checker) return `T3 does not list the check thread ${link}`;
  const chain = await chainOf(checker.id, async () => listed).catch((error: Error) => error);
  if (chain instanceof Error) return `the T3 lineage of the check thread ${link} cannot be read: ${chain.message}`;
  if (!chain[1] || !sameThread(chain[1], recorder)) return `thread ${recorder} did not start the check thread ${link} itself`;
  if (checker.activeRunId) return `the check thread ${link} is still running: wait for its final answer`;
  if (checker.status !== "completed") return `the latest run of the check thread ${link} ended ${checker.status}, not completed: run the check again`;
  const answer = await trail.finalAnswer(checker.id);
  if (!answer) return `the check thread ${link} has no final answer`;
  if (!checker.latestRunId || answer.run !== checker.latestRunId) return `the final answer of the check thread ${link} is not from its latest completed run in T3: run the check again`;
  const author = await trail.author(head);
  const family = answer.driver === undefined ? undefined : familyOfDriver.get(answer.driver);
  if (!family) return `the final answer of the check thread ${link} comes from ${answer.driver ?? "a provider T3 does not name"}, which is neither Claude nor Codex`;
  if (family === author) return `the final answer of the check thread ${link} comes from the ${author} family that wrote the PR; the check must come from the other family`;
  const verdict = verdictOf(answer.text, head);
  if (verdict === "rejected") return `the check thread ${link} rejected ${head.repository}#${head.pr} at ${head.commit}`;
  if (!verdict) return `the final answer of the check thread ${link} does not end with the line "${verdictLine("Approve", head)}": brief the checker to end with that line when it finds no blocker or major at the head, and with "${verdictLine("Reject", head)}" otherwise`;
  const ci = trail.ci(head);
  if (ci.state !== "green") return `CI is not green at the head ${head.commit} (${ci.state}: ${ci.detail})`;
  return undefined;
}

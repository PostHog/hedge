import { readTurnItems, t3CliRunner, withT3Session, type TurnItem } from "../../base/lib/t3/index.ts";
import { sameThread } from "./decision-ledger.ts";
import { chainOf, t3Threads, type ReadThreads } from "./mode.ts";
import { authorOf, type CiResult, type ProofIdentity } from "./proof.ts";
import type { Family } from "./proof-models.ts";

export type CheckAnswer = { text: string; driver?: string };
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
  return found && { text: found.text!, ...found.nativeItemRef?.driver ? { driver: found.nativeItemRef.driver } : {} };
}

export const t3FinalAnswer = (home: string): FinalAnswer => (thread) =>
  withT3Session(async (client) => finalAnswerOf(await readTurnItems(client, thread, () => false), thread), { home, ttl: "1m", timeoutMs: t3ReadMs, runCli: t3CliRunner({ timeoutMs: t3ReadMs }) });

export const t3OverrideTrail = (home: string, ci: OverrideTrail["ci"], threads: ReadThreads = t3Threads(home), finalAnswer: FinalAnswer = t3FinalAnswer(home)): OverrideTrail =>
  ({ threads, finalAnswer, author: (head) => authorOf(home, head), ci });

const verdictLine = (verdict: "Approve" | "Reject", { repository, pr, commit }: ProofIdentity) => `${verdict} ${repository}#${pr} at ${commit}`;
const bare = (line: string) => line.trim().replace(/^[`*_]+|[`*_.]+$/g, "").toLowerCase();
const isFence = (line: string) => /^\s*(`{3,}|~{3,})/.test(line);

function verdictOf(answer: string, head: ProofIdentity) {
  const lines = answer.split("\n").filter((line) => line.trim());
  if (lines.map(bare).includes(bare(verdictLine("Reject", head)))) return "rejected";
  const last = lines.at(-1);
  const inFence = lines.filter(isFence).length % 2 === 1;
  return last && !inFence && bare(last) === bare(verdictLine("Approve", head)) ? "approved" : undefined;
}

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

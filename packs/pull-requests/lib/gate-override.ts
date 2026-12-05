import { readTurnItems, withT3Session, type TurnItem } from "../../base/lib/t3/index.ts";
import { sameThread } from "./decision-ledger.ts";
import { chainOf, t3Threads, type ReadThreads } from "./mode.ts";
import { authorOf, type CiResult, type ProofIdentity } from "./proof.ts";
import type { Family } from "./proof-models.ts";

export type FinalAnswer = (thread: string) => Promise<string | undefined>;
export type OverrideTrail = { threads: ReadThreads; finalAnswer: FinalAnswer; author: (head: ProofIdentity) => Promise<Family>; ci: (head: ProofIdentity) => CiResult };

const t3ReadMs = 3_000;

export const finalAnswerOf = (items: TurnItem[]) =>
  items.findLast(({ item }) => item.type === "assistant_message" && item.phase === "final_answer" && item.streaming !== true && Boolean(item.text))?.item.text;

export const t3FinalAnswer = (home: string): FinalAnswer => (thread) =>
  withT3Session(async (client) => finalAnswerOf(await readTurnItems(client, thread, () => false)), { home, ttl: "1m", timeoutMs: t3ReadMs });

export const t3OverrideTrail = (home: string, ci: OverrideTrail["ci"], threads: ReadThreads = t3Threads(home), finalAnswer: FinalAnswer = t3FinalAnswer(home)): OverrideTrail =>
  ({ threads, finalAnswer, author: (head) => authorOf(home, head), ci });

export const approvalLine = (commit: string) => `Approve ${commit}`;
const verdictOf = (answer: string, commit: string) => {
  const lines = answer.split("\n").map((line) => line.trim().replace(/^[`*_]+|[`*_.]+$/g, ""));
  if (lines.some((line) => line.toLowerCase() === `reject ${commit}`)) return "rejected";
  return lines.includes(approvalLine(commit)) ? "approved" : undefined;
};

const familyOfModel = (model: string | undefined): Family | undefined => model?.startsWith("claude") ? "claude" : model?.startsWith("gpt-") ? "gpt" : undefined;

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
  const author = await trail.author(head);
  const model = checker.modelSelection?.model;
  const family = familyOfModel(model);
  if (!family) return `the check thread ${link} runs ${model ?? "a model T3 does not name"}, which is neither Claude nor GPT`;
  if (family === author) return `the check thread ${link} runs ${model}, of the ${author} family that wrote the PR; the check must come from the other family`;
  const answer = await trail.finalAnswer(checker.id);
  const verdict = answer && verdictOf(answer, head.commit);
  if (verdict === "rejected") return `the check thread ${link} rejected the head ${head.commit}`;
  if (!verdict) return `the final answer of the check thread ${link} has no line "${approvalLine(head.commit)}": brief the checker to end with that line when it finds no blocker or major at the head, and with "Reject ${head.commit}" otherwise`;
  const ci = trail.ci(head);
  if (ci.state !== "green") return `CI is not green at the head ${head.commit} (${ci.state}: ${ci.detail})`;
  return undefined;
}

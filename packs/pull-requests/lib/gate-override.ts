import { readTurnItems, withT3Session, type TurnItem } from "../../base/lib/t3/index.ts";
import { sameThread } from "./decision-ledger.ts";
import { chainOf, t3Threads, type ReadThreads } from "./mode.ts";
import { authorOf, type ProofIdentity } from "./proof.ts";
import type { Family } from "./proof-models.ts";

export type FinalAnswer = (thread: string) => Promise<string | undefined>;
export type OverrideTrail = { threads: ReadThreads; finalAnswer: FinalAnswer; author: (head: ProofIdentity) => Promise<Family> };

const t3ReadMs = 3_000;

export const finalAnswerOf = (items: TurnItem[]) =>
  items.findLast(({ item }) => item.type === "assistant_message" && item.phase === "final_answer" && item.streaming !== true && Boolean(item.text))?.item.text;

export const t3FinalAnswer = (home: string): FinalAnswer => (thread) =>
  withT3Session(async (client) => finalAnswerOf(await readTurnItems(client, thread, () => false)), { home, ttl: "1m", timeoutMs: t3ReadMs });

export const t3OverrideTrail = (home: string, threads: ReadThreads = t3Threads(home), finalAnswer: FinalAnswer = t3FinalAnswer(home)): OverrideTrail =>
  ({ threads, finalAnswer, author: (head) => authorOf(home, head) });

const familyOfModel = (model: string | undefined): Family | undefined => model?.startsWith("claude") ? "claude" : model?.startsWith("gpt-") ? "gpt" : undefined;

export async function trailProblem(head: ProofIdentity, recorder: string, link: string | undefined, trail: OverrideTrail): Promise<string | undefined> {
  if (!link) return "it names no check thread: record it with --link and the T3 thread of the cross-family check that read the head";
  if (sameThread(link, recorder)) return `its check thread ${link} is this thread: an independent check runs in a thread this thread started, on the family that did not write the PR`;
  const listed = await trail.threads(link);
  const checker = listed.find((thread) => sameThread(thread.id, link));
  if (!checker) return `T3 does not list the check thread ${link}`;
  const chain = await chainOf(checker.id, async () => listed).catch((error: Error) => error);
  if (chain instanceof Error) return `the T3 lineage of the check thread ${link} cannot be read: ${chain.message}`;
  if (!chain.slice(1).some((id) => sameThread(id, recorder))) return `thread ${recorder} did not start the check thread ${link}`;
  const author = await trail.author(head);
  const model = checker.modelSelection?.model;
  const family = familyOfModel(model);
  if (!family) return `the check thread ${link} runs ${model ?? "a model T3 does not name"}, which is neither Claude nor GPT`;
  if (family === author) return `the check thread ${link} runs ${model}, of the ${author} family that wrote the PR; the check must come from the other family`;
  const answer = await trail.finalAnswer(checker.id);
  if (!answer?.includes(head.commit)) return `the final answer of the check thread ${link} does not name the head ${head.commit}: ask the checker to name the full head it read`;
  return undefined;
}

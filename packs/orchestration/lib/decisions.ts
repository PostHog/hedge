import {
  descendants, fetchDiscussionFromGitHub, fetchIssueFromGitHub, issueLink, mapRef, proseLines, splitRepository, tableCell,
  type Comment, type FetchDiscussion, type FetchIssue, type MapIo, type MapRef, type Ticket,
} from "./wayfinder.ts";

const usage = "Usage: hedge decisions <map URL | owner/repo#number | number>";
const whoByMark: Record<string, string> = {
  "👤": "👤 Human", "👍": "👍 Accepted default", "🤖": "🤖 Agent", "✅": "✅ Old mark (retired 2026-11-13)",
};
const oldMark = whoByMark["✅"]!;
const humanMarks = ["👤", "👍"] as const;
const whoOrder = Object.values(whoByMark);
const decisionLine = /^\s*[-*]\s*(👤|👍|🤖|✅)️?[\u{1F3FB}-\u{1F3FF}]?\s+\*\*(.+?)\*\*\s*(\S.*?)\s*$/u;

type Decision = { question: string; answer: string; who: string; where: string; at: string };

export async function readDecisions(ref: MapRef, fetchIssue: FetchIssue, fetchDiscussion: FetchDiscussion): Promise<string> {
  const map = await fetchIssue(ref.owner, ref.repo, ref.number);
  const mapDiscussion = await fetchDiscussion(ref.owner, ref.repo, ref.number);
  const closed = (await descendants(map, fetchIssue)).filter((ticket) => ticket.state !== "OPEN");
  const ticketDecisions: Decision[] = [];
  for (const ticket of closed) ticketDecisions.push(...await decisionsOnTicket(ticket, fetchDiscussion));
  const decisions = byWho(newestPerQuestion([
    ...decisionsIn(mapDiscussion.body, `[map #${ref.number}](${issueLink(ref)})`, ""),
    ...decisionsInComments(mapDiscussion.comments, "map"),
    ...ticketDecisions,
  ]));
  return [...table(decisions), "", involvement(decisions)].join("\n");
}

async function decisionsOnTicket(ticket: Ticket, fetchDiscussion: FetchDiscussion): Promise<Decision[]> {
  const [owner, repo] = splitRepository(ticket.repository);
  return decisionsInComments((await fetchDiscussion(owner, repo, ticket.number)).comments, `#${ticket.number}`);
}

function decisionsInComments(comments: Comment[], label: string): Decision[] {
  return comments.flatMap((comment) => decisionsIn(comment.body, `[${label}](${comment.url})`, comment.updatedAt ?? comment.createdAt));
}

function decisionsIn(text: string, where: string, at: string): Decision[] {
  return proseLines(text).flatMap((line) => {
    const match = line.match(decisionLine);
    if (!match || (match[1] === "✅" && !match[2]!.trim().endsWith("?"))) return [];
    return [{ who: whoByMark[match[1]!]!, question: match[2]!, answer: match[3]!, where, at }];
  });
}

function newestPerQuestion(decisions: Decision[]): Decision[] {
  const byQuestion = new Map<string, Decision>();
  const oldestFirst = decisions.toSorted((left, right) => left.at.localeCompare(right.at));
  for (const decision of oldestFirst) {
    const question = decision.question.trim().toLowerCase();
    const kept = byQuestion.get(question);
    if (kept && kept.who !== oldMark && decision.who === oldMark) continue;
    if (kept?.who === oldMark && decision.who !== oldMark) byQuestion.delete(question);
    byQuestion.set(question, decision);
  }
  return [...byQuestion.values()];
}

function byWho(decisions: Decision[]): Decision[] {
  return decisions.toSorted((left, right) => whoOrder.indexOf(left.who) - whoOrder.indexOf(right.who));
}

function table(decisions: Decision[]): string[] {
  if (!decisions.length) return ["No load-bearing decisions."];
  return ["| Question | Answer | Who | Where |", "| --- | --- | --- | --- |", ...decisions.map(row)];
}

function row({ question, answer, who, where }: Decision): string {
  return `| ${tableCell(question)} | ${tableCell(answer)} | ${who} | ${where} |`;
}

function involvement(decisions: Decision[]): string {
  const counts = humanMarks.map((mark) => ({ mark, amount: decisions.filter((decision) => decision.who === whoByMark[mark]).length }));
  const total = counts.reduce((sum, { amount }) => sum + amount, 0);
  if (!total) return "Involvement: no human decisions.";
  return `Involvement: ${total} human decision${total === 1 ? "" : "s"}, ${counts.filter(({ amount }) => amount).map(({ mark, amount }) => `${amount} ${mark}`).join(" and ")}.`;
}

export async function runDecisions(args: string[], io: MapIo): Promise<number> {
  if (args.length !== 1) throw new Error(usage);
  io.print(await readDecisions(mapRef(args[0]!, usage, io.tracker), io.fetchIssue ?? fetchIssueFromGitHub, io.fetchDiscussion ?? fetchDiscussionFromGitHub));
  return 0;
}

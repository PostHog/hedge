import { descendants, fetchIssueFromGitHub, gh, mapRef, parked, ticketType, type Blocker, type FetchIssue, type MainState, type MapIo, type MapRef, type ReadMain, type Ticket } from "./wayfinder.ts";

const usage = "Usage: hedge frontier <map URL | owner/repo#number | number>";
const codeRepo = /^\W*Code repo:\W*([\w.-]+\/[\w.-]+)/im;
const red = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

type CheckRun = { id: number; name: string; status: string; conclusion: string | null; head_sha: string };

export const readMainFromGitHub: ReadMain = async (map) => {
  let repository = `${map.owner}/${map.repo}`;
  try {
    repository = (await gh(["api", `repos/${repository}/issues/${map.number}`, "--jq", ".body // \"\""])).match(codeRepo)?.[1] ?? repository;
    const branch = await gh(["api", `repos/${repository}`, "--jq", ".default_branch"]);
    const runs = (await gh(["api", "--paginate", `repos/${repository}/commits/${branch}/check-runs?per_page=100`, "--jq", ".check_runs[] | {id, name, status, conclusion, head_sha}"]))
      .split("\n").filter(Boolean).map((line) => JSON.parse(line) as CheckRun);
    const newest = [...runs.reduce((kept, run) => (kept.get(run.name)?.id ?? -1) < run.id ? kept.set(run.name, run) : kept, new Map<string, CheckRun>()).values()];
    return { repository, branch, sha: runs[0]?.head_sha ?? "", failed: newest.filter((run) => run.status === "completed" && red.has(run.conclusion ?? "")).map((run) => run.name) };
  } catch (error) {
    return { repository, unread: (error as Error).message };
  }
};

export async function readFrontier(ref: MapRef, fetchIssue: FetchIssue, readMain: ReadMain): Promise<string> {
  const map = await fetchIssue(ref.owner, ref.repo, ref.number);
  const tickets = await descendants(map, fetchIssue);
  const open = tickets.filter((ticket) => ticket.state === "OPEN");
  const isParked = (ticket: Ticket) => ticket.labels.includes(parked);
  const claimed = open.filter((ticket) => ticket.assignees.length && !isParked(ticket));
  const unclaimed = open.filter((ticket) => !ticket.assignees.length && !isParked(ticket));
  const sections: [string, Ticket[]][] = [
    ["Frontier, open, unblocked, and unclaimed, in map order:", unclaimed.filter((ticket) => !openBlockers(ticket).length)],
    ["Claimed:", claimed],
    ["Parked, awaiting the human:", open.filter(isParked)],
    ["Blocked:", unclaimed.filter((ticket) => openBlockers(ticket).length)],
  ];
  const closed = tickets.filter((ticket) => ticket.state !== "OPEN");
  const main: MainState | undefined = sections[0]![1].length ? await readMain(ref) : undefined;
  const mainRed = main && "failed" in main && main.failed.length ? `${main.branch} red at ${main.sha.slice(0, 7)}: ${main.failed.join(", ")}` : "";
  return [
    `Map ${ref.owner}/${ref.repo}#${ref.number}: ${map.title} (${open.length} open, ${closed.length} closed)`,
    ...(main && "unread" in main ? [`Could not read the checks of ${main.repository}'s default branch: ${main.unread}`] : []),
    "",
    ...sections.flatMap(([heading, list], index) => list.length || index === 0
      ? [heading, ...(list.length ? list.map((ticket) => `  ${line(ticket, map.repository, index === 0 ? mainRed : "")}`) : ["  none"])] : []),
    ...(closed.length ? [`Closed: ${closed.map((ticket) => `#${ticket.number}`).join(" ")}`] : []),
  ].join("\n");
}

function openBlockers(ticket: Ticket): Blocker[] {
  return ticket.blockedBy.filter((blocker) => blocker.state === "OPEN");
}

function line(ticket: Ticket, mapRepository: string, mainRed: string): string {
  const name = (blocker: Blocker) => blocker.repository === mapRepository ? `#${blocker.number}` : `${blocker.repository}#${blocker.number}`;
  const notes = [
    ticket.parent ? `under #${ticket.parent}` : "",
    openBlockers(ticket).length ? `blocked by ${openBlockers(ticket).map(name).join(", ")}` : "",
    mainRed,
  ].filter(Boolean);
  const head = [`#${ticket.number}`, ticketType(ticket), ...ticket.assignees.map((login) => `@${login}`)].filter(Boolean).join(" ");
  return `${head}: ${ticket.title}${notes.length ? ` (${notes.join(", ")})` : ""}`;
}

export async function runFrontier(args: string[], io: MapIo): Promise<number> {
  if (args.length !== 1) throw new Error(usage);
  io.print(await readFrontier(mapRef(args[0]!, usage, io.tracker), io.fetchIssue ?? fetchIssueFromGitHub, io.readMain ?? readMainFromGitHub));
  return 0;
}

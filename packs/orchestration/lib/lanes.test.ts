import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { startT3Stub, ToolRefusal, type T3Fixture, type T3Stub } from "../../base/lib/t3/testing.ts";
import { linkedEnvironment, linkedItem, linkedThread, linkedTools, minutesAgo, now, shellThread } from "./testing.ts";
import { needsHuman, runLanes } from "./lanes.ts";
import type { Discussion, IssueNode } from "./wayfinder.ts";

const command = join(import.meta.dir, "..", "commands", "lanes.ts");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function stub(fixture: T3Fixture): Promise<T3Stub> {
  const started = await startT3Stub(fixture);
  cleanups.push(() => started.stop());
  return started;
}

type Ticket = { number: number; thread?: string; state?: string; labels?: string[]; assignees?: string[] };

const tickets: Ticket[] = [
  { number: 2, thread: "mcp:local-lane" },
  { number: 3, thread: "mcp:linked-stalled" },
  { number: 4, thread: "mcp:linked-waiting" },
  { number: 5, thread: "mcp:linked-archived" },
  { number: 6, thread: "linked-finished" },
  { number: 7, thread: "mcp:nowhere" },
  { number: 8, thread: "mcp:linked-busy" },
  { number: 9, thread: "mcp:linked-finished", state: "CLOSED" },
  { number: 10, thread: "mcp:linked-finished", labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
  { number: 11, thread: "mcp:local-grilling", labels: ["wayfinder:grilling"] },
  { number: 12, labels: ["wayfinder:implement", "wayfinder:awaiting-human"], assignees: [] },
  { number: 13, thread: "mcp:linked-archived", labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
  { number: 14, thread: "mcp:linked-waiting", labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
  { number: 15, thread: "mcp:nowhere", labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
];

function issue(ticket: Ticket): IssueNode {
  return {
    number: ticket.number, title: `Ticket ${ticket.number}`, state: ticket.state ?? "OPEN", repository: "acme/maps",
    assignees: ticket.assignees ?? ["someone"], labels: ticket.labels ?? ["wayfinder:task"], blockedBy: [], childCount: 0, children: [],
  };
}

function discussion(ticket: Ticket): Discussion {
  const body = `<!-- orchestration-wayfinder-dispatch -->\nDispatched.\nThread: \`${ticket.thread}\``;
  return { body: "", comments: ticket.thread ? [{ author: "someone", body, url: `https://github.com/acme/maps/issues/${ticket.number}#c`, createdAt: minutesAgo(500) }] : [] };
}

const map: IssueNode = { ...issue({ number: 1, labels: ["wayfinder:map"] }), childCount: tickets.length, children: tickets.map(issue) };

const fixture: T3Fixture = {
  shell: {
    projects: [],
    threads: [
      shellThread("mcp:local-lane", { status: "completed", latestRunCompletedAt: minutesAgo(20) }),
      shellThread("mcp:local-grilling", { status: "completed", latestRunCompletedAt: minutesAgo(20) }),
    ],
  },
  turnItems: {
    "mcp:local-lane": [
      { item: { type: "user_message", text: "Go", startedAt: minutesAgo(60) } },
      { item: { type: "assistant_message", text: "I stopped here.\n**NEEDS_HUMAN: pick a name**", startedAt: minutesAgo(20) } },
    ],
  },
  links: [linkedEnvironment],
  tools: linkedTools([
    linkedThread("mcp:linked-stalled", { status: "running", updatedAt: minutesAgo(45) }),
    linkedThread("mcp:linked-waiting", { status: "waiting", updatedAt: minutesAgo(1), pendingRequestCount: 1 }),
    linkedThread("mcp:linked-archived", { archived: true }),
    linkedThread("mcp:linked-finished", { status: "completed", items: [linkedItem("user_message", "Go"), linkedItem("assistant_message", "All done.\nNEEDS_HUMAN: is a quote here, not at the end\nDone.")] }),
    linkedThread("mcp:linked-busy", { status: "completed", updatedAt: minutesAgo(200) }),
    linkedThread("mcp:linked-busy-child", { status: "running", parentThreadId: "mcp:linked-busy", updatedAt: minutesAgo(3) }),
  ]),
};

const expected = (host: string) => [
  "Lanes of acme/maps#1 that need attention:",
  `  #2 task needs the human: pick a name. Ask them with the question tool, then send the answer to its thread. Thread mcp:local-lane on ${host}.`,
  "  #3 task stalled: running with no activity for 45m. Read its thread, and stop it when it is past its cap. Thread mcp:linked-stalled on devbox-2.",
  "  #4 task blocked: waits on an approval or an answer nobody sees in thread mcp:linked-waiting. Thread mcp:linked-waiting on devbox-2.",
  "  #5 task gone: its thread is archived or deleted. Reconcile the ticket as an orphaned lane. Thread mcp:linked-archived on devbox-2.",
  "  #6 task finished: ended its turn with the ticket open. Read its result and act on it. Thread linked-finished on devbox-2.",
  "  #7 task gone: no box has its thread mcp:nowhere. Reconcile the ticket as an orphaned lane.",
  "  #10 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread. Thread mcp:linked-finished on devbox-2.",
  "  #12 implement parked: waits on the human, and no lane record names its thread. Read its park comment and ask them with the question tool, then reconcile the ticket as an orphaned lane and give the answer to its successor.",
  "  #13 task parked: waits on the human, and its thread is archived or deleted. Read its park comment and ask them with the question tool, then reconcile the ticket as an orphaned lane and give the answer to its successor. Thread mcp:linked-archived on devbox-2.",
  "  #14 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread. It also waits on an approval or an answer nobody sees in thread mcp:linked-waiting. Thread mcp:linked-waiting on devbox-2.",
  "  #15 task parked: waits on the human, and no box has its thread mcp:nowhere. Read its park comment and ask them with the question tool, then reconcile the ticket as an orphaned lane and give the answer to its successor.",
];

test("hedge lanes finds each lane on this machine or a linked environment and names the ones that need the conductor", async () => {
  const t3 = await stub(fixture);
  const lines: string[] = [];
  const fetchIssue = async (_owner: string, _repo: string, number: number) => (number === 1 ? map : issue(tickets.find((ticket) => ticket.number === number)!));
  const fetchDiscussion = async (_owner: string, _repo: string, number: number) => discussion(tickets.find((ticket) => ticket.number === number)!);

  const code = await runLanes(["https://github.com/acme/maps/issues/1"], { home: t3.home, host: "this-box", now, fetchIssue, fetchDiscussion, print: (line) => lines.push(line) });

  expect(lines.join("\n")).toBe(expected("this-box").join("\n"));
  expect(code).toBe(1);
  expect(t3.toolCalls.every(({ args }) => args.environmentId === "env-linked")).toBe(true);
});

test("hedge lanes runs as a pack command against GitHub through gh and the local T3 server", async () => {
  const t3 = await stub({ ...fixture, tools: linkedTools([linkedThread("mcp:linked-finished", { status: "completed", items: [linkedItem("assistant_message", "Done.")] })]) });
  const bin = join(t3.home, "bin");
  await mkdir(bin);
  const graph = (value: unknown) => JSON.stringify({ data: { repository: { issue: value } } });
  const graphIssue = (node: IssueNode): Record<string, unknown> => ({
    number: node.number, title: node.title, state: node.state, repository: { nameWithOwner: node.repository },
    assignees: { nodes: node.assignees.map((login) => ({ login })) }, labels: { nodes: node.labels.map((name) => ({ name })) },
    blockedBy: { nodes: [] }, subIssuesSummary: { total: node.childCount }, subIssues: { nodes: node.children.map(graphIssue) },
  });
  const graphDiscussion = (value: Discussion) => ({ body: value.body, comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: value.comments.map(({ author, ...rest }) => ({ author: { login: author }, ...rest })) } });
  const shown = [{ number: 2, thread: "mcp:local-lane" }, { number: 6, thread: "linked-finished" }];
  await writeFile(join(bin, "issue-1.json"), graph(graphIssue({ ...map, childCount: 2, children: shown.map(issue) })));
  for (const ticket of shown) await writeFile(join(bin, `discussion-${ticket.number}.json`), graph(graphDiscussion(discussion(ticket))));
  await writeFile(join(bin, "gh"), `#!/bin/sh
for arg; do case "$arg" in number=*) number=\${arg#number=} ;; *subIssues*) kind=issue ;; esac; done
cat "$(dirname "$0")/\${kind:-discussion}-$number.json"
`);
  await chmod(join(bin, "gh"), 0o755);

  const child = Bun.spawn(["bun", command, "acme/maps#1", "--stall", "60"], { env: { ...Bun.env, HOME: t3.home, PATH: `${bin}:${Bun.env.PATH}`, HEDGE_SETTINGS: "{}" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  expect(stderr).toBe("");
  expect(stdout).toBe(`${[expected(hostname())[0], expected(hostname())[1], expected(hostname())[5]].join("\n")}\n`);
  expect(code).toBe(1);
});

async function laneReport(fixture: T3Fixture, laneTickets: Ticket[]) {
  const t3 = await stub(fixture);
  const lines: string[] = [];
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map(issue) };
  const code = await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(laneTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => discussion(laneTickets.find((ticket) => ticket.number === number)!),
  });
  return { code, output: lines.join("\n"), t3 };
}

test("a linked environment that fails to read a lane is named as not answering, and the lane is not called gone", async () => {
  const tools = linkedTools([linkedThread("mcp:linked-flaky", { status: "completed" })]);
  const { code, output } = await laneReport({ shell: { projects: [], threads: [] }, links: [linkedEnvironment], tools(name, args) {
    if (name === "t3_thread_read") throw new ToolRefusal("orchestration_error", "The linked environment answered HTTP 503.");
    return tools(name, args);
  } }, [{ number: 2, thread: "mcp:linked-flaky" }]);

  expect(output).toBe("devbox-2 did not answer: The linked environment answered HTTP 503.");
  expect(code).toBe(1);
});

test("a lane's final message longer than one read still shows the ask on its last line", async () => {
  const long = `${"x".repeat(60_000)}\nNEEDS_HUMAN: pick a region`;
  const { output, t3 } = await laneReport({ shell: { projects: [], threads: [] }, links: [linkedEnvironment], tools: linkedTools([
    linkedThread("mcp:linked-long", { status: "completed", itemCount: 60, items: [
      ...Array.from({ length: 58 }, (_, index) => linkedItem("tool_call", `step ${index}`, { itemId: `step-${index}` })),
      linkedItem("user_message", "Go", { itemId: "ask" }), linkedItem("assistant_message", long, { itemId: "final" }),
    ] }),
  ]) }, [{ number: 2, thread: "mcp:linked-long" }]);

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task needs the human: pick a region. Ask them with the question tool, then send the answer to its thread. Thread mcp:linked-long on devbox-2.");
  expect(t3.toolCalls.filter(({ name, args }) => name === "t3_thread_read" && args.itemId).map(({ args }) => [args.itemId, args.textOffset])).toEqual([["final", 50_000]]);
});

test("hedge lanes refuses a bad map or stall, and says when no lane needs attention", async () => {
  const t3 = await stub({ shell: { projects: [], threads: [] } });
  const io = { home: t3.home, host: "this-box", now, print: () => {}, fetchIssue: async () => ({ ...map, children: [] }), fetchDiscussion: async () => ({ body: "", comments: [] }) };
  const usage = "Usage: hedge lanes <map URL | owner/repo#number> [--stall minutes]";
  await expect(runLanes([], io)).rejects.toThrow(usage);
  await expect(runLanes(["acme/maps#1", "--stall", "soon"], io)).rejects.toThrow(usage);
  await expect(runLanes(["not a map"], io)).rejects.toThrow(usage);
  const lines: string[] = [];
  expect(await runLanes(["acme/maps#1"], { ...io, print: (line) => lines.push(line) })).toBe(0);
  expect(lines).toEqual(["No lane of acme/maps#1 needs attention."]);
});

test("a parked lane still prints when T3 does not answer, with the thread its lane record names", async () => {
  const t3 = await stub({ shell: { projects: [], threads: [] } });
  await t3.stop();
  const parkedTickets: Ticket[] = [{ number: 2, thread: "mcp:parked", labels: ["wayfinder:task", "wayfinder:awaiting-human"] }, { number: 3, thread: "mcp:working" }];
  const laneMap = { ...map, childCount: parkedTickets.length, children: parkedTickets.map(issue) };
  const lines: string[] = [];

  const code = await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(parkedTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => discussion(parkedTickets.find((ticket) => ticket.number === number)!),
  });

  expect(code).toBe(1);
  expect(lines.join("\n").split("\n").slice(0, 2)).toEqual([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread once T3 shows it. Thread mcp:parked.",
  ]);
  expect(lines.join("\n").split("\n")).toHaveLength(3);
});

test("a parked lane on a linked machine keeps its thread and host when the local snapshot fails", async () => {
  const { code, output } = await laneReport({
    shell: { projects: [], threads: [] }, links: [linkedEnvironment],
    loseAnswer: (tag) => tag === "orchestration.getArchivedShellSnapshot",
    tools: linkedTools([linkedThread("mcp:parked", { status: "completed", items: [linkedItem("assistant_message", "NEEDS_HUMAN: pick a region")] })]),
  }, [{ number: 2, thread: "mcp:parked", labels: ["wayfinder:task", "wayfinder:awaiting-human"] }]);

  const lines = output.split("\n");
  expect(lines.slice(0, 2)).toEqual([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread. Thread mcp:parked on devbox-2.",
  ]);
  expect(lines.slice(2)).toEqual(["this-box did not answer: T3 closed the connection"]);
  expect(code).toBe(1);
});

test("a parked ticket whose discussion GitHub fails to give prints its own line, and the other lanes still print", async () => {
  const t3 = await stub(fixture);
  const laneTickets: Ticket[] = [{ number: 2, labels: ["wayfinder:task", "wayfinder:awaiting-human"], assignees: [] }, { number: 4, thread: "mcp:linked-waiting" }];
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map(issue) };
  const lines: string[] = [];

  const code = await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(laneTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => {
      if (number === 2) throw new Error("GitHub answered HTTP 503");
      return discussion(laneTickets.find((ticket) => ticket.number === number)!);
    },
  });

  expect(lines.join("\n")).toBe([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human, and its lane records could not be read: GitHub answered HTTP 503. Run hedge lanes again before you send the answer anywhere.",
    "  #4 task blocked: waits on an approval or an answer nobody sees in thread mcp:linked-waiting. Thread mcp:linked-waiting on devbox-2.",
  ].join("\n"));
  expect(code).toBe(1);
});

test("a parked ticket trusts only a lane record its assignee wrote", async () => {
  const { output } = await laneReport({ shell: { projects: [], threads: [] }, links: [linkedEnvironment], tools: linkedTools([
    linkedThread("mcp:parked", { status: "completed" }),
  ]) }, [{ number: 2, thread: "mcp:parked", labels: ["wayfinder:task", "wayfinder:awaiting-human"], assignees: ["ada"] }]);

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task parked: waits on the human, and no lane record names its thread. Read its park comment and ask them with the question tool, then reconcile the ticket as an orphaned lane and give the answer to its successor.");
});

test("a later lane record that holds only the marker, a Title: line and PR: lines ends the lane an earlier record named", async () => {
  const t3 = await stub(fixture);
  const laneTickets: Ticket[] = [{ number: 2 }, { number: 3, labels: ["wayfinder:implement", "wayfinder:awaiting-human"] }];
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map(issue) };
  const earlier: Record<number, string> = { 2: "mcp:local-lane", 3: "mcp:linked-finished" };
  const comment = (number: number, body: string, minutes: number) => ({ author: "someone", body, url: `https://github.com/acme/maps/issues/${number}#c${minutes}`, createdAt: minutesAgo(minutes) });
  const lines: string[] = [];

  await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(laneTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => ({ body: "", comments: [
      comment(number, `<!-- orchestration-wayfinder-dispatch -->\nRuntime: T3 Code\nChild thread: ${earlier[number]}\nTitle: implement #${number}: Install the new build`, 50),
      comment(number, `<!-- orchestration-wayfinder-dispatch -->\r\n\r\nTitle: implement #${number}: Install the new build\r\nPR: https://github.com/acme/app/pull/${number}\r\n`, 5),
    ] }),
  });

  expect(lines.join("\n")).toBe("Lanes of acme/maps#1 that need attention:\n  #3 implement parked: waits on the human, and no lane record names its thread. Read its park comment and ask them with the question tool, then reconcile the ticket as an orphaned lane and give the answer to its successor.");
});

test("a lane record is a comment that starts with the marker, so an indented example or a marker later in a comment is no record", async () => {
  const t3 = await stub(fixture);
  const laneTickets: Ticket[] = [{ number: 2 }, { number: 3 }];
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map(issue) };
  const marker = "<!-- orchestration-wayfinder-dispatch -->";
  const comment = (number: number, body: string, minutes: number) => ({ author: "someone", body, url: `https://github.com/acme/maps/issues/${number}#c${minutes}`, createdAt: minutesAgo(minutes) });
  const comments: Record<number, ReturnType<typeof comment>[]> = {
    2: [
      comment(2, `${marker}\nChild thread: mcp:local-lane\nTitle: implement #2: Ship`, 50),
      comment(2, `A record looks like this:\n\n    ${marker}\n    Title: implement #2: Ship\n    PR: https://github.com/acme/app/pull/2`, 5),
    ],
    3: [comment(3, `Dispatched.\n${marker}\nChild thread: mcp:linked-finished`, 50)],
  };
  const lines: string[] = [];

  await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(laneTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => ({ body: "", comments: comments[number]! }),
  });

  expect(lines.join("\n")).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task needs the human: pick a name. Ask them with the question tool, then send the answer to its thread. Thread mcp:local-lane on this-box.");
});

test("a parked lane whose subthread waits on an approval keeps its park question", async () => {
  const { output } = await laneReport({ shell: { projects: [], threads: [] }, links: [linkedEnvironment], tools: linkedTools([
    linkedThread("mcp:parked", { status: "completed", items: [linkedItem("assistant_message", "NEEDS_HUMAN: pick a region")] }),
    linkedThread("mcp:parked-child", { status: "waiting", parentThreadId: "mcp:parked", pendingRequestCount: 1 }),
  ]) }, [{ number: 2, thread: "mcp:parked", labels: ["wayfinder:task", "wayfinder:awaiting-human"] }]);

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread. It also waits on an approval or an answer nobody sees in thread mcp:parked-child. Thread mcp:parked on devbox-2.");
});

test("only the last line of a lane's final message asks for the human", () => {
  expect(needsHuman("Done.\n`NEEDS_HUMAN: choose the region`")).toBe("choose the region");
  expect(needsHuman("NEEDS_HUMAN:")).toBe("no ask given");
  expect(needsHuman("NEEDS_HUMAN: quoted\nDone.")).toBeNull();
});

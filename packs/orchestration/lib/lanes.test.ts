import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { startT3Stub, ToolRefusal, type T3Fixture, type T3Stub } from "../../base/lib/t3/testing.ts";
import { linkedEnvironment, linkedItem, linkedThread, linkedTools, minutesAgo, now, shellThread } from "./testing.ts";
import { needsHuman, runLanes } from "./lanes.ts";
import type { Discussion, FetchDiscussion, IssueNode } from "./wayfinder.ts";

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
  "  #10 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread mcp:linked-finished, or to its successor when that thread is gone.",
  "  #12 implement parked: waits on the human, and no lane record of its assignee names its thread. Read its park comment and ask them with the question tool, then read its comments to find who holds the ticket.",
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

const marker = "<!-- orchestration-wayfinder-dispatch -->";

function record(number: number, body: string, minutes: number, author = "someone") {
  return { author, body, url: `https://github.com/acme/maps/issues/${number}#c${minutes}`, createdAt: minutesAgo(minutes) };
}

async function laneLines(laneTickets: (Ticket & { repository?: string })[], fetchDiscussion: FetchDiscussion) {
  const t3 = await stub(fixture);
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map((ticket) => ({ ...issue(ticket), repository: ticket.repository ?? "acme/maps" })) };
  const lines: string[] = [];
  const code = await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line), fetchDiscussion,
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : laneMap.children.find((ticket) => ticket.number === number)!),
  });
  return { code, output: lines.join("\n") };
}

test("a parked ticket whose latest lane record names no thread is one the conducting thread builds, so its line says to continue it there", async () => {
  const { output } = await laneLines([{ number: 3, labels: ["wayfinder:implement", "wayfinder:awaiting-human"] }], async (_owner, _repo, number) => ({ body: "", comments: [
    record(number, `${marker}\nRuntime: T3 Code\nChild thread: mcp:linked-finished\nTitle: implement #${number}: Install the new build`, 50),
    record(number, `${marker}\r\n\r\nTitle: implement #${number}: Install the new build\r\nPR: https://github.com/acme/app/pull/${number}\r\n`, 5),
  ] }));

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #3 implement parked: waits on the human, and its lane record names no thread, so the thread that conducts the map builds it. Read its park comment and ask them with the question tool, then continue the ticket in that thread.");
});

test("a row names a ticket of another repository with its owner and repository", async () => {
  const { output } = await laneLines([
    { number: 3, repository: "acme/app", labels: ["wayfinder:implement", "wayfinder:awaiting-human"] },
    { number: 4, repository: "acme/app", thread: "mcp:linked-waiting" },
  ], async (owner, repo, number) => (`${owner}/${repo}` === "acme/app" ? discussion({ number, thread: number === 3 ? "mcp:linked-finished" : "mcp:linked-waiting" }) : { body: "", comments: [] }));

  expect(output).toBe([
    "Lanes of acme/maps#1 that need attention:",
    "  acme/app#3 implement parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread mcp:linked-finished, or to its successor when that thread is gone.",
    "  acme/app#4 task blocked: waits on an approval or an answer nobody sees in thread mcp:linked-waiting. Thread mcp:linked-waiting on devbox-2.",
  ].join("\n"));
});

test("a ticket whose comments GitHub fails to give keeps its own line, and the other lanes still print", async () => {
  const { code, output } = await laneLines([
    { number: 2, labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
    { number: 3 },
    { number: 4, thread: "mcp:linked-waiting" },
    { number: 5, thread: "mcp:linked-finished", labels: ["wayfinder:task", "wayfinder:awaiting-human"] },
  ], async (_owner, _repo, number) => {
    if (number < 4) throw new Error("GitHub answered HTTP 503");
    return discussion({ number, thread: number === 4 ? "mcp:linked-waiting" : "mcp:linked-finished" });
  });

  expect(output).toBe([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human, and its lane records could not be read: GitHub answered HTTP 503. Run hedge lanes again before you act on it.",
    "  #3 task unread: its lane records could not be read: GitHub answered HTTP 503. Run hedge lanes again before you act on it.",
    "  #4 task blocked: waits on an approval or an answer nobody sees in thread mcp:linked-waiting. Thread mcp:linked-waiting on devbox-2.",
    "  #5 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread mcp:linked-finished, or to its successor when that thread is gone.",
  ].join("\n"));
  expect(code).toBe(1);
});

test("a lane record is a comment that starts with the marker, so an indented example or a marker later in a comment is no record", async () => {
  const comments: Record<number, ReturnType<typeof record>[]> = {
    2: [
      record(2, `${marker}\nChild thread: mcp:local-lane\nTitle: implement #2: Ship`, 50),
      record(2, `A record looks like this:\n\n    ${marker}\n    Child thread: mcp:nowhere\n    Title: implement #2: Ship`, 5),
    ],
    3: [record(3, `Dispatched.\n${marker}\nChild thread: mcp:linked-finished`, 50)],
  };
  const { output } = await laneLines([{ number: 2 }, { number: 3 }], async (_owner, _repo, number) => ({ body: "", comments: comments[number]! }));

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task needs the human: pick a name. Ask them with the question tool, then send the answer to its thread. Thread mcp:local-lane on this-box.");
});

test("a parked ticket with no lane record of its assignee is not one the conducting thread holds", async () => {
  const { output } = await laneLines([
    { number: 2, thread: "mcp:linked-finished", labels: ["wayfinder:task", "wayfinder:awaiting-human"], assignees: [] },
    { number: 3, thread: "mcp:linked-finished", labels: ["wayfinder:task", "wayfinder:awaiting-human"], assignees: ["ada"] },
  ], async (_owner, _repo, number) => discussion({ number, thread: "mcp:linked-finished" }));

  expect(output).toBe([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human, and no lane record of its assignee names its thread. Read its park comment and ask them with the question tool, then read its comments to find who holds the ticket.",
    "  #3 task parked: waits on the human, and no lane record of its assignee names its thread. Read its park comment and ask them with the question tool, then read its comments to find who holds the ticket.",
  ].join("\n"));
});

test("a parked ticket takes its thread only from a lane record its assignee wrote", async () => {
  const { output } = await laneLines([{ number: 2, labels: ["wayfinder:task", "wayfinder:awaiting-human"], assignees: ["ada"] }], async (_owner, _repo, number) => ({ body: "", comments: [
    record(number, `${marker}\nChild thread: mcp:linked-finished\nTitle: task #2: Ship`, 50, "ada"),
    record(number, `${marker}\nChild thread: mcp:linked-archived\nTitle: task #2: Ship`, 5),
  ] }));

  expect(output).toBe("Lanes of acme/maps#1 that need attention:\n  #2 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread mcp:linked-finished, or to its successor when that thread is gone.");
});

test("parked tickets print from GitHub alone when T3 does not answer", async () => {
  const t3 = await stub({ shell: { projects: [], threads: [] } });
  await t3.stop();
  const laneTickets: Ticket[] = [{ number: 2, thread: "mcp:parked", labels: ["wayfinder:task", "wayfinder:awaiting-human"] }, { number: 3, labels: ["wayfinder:task", "wayfinder:awaiting-human"] }];
  const laneMap = { ...map, childCount: laneTickets.length, children: laneTickets.map(issue) };
  const lines: string[] = [];

  const code = await runLanes(["acme/maps#1"], {
    home: t3.home, host: "this-box", now, print: (line) => lines.push(line),
    fetchIssue: async (_owner, _repo, number) => (number === 1 ? laneMap : issue(laneTickets.find((ticket) => ticket.number === number)!)),
    fetchDiscussion: async (_owner, _repo, number) => ({ body: "", comments: [record(number, `${marker}\n${number === 2 ? "Child thread: mcp:parked\n" : ""}Title: task #${number}: Ship`, 5)] }),
  });

  expect(lines.join("\n")).toBe([
    "Lanes of acme/maps#1 that need attention:",
    "  #2 task parked: waits on the human. Read its park comment and ask them with the question tool, then send the answer to its thread mcp:parked, or to its successor when that thread is gone.",
    "  #3 task parked: waits on the human, and its lane record names no thread, so the thread that conducts the map builds it. Read its park comment and ask them with the question tool, then continue the ticket in that thread.",
  ].join("\n"));
  expect(code).toBe(1);
});

test("only the last line of a lane's final message asks for the human", () => {
  expect(needsHuman("Done.\n`NEEDS_HUMAN: choose the region`")).toBe("choose the region");
  expect(needsHuman("NEEDS_HUMAN:")).toBe("no ask given");
  expect(needsHuman("NEEDS_HUMAN: quoted\nDone.")).toBeNull();
});

import { afterEach, expect, test } from "bun:test";
import { startT3Stub, type T3Stub } from "../../../../src/integrations/t3/testing.ts";
import refusedStarts from "../../../../src/integrations/t3/fixtures/refused-starts.json";
import type { ShellSnapshot } from "../../../../src/integrations/t3/threads.ts";
import { tempDirs } from "../../../../src/testing/git.ts";
import { startRoom } from "../../../base/lib/disk.ts";
import { recoverCommand } from "./sweep.ts";
import { fakeProxy, fakeT3, limitedThread, modelRows, recoveryHome, t3Inbox, type ThreadFields } from "./testing.ts";

const temp = tempDirs();
const stubs: T3Stub[] = [];
afterEach(async () => {
  temp.cleanup();
  await Promise.all(stubs.splice(0).map((stub) => stub.stop()));
});

const gigabyte = 1024 ** 3;
const at = (time: string, day = "10") => Date.parse(`2026-11-${day}T${time}:00Z`);
const iso = (time: string) => new Date(at(time)).toISOString();

const restoredCheckout = { lastErrorClass: "provider_error", lastErrorCode: null, lastError: "Setup script exited with 75 in '/home/ada/.t3/worktrees/shop/t3-1'." };
const freshCheckout = { lastErrorClass: "validation_error", lastErrorCode: "workspace_preparation_failed", lastError: "Workspace preparation failed during run setup script: Setup script exited with 75." };

type Run = { id: string; userMessageId: string; requestedAt: string };
type Check = { task?: ThreadFields; thread: ThreadFields; runs: Run[]; messages: { id: string; scheduledTaskId?: string }[] };

type Refusal = { fresh?: boolean; planned?: string; requested?: number; task?: ThreadFields; thread?: ThreadFields };

function refusedCheck(id: string, { fresh = false, planned = "20:00", requested = at(planned), task = {}, thread = {} }: Refusal = {}): Check {
  const scheduledTaskId = `scheduled-task:${id}`;
  const run = { id: `run:thread:${id}:ordinal:1`, userMessageId: `scheduled-task-message:${scheduledTaskId}`, requestedAt: new Date(requested).toISOString() };
  return {
    task: {
      id: scheduledTaskId, title: `Check ${id}`, enabled: true, schedule: { type: "once", runAt: iso(planned) }, nextRunAt: null, lastRunAt: run.requestedAt, ...task,
    },
    thread: limitedThread(id, {
      ...(fresh ? freshCheckout : restoredCheckout), latestRunId: run.id, latestRunRequestedAt: run.requestedAt,
      latestRunStartedAt: null, latestRunCompletedAt: run.requestedAt, latestRunStopRequested: false, ...thread,
    }),
    runs: [run],
    messages: [{ id: run.userMessageId, scheduledTaskId }],
  };
}

async function machine(checks: Check[], others: ThreadFields[] = []) {
  const threads = [...checks.map((check) => check.thread), ...others];
  const inbox = t3Inbox(() => threads);
  const retries = new Set<string>();
  const agentStarts: { thread: string; afterSetup: boolean }[] = [];
  const state = { freeGigabytes: 30, setupRefuses: false, listsTasks: true, unreachable: "", unreadable: "", now: 0, whileHedgeReads: () => {}, whileT3ListsTasks: () => {}, whileAStartFails: () => {} };
  const begin = (check: Check, run: Run, afterSetup: boolean) => {
    if (state.setupRefuses && afterSetup) return void Object.assign(check.thread, { latestRunId: run.id, latestRunRequestedAt: run.requestedAt });
    agentStarts.push({ thread: check.thread.id as string, afterSetup });
    Object.assign(check.thread, { status: "running", activeRunId: run.id, latestRunId: run.id, latestRunStartedAt: run.requestedAt, lastError: null, lastErrorClass: null, lastErrorCode: null });
  };
  const rpc = (tag: string, payload: unknown) => {
    const command = payload as { type?: string; commandId: string; threadId: string; runId?: string };
    const check = checks.find(({ thread }) => thread.id === command.threadId);
    if (command.threadId === state.unreachable) return void state.whileAStartFails();
    if (tag !== "orchestration.dispatchCommand" || !check) return inbox.rpc(tag, payload);
    if (command.type === "prepared-run.retry") {
      if (retries.has(command.commandId)) return { sequence: 1 };
      if (check.thread.status !== "failed" || check.thread.latestRunId !== command.runId || check.thread.lastErrorCode !== "workspace_preparation_failed") return undefined;
      retries.add(command.commandId);
      begin(check, check.runs.at(-1)!, true);
      return { sequence: 1 };
    }
    const before = inbox.delivered().length;
    const taken = inbox.rpc(tag, payload);
    if (inbox.delivered().length === before) return taken;
    const run = { id: `run:thread:${command.threadId}:ordinal:${check.runs.length + 1}`, userMessageId: command.commandId, requestedAt: new Date(state.now).toISOString() };
    check.runs.push(run);
    check.messages.push({ id: command.commandId });
    begin(check, run, check.thread.lastErrorCode !== "workspace_preparation_failed");
    return taken;
  };
  const stub = await startT3Stub({
    shell: { projects: [], threads } as unknown as ShellSnapshot, rpc,
    projections: new Proxy({}, {
      get: (_, id) => {
        state.whileHedgeReads();
        return id === state.unreadable ? undefined : checks.find(({ thread }) => thread.id === id);
      },
    }),
    stream: (tag) => {
      if (tag !== "scheduledTasks.subscribe" || !state.listsTasks) return undefined;
      state.whileT3ListsTasks();
      return { tasks: checks.flatMap(({ task }) => task ?? []) };
    },
  });
  stubs.push(stub);
  const home = recoveryHome(temp.make("home-"));
  const t3 = fakeT3(temp.make("t3-"));
  const env = { HEDGE_MODELS: JSON.stringify(modelRows), HEDGE_SETTINGS: JSON.stringify({ "hub.threadFolder": "~/notes", "base.startFloorGigabytes": 25 }), PATH: t3.path, HOME: home };
  const lines: string[] = [];
  const run = (now: number) => {
    state.now = now;
    return recoverCommand([], {
      home, env, fetch: fakeProxy({ "claude-test-1": 200 }).fetch, now: () => now, print: (line) => lines.push(line), session: { home: stub.home },
      room: startRoom(home, env, () => state.freeGigabytes * gigabyte, () => 1),
    });
  };
  return { run, state, lines, agentStarts, inbox, t3, thread: (id: string) => threads.find((thread) => thread.id === id)!, reads: () => [...stub.httpReads, ...stub.rpcTags] };
}

for (const fresh of [false, true]) {
  test(`starts a one-time check that found no room ${fresh ? "for a new" : "to restore its"} checkout once there is room, after its setup, and never twice`, async () => {
    const check = refusedCheck("mail", { fresh });
    const box = await machine([check]);
    box.state.freeGigabytes = 24;
    expect(await box.run(at("20:05"))).toBe(0);
    expect(box.agentStarts).toEqual([]);
    expect(box.lines).toEqual([expect.stringMatching(/^Check mail \(mail\): waits for room\. Hedge starts no new thread or scheduled run on .+: 24\.0G free, below the 25G floor\./)]);
    box.state.freeGigabytes = 26;
    expect(await box.run(at("20:10"))).toBe(0);
    expect(box.agentStarts).toEqual([{ thread: "mail", afterSetup: true }]);
    expect(box.lines).toContain("Check mail (mail): started after the machine had refused it for lack of room, try 1 of 4.");
    expect(await box.run(at("20:15"))).toBe(0);
    Object.assign(check.thread, { status: "completed", activeRunId: null });
    expect(await box.run(at("20:20"))).toBe(0);
    expect(box.agentStarts.length).toBe(1);
    expect(box.t3.started()).toEqual([]);
  });
}

test("tells the agent of a restored checkout that its scheduled run never started, since T3 replays that prompt only as history", async () => {
  const box = await machine([refusedCheck("mail")]);
  await box.run(at("20:05"));
  expect(box.inbox.delivered()).toEqual([{
    threadId: "mail",
    text: "Your scheduled run \"Check mail\" did not start at its time, because this machine had no room for its checkout. There is room now. Do what its prompt asks: it is the last scheduled message above.",
  }]);
});

test("starts one check per sweep, the longest waiting first, so their checkouts do not fill the disk together", async () => {
  const box = await machine([refusedCheck("late", { planned: "20:02" }), refusedCheck("early", { planned: "20:01", fresh: true })]);
  await box.run(at("20:05"));
  expect(box.agentStarts.map(({ thread }) => thread)).toEqual(["early"]);
  await box.run(at("20:10"));
  expect(box.agentStarts.map(({ thread }) => thread)).toEqual(["early", "late"]);
});

test("leaves a refused start alone when a person holds it, saw it, or T3 runs it again", async () => {
  const typed = refusedCheck("typed");
  typed.runs.push({ id: "run:thread:typed:ordinal:2", userMessageId: "typed-by-a-person", requestedAt: iso("20:01") });
  typed.messages.push({ id: "typed-by-a-person" });
  typed.thread.latestRunId = "run:thread:typed:ordinal:2";
  const box = await machine([
    typed,
    refusedCheck("paused", { task: { enabled: false } }),
    { ...refusedCheck("deleted"), task: undefined },
    refusedCheck("nightly", { task: { schedule: { type: "daily", time: "20:00" }, nextRunAt: "2026-11-11T20:00:00.000Z" } }),
    refusedCheck("webhook", { task: { schedule: { type: "webhook" } } }),
    refusedCheck("moved", { task: { nextRunAt: "2026-11-11T20:00:00.000Z" } }),
    refusedCheck("settled", { thread: { settledAt: iso("20:01") } }),
    refusedCheck("snoozed", { thread: { snoozedUntil: "2026-11-11T08:00:00.000Z" } }),
    refusedCheck("archived", { thread: { archivedAt: iso("20:01") } }),
    refusedCheck("stopped", { thread: { latestRunStopRequested: true } }),
    refusedCheck("begun", { thread: { latestRunStartedAt: iso("20:01") } }),
    refusedCheck("running", { thread: { activeRunId: "run-new" } }),
    refusedCheck("broken", { thread: { lastError: "Setup script exited with 1 in '/home/ada/.t3/worktrees/shop/t3-1'." } }),
  ]);
  for (const time of ["20:05", "20:10", "21:30"]) expect(await box.run(at(time))).toBe(0);
  expect(box.agentStarts).toEqual([]);
  expect(box.lines).toEqual([]);
  expect(box.t3.started()).toEqual([]);
});

test("does not start a check a day after its time, since its answer is stale by then", async () => {
  const box = await machine([refusedCheck("mail")]);
  box.state.freeGigabytes = 10;
  await box.run(at("20:05"));
  box.state.freeGigabytes = 30;
  await box.run(at("20:05", "11"));
  expect(box.agentStarts).toEqual([]);
});

test("reports a check once when the machine was off for its whole day", async () => {
  const box = await machine([refusedCheck("mail")]);
  for (const day of ["12", "13"]) expect(await box.run(at("08:00", day))).toBe(0);
  box.state.freeGigabytes = 10;
  expect(await box.run(at("08:00", "15"))).toBe(0);
  expect(box.agentStarts).toEqual([]);
  expect(box.lines).toEqual(["Started an alert thread for 1 scheduled check that could not start."]);
  expect(box.t3.started().map(({ prompt }) => prompt)).toEqual([expect.stringContaining("- Check mail (mail), planned for 2026-11-10T20:00:00.000Z: Hedge no longer starts it, because its time was more than 24 hours ago.")]);
});

const personMeanwhile: Record<string, (check: Check) => void> = {
  settles: ({ thread }) => void (thread.settledAt = iso("21:05")),
  "writes in": ({ thread }) => void (thread.latestRunId = "run:thread:mail:ordinal:2"),
  pauses: ({ task }) => void (task!.enabled = false),
  deletes: (check) => void delete check.task,
  "gives a new time to": ({ task }) => void (task!.nextRunAt = iso("22:00")),
  "runs now": ({ task }) => void (task!.lastRunAt = iso("21:05")),
};

for (const [does, change] of Object.entries(personMeanwhile)) {
  test(`leaves a check alone that a person ${does} while Hedge reads its runs`, async () => {
    const check = refusedCheck("mail");
    const box = await machine([check]);
    box.state.whileHedgeReads = () => change(check);
    expect(await box.run(at("21:05"))).toBe(0);
    expect(box.agentStarts).toEqual([]);
    expect(box.t3.started()).toEqual([]);
  });
}

for (const [does, change] of Object.entries(personMeanwhile)) {
  test(`leaves the next check alone that a person ${does} while the start of the first one fails`, async () => {
    const next = refusedCheck("mail", { planned: "20:01" });
    const box = await machine([refusedCheck("first"), next]);
    box.state.unreachable = "first";
    box.state.whileAStartFails = () => change(next);
    expect(await box.run(at("21:05"))).toBe(1);
    expect(box.agentStarts).toEqual([]);
    expect(box.t3.started().map(({ prompt }) => prompt.match(/^- Check \w+/gm))).toEqual([["- Check first"]]);
  });
}

test("leaves a check out of the late alert that a person settles while the first start fails and the second one starts", async () => {
  const last = refusedCheck("mail", { planned: "20:02" });
  const box = await machine([refusedCheck("first"), refusedCheck("second", { planned: "20:01" }), last]);
  box.state.unreachable = "first";
  box.state.whileAStartFails = () => void (last.thread.settledAt = iso("21:05"));
  expect(await box.run(at("21:05"))).toBe(1);
  expect(box.agentStarts.map(({ thread }) => thread)).toEqual(["second"]);
  expect(box.t3.started().map(({ prompt }) => prompt.match(/^- Check \w+/gm))).toEqual([["- Check first"]]);
});

test("sends no late alert for a check that T3 started without an answer", async () => {
  const check = refusedCheck("mail");
  const box = await machine([check]);
  box.state.unreachable = "mail";
  box.state.whileAStartFails = () => void Object.assign(check.thread, { status: "running", latestRunStartedAt: iso("21:05") });
  expect(await box.run(at("21:05"))).toBe(1);
  expect(box.t3.started()).toEqual([]);
});

test("starts nothing and spends no try when T3 stops listing the tasks before a start", async () => {
  const box = await machine([refusedCheck("mail")]);
  box.state.whileT3ListsTasks = () => void (box.state.listsTasks = false);
  expect(await box.run(at("20:05"))).toBe(1);
  expect(box.agentStarts).toEqual([]);
  box.state.whileT3ListsTasks = () => {};
  box.state.listsTasks = true;
  expect(await box.run(at("20:10"))).toBe(0);
  expect(box.lines.at(-1)).toContain("try 1 of 4");
});

test("keeps the count of tries when T3 stops listing the tasks before the late alert", async () => {
  const box = await machine([refusedCheck("mail"), refusedCheck("other", { planned: "20:01" })]);
  box.state.setupRefuses = true;
  let lists = 0;
  box.state.whileT3ListsTasks = () => void (box.state.listsTasks = ++lists !== 2);
  expect(await box.run(at("21:05"))).toBe(1);
  box.state.whileT3ListsTasks = () => {};
  box.state.listsTasks = true;
  await box.run(at("21:10"));
  expect(box.lines.filter((line) => line.startsWith("Check mail (mail): started"))).toEqual([1, 2].map((tries) => `Check mail (mail): started after the machine had refused it for lack of room, try ${tries} of 4.`));
});

test("leaves a check alone that a person settles while T3 lists the scheduled tasks", async () => {
  const check = refusedCheck("mail");
  const box = await machine([check]);
  box.state.whileT3ListsTasks = () => void (check.thread.settledAt = iso("21:05"));
  expect(await box.run(at("21:05"))).toBe(0);
  expect(box.agentStarts).toEqual([]);
});

test("counts the day from the planned time, so a check that Hedge tried again late does not get another day", async () => {
  const box = await machine([refusedCheck("mail")]);
  box.state.setupRefuses = true;
  await box.run(at("19:50", "11"));
  box.state.setupRefuses = false;
  await box.run(at("20:05", "11"));
  expect(box.lines.filter((line) => line.includes("started after"))).toEqual(["Check mail (mail): started after the machine had refused it for lack of room, try 1 of 4."]);
  expect(box.agentStarts).toEqual([]);
});

test("counts the day from the planned time when T3 itself ran the check late", async () => {
  const box = await machine([refusedCheck("mail", { requested: at("19:55", "11") })]);
  await box.run(at("20:05", "11"));
  expect(box.agentStarts).toEqual([]);
  expect(box.t3.started().map(({ prompt }) => prompt)).toEqual([expect.stringContaining("- Check mail (mail), planned for 2026-11-10T20:00:00.000Z: Hedge no longer starts it")]);
});

for (const [then, second] of [["ran", { status: "completed", latestRunStartedAt: iso("20:03"), lastError: null, lastErrorClass: null, lastErrorCode: null }], ["broke halfway", { latestRunStartedAt: iso("20:03"), lastError: "The agent stopped." }], ["was refused too", {}]] as const) {
  test(`does not start a check twice that a person ran again in a second thread, which ${then}`, async () => {
    const first = refusedCheck("mail", { fresh: true, task: { lastRunAt: iso("20:02") } });
    const again = refusedCheck("again", { fresh: true, requested: at("20:02"), thread: second });
    again.messages[0]!.scheduledTaskId = "scheduled-task:mail";
    const box = await machine([first, { ...again, task: undefined }]);
    for (const time of ["20:05", "20:10", "20:15"]) expect(await box.run(at(time))).toBe(0);
    expect(box.agentStarts.map(({ thread }) => thread)).toEqual(then === "was refused too" ? ["again"] : []);
  });
}

test("starts both checks that a real T3 refused, from the raw answers it gave", async () => {
  const [frame] = refusedStarts.scheduledTasks.values;
  const box = await machine(structuredClone(refusedStarts.threads.map((thread, index) => {
    const { runs, messages } = refusedStarts.runs[index]!.projection;
    const task = frame!.tasks.find(({ id }) => messages.some((message) => "scheduledTaskId" in message && message.scheduledTaskId === id));
    return { thread, runs, messages, task };
  })));
  const planned = Date.parse(frame!.tasks[0]!.schedule.runAt);
  for (const minutes of [5, 10, 15]) expect(await box.run(planned + minutes * 60_000)).toBe(0);
  expect(box.lines).toEqual([expect.stringMatching(/^Offer check \(.+\): started after/), expect.stringMatching(/^Flag cleanup \(.+\): started after/)]);
  expect(box.agentStarts.length).toBe(2);
});

test("reports a check that waits an hour for room in one alert thread, and still starts it once there is room", async () => {
  const box = await machine([refusedCheck("mail")]);
  box.state.freeGigabytes = 12;
  for (const time of ["20:05", "20:55"]) await box.run(at(time));
  expect(box.t3.started()).toEqual([]);
  for (const time of ["21:00", "21:05", "23:00"]) expect(await box.run(at(time))).toBe(0);
  const alerts = box.t3.started();
  expect(alerts.map(({ args }) => args[3])).toEqual(["1 scheduled check could not start"]);
  expect(alerts[0]!.prompt).toContain("- Check mail (mail), planned for 2026-11-10T20:00:00.000Z: Hedge starts it once the machine has room.");
  expect(alerts[0]!.prompt).toContain("12.0G free, below the 25G floor");
  box.state.freeGigabytes = 30;
  await box.run(at("23:05"));
  expect(box.agentStarts).toEqual([{ thread: "mail", afterSetup: true }]);
});

for (const fresh of [false, true]) {
  test(`stops after four tries when ${fresh ? "a new" : "a restored"} checkout keeps refusing although there is room, and says so`, async () => {
    const box = await machine([refusedCheck("mail", { fresh }), refusedCheck("other", { planned: "20:01" })]);
    box.state.setupRefuses = true;
    for (const time of ["20:05", "20:10", "20:15", "20:20", "20:25", "20:30", "20:35", "20:40", "20:45", "21:00", "21:05", "21:10"]) expect(await box.run(at(time))).toBe(0);
    expect(box.lines.filter((line) => line.startsWith("Check mail (mail): started"))).toEqual([1, 2, 3, 4].map((tries) => `Check mail (mail): started after the machine had refused it for lack of room, try ${tries} of 4.`));
    expect(box.lines.filter((line) => line.startsWith("Check other (other): started")).length).toBe(4);
    const prompts = box.t3.started().map(({ prompt }) => prompt).join("\n");
    expect(prompts.match(/- Check mail \(mail\)/g)?.length).toBe(1);
    expect(prompts).toContain("Hedge stopped after 4 tries, because its setup still exits with 75.");
    box.state.setupRefuses = false;
    await box.run(at("21:15"));
    expect(box.agentStarts).toEqual([]);
  });
}

test("sends no alert for a check that starts in the same sweep, even when it is first seen after an hour", async () => {
  const box = await machine([refusedCheck("mail")]);
  for (const time of ["22:00", "22:05"]) expect(await box.run(at(time))).toBe(0);
  expect(box.agentStarts).toEqual([{ thread: "mail", afterSetup: true }]);
  expect(box.t3.started()).toEqual([]);
});

test("tries the alert again on the next sweep when it could not start", async () => {
  const box = await machine([refusedCheck("mail")]);
  box.state.freeGigabytes = 12;
  box.t3.down(true);
  expect(await box.run(at("21:00"))).toBe(1);
  box.t3.down(false);
  for (const time of ["21:05", "21:10"]) expect(await box.run(at(time))).toBe(0);
  expect(box.t3.started().length).toBe(1);
});

test("spends no try on a start that T3 did not take", async () => {
  const box = await machine([refusedCheck("mail", { fresh: true })]);
  box.state.unreachable = "mail";
  for (const time of ["20:05", "20:10", "20:15", "20:20", "20:25"]) expect(await box.run(at(time))).toBe(1);
  box.state.unreachable = "";
  expect(await box.run(at("20:30"))).toBe(0);
  expect(box.agentStarts).toEqual([{ thread: "mail", afterSetup: true }]);
});

test("starts the next check when T3 does not take the first one", async () => {
  const box = await machine([refusedCheck("first"), refusedCheck("second", { planned: "20:01" })]);
  box.state.unreachable = "first";
  expect(await box.run(at("20:05"))).toBe(1);
  expect(box.agentStarts.map(({ thread }) => thread)).toEqual(["second"]);
});

test("starts the next check when T3 does not show the runs of the first one", async () => {
  const box = await machine([refusedCheck("first"), refusedCheck("second", { planned: "20:01" })]);
  box.state.unreadable = "first";
  expect(await box.run(at("20:05"))).toBe(1);
  expect(box.lines[0]).toStartWith("Thread first (first): could not read its runs: ");
  Object.assign(box.thread("second"), { settledAt: iso("20:06") });
  expect(await box.run(at("20:10"))).toBe(1);
  expect(box.agentStarts.map(({ thread }) => thread)).toEqual(["second"]);
});

test("continues limited threads and reports the failure when T3 does not list its scheduled tasks", async () => {
  const box = await machine([refusedCheck("mail")], [limitedThread("limited")]);
  box.state.listsTasks = false;
  expect(await box.run(at("20:05"))).toBe(1);
  expect(box.lines).toContain("Thread limited (limited): continued after a usage limit; claude is available.");
  expect(box.lines.some((line) => line.startsWith("Could not check for refused scheduled starts: "))).toBe(true);
  expect(box.agentStarts).toEqual([]);
});

test("reads no scheduled tasks while no start was refused", async () => {
  const box = await machine([], [limitedThread("limited")]);
  await box.run(at("20:05"));
  expect(box.reads()).toEqual(["orchestration.dispatchCommand"]);
});

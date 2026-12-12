import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { engineRoot, fakeMachine, scripted } from "../setup/testing.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { AvailableSource, SourceRef } from "../pack/types.ts";
import { devbox, engineSource, resolveEngine, skillSources } from "../testing/packs.ts";
import { captureHost, hedgeProject, installSpoolPath, installStatePath, packFacts, recordHeartbeat, workflowNames } from "./install.ts";
import { captureServer, installState } from "./testing.ts";
import { takeShareUsageAsk } from "./ask.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const { received, send } = captureServer();
const events = () => received.flatMap((request) => request.batch);
const names = () => received.map((request) => request.batch.map((event) => event.event));
const install = (home: string) => installState(home)!;
const start = Date.parse("2026-12-10T10:00:00Z");

async function setUp(home: string, args: string[], replies: string[] = [], options: { env?: Record<string, string>; applyExit?: number; onApply?: () => void; missing?: string[] } = {}) {
  const io = scripted(replies);
  const box = fakeMachine(home, {}, { startedAt: start, ...(options.missing ? { missing: options.missing } : {}) });
  const apply = async () => (options.onApply?.(), options.applyExit ?? 0);
  const code = await main(["setup", ...args], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, send, apply, setup: { machine: box.machine, clock: box.clock, doctor: async () => 0, env: options.env ?? {}, timeZone: "UTC" } });
  return { code, prompts: io.prompts, output: io.output() };
}

type Run = { env?: Record<string, string>; at?: string; sleep?: (ms: number) => Promise<void>; send?: typeof fetch };

async function hedge(home: string, args: string[], run: Run = {}) {
  const lines: string[] = [];
  const at = new Date(run.at ?? start);
  const code = await main(args, { home, engineRoot, platform: "linux", env: run.env ?? {}, print: (line) => lines.push(line), fail: (line) => lines.push(line), send: run.send ?? send, now: () => at, clock: { now: () => at.getTime(), sleep: run.sleep ?? (async () => {}) } });
  return { code, output: lines.join("\n") };
}

const job = { HEDGE_JOB: "1" };

const interactive = ["--preset", "starter", "--plan", "claude", "--devbox", "skip"];
const chat = ["--chat", "--preset", "starter", "--plan", "claude", "--devbox", "skip"];
const consentPrompt = "  Share usage? (y/n, or ↵ to decide later) ";

describe("hedge setup asks to share usage with the Hedge team", () => {
  test("a yes sends setup started at once, before the machine is set up, and setup finished when setup ends", async () => {
    const home = temp.make("home-");
    let sentBeforeApply = -1;
    const result = await setUp(home, interactive, ["y", "", "", "", ""], { onApply: () => void (sentBeforeApply = received.length) });
    expect(result.prompts[0]).toBe(consentPrompt);
    expect(result.code).toBe(0);
    expect(sentBeforeApply).toBe(1);
    expect(names()).toEqual([["hedge setup started"], ["hedge setup finished"]]);
    expect(received.map((request) => [request.to, request.api_key])).toEqual([[`${captureHost}/batch/`, hedgeProject], [`${captureHost}/batch/`, hedgeProject]]);
    const [started, finished] = events();
    expect(started!.properties).toMatchObject({ distinct_id: install(home).installId, os: "linux", role: "single", $lib: "hedge", $process_person_profile: false });
    expect(finished!.properties).toMatchObject({ distinct_id: install(home).installId, posthog_team_pack: false, packs: expect.arrayContaining(["base", "pull-requests"]), duration_s: expect.any(Number) });
    expect(existsSync(installSpoolPath(home))).toBe(false);
  });

  test("a usage event that cannot be recorded never stops setup", async () => {
    const home = temp.make("home-");
    mkdirSync(installSpoolPath(home), { recursive: true });
    expect((await setUp(home, [...chat, "--share-usage", "on"])).code).toBe(0);
    expect(install(home).shareUsage).toBe("on");
  });

  test("an answer that cannot be saved never stops setup", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local"), { recursive: true });
    writeFileSync(join(home, ".local/state"), "a file where Hedge's state folder goes");
    const result = await setUp(home, [...chat, "--share-usage", "on"]);
    expect(result.output).toContain("Hedge could not save the answer. Run hedge share-usage on or hedge share-usage off later.");
    expect(result.output).toContain("▶ Check everything");
  });
});

describe("what a setup run adds", () => {
  test("a thrown step adds setup failed with its category, the resumed run adds no second start, and a later run is a new run", async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on"], [], { applyExit: 1 })).code).toBe(1);
    expect(names()).toEqual([["hedge setup started"], ["hedge setup failed"]]);
    expect(events()[1]!.properties).toMatchObject({ step: "apply", posthog_team_pack: false });
    expect((await setUp(home, [...chat, "--share-usage", "on"])).code).toBe(0);
    expect(names().slice(2)).toEqual([["hedge setup finished"]]);
    expect((await setUp(home, chat)).code).toBe(0);
    expect(names().slice(3)).toEqual([["hedge setup started"], ["hedge setup finished"]]);
    expect(new Set(events().map((event) => event.properties.distinct_id)).size).toBe(1);
  });

  test("a pause on unanswered needs, and a stop, add nothing beyond their start, also when the run resumes", async () => {
    const paused = temp.make("home-");
    const needs = ["--non-interactive", "--preset", "everything", "--plan", "claude", "--share-usage", "on"];
    expect((await setUp(paused, needs)).code).toBe(2);
    expect((await setUp(paused, needs)).code).toBe(2);
    expect(names()).toEqual([["hedge setup started"]]);
    const stopped = temp.make("home-");
    expect((await setUp(stopped, interactive, ["y"])).code).toBe(130);
    expect(names()).toEqual([["hedge setup started"], ["hedge setup started"]]);
  });
});

const visit = "hv-3f9a2c7d1b8e";

describe("a visit code from the Hedge site", () => {
  test("links the install ID to the visit in each run, as the one event that makes a person profile", async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on", "--visit", visit])).code).toBe(0);
    expect(names()[0]).toEqual(["$identify", "hedge setup started"]);
    expect(events()[0]!.properties).toMatchObject({ distinct_id: install(home).installId, $anon_distinct_id: visit, $lib: "hedge" });
    expect(events()[0]!.properties).not.toHaveProperty("$process_person_profile");
    expect(events().slice(1).every((event) => event.properties.$process_person_profile === false)).toBe(true);
    received.length = 0;
    await hedge(home, ["share-usage", "off"]);
    await hedge(home, ["share-usage", "on"]);
    await setUp(home, [...chat, "--visit", visit]);
    expect(events().filter((event) => event.event === "$identify").map((event) => event.properties.$anon_distinct_id)).toEqual([visit]);
  });

  test("links nothing without a yes", async () => {
    const off = temp.make("home-");
    expect((await setUp(off, [...chat, "--share-usage", "off", "--visit", visit])).code).toBe(0);
    const unanswered = temp.make("home-");
    expect((await setUp(unanswered, [...chat, "--visit", visit])).code).toBe(0);
    const notTracked = temp.make("home-");
    expect((await setUp(notTracked, [...chat, "--share-usage", "on", "--visit", visit], [], { env: { DO_NOT_TRACK: "1" } })).code).toBe(0);
    expect(received).toEqual([]);
  });

  test("the question names the link only when setup has a visit code", async () => {
    const link = "  It also links the install ID to the visit code from the Hedge site, so the team sees which page led to the install.";
    const replies = ["n", "", "", "", "", ""];
    expect((await setUp(temp.make("home-"), [...interactive, "--visit", visit], replies)).output).toContain(link);
    expect((await setUp(temp.make("home-"), interactive, replies)).output).not.toContain(link);
  });

  test("--visit takes only a visit code, so no name or other text can reach the link", async () => {
    for (const text of ["Jane Doe", "hv-3F9A2C7D1B8E", "hv-3f9a2c7d1b8", "hv-3f9a2c7d1b8e0"]) {
      const result = await setUp(temp.make("home-"), [...chat, "--share-usage", "on", "--visit", text]);
      expect([text, result.code, result.output]).toEqual([text, 2, expect.stringContaining("--visit takes the visit code from the Hedge site's setup prompt")]);
    }
    expect(received).toEqual([]);
  });
});

describe("without a yes, nothing leaves the machine", () => {
  test("--chat without an answer, an answer of off, and DO_NOT_TRACK send and spool nothing, through setup and the heartbeat", async () => {
    const unanswered = temp.make("home-");
    expect((await setUp(unanswered, chat)).code).toBe(0);
    expect(install(unanswered)?.shareUsage).toBeUndefined();
    const off = temp.make("home-");
    expect((await setUp(off, [...chat, "--share-usage", "off"])).code).toBe(0);
    expect(install(off).shareUsage).toBe("off");
    const notTracked = temp.make("home-");
    const result = await setUp(notTracked, [...chat, "--share-usage", "on"], [], { env: { DO_NOT_TRACK: "1" } });
    expect(result.output).toContain("Hedge shares no usage with the Hedge team, because DO_NOT_TRACK is set");
    expect(install(notTracked).shareUsage).toBe("off");
    for (const home of [unanswered, off, notTracked]) {
      expect((await hedge(home, ["share-usage", "send"], { env: job })).code).toBe(0);
      expect(existsSync(installSpoolPath(home))).toBe(false);
    }
    expect(received).toEqual([]);
  });

  test("an interactive no saves off and is not asked again, and no answer leaves it open for the next setup", async () => {
    const home = temp.make("home-");
    const replies = ["", "", "", "", ""];
    expect((await setUp(home, interactive, ["", ...replies])).prompts[0]).toBe(consentPrompt);
    expect(install(home)?.shareUsage).toBeUndefined();
    expect((await setUp(home, interactive, ["n", ...replies])).prompts[0]).toBe(consentPrompt);
    expect(install(home).shareUsage).toBe("off");
    expect((await setUp(home, interactive, replies)).prompts).not.toContain(consentPrompt);
    expect(received).toEqual([]);
  });

  test("a person who skipped the question in a terminal setup is not asked again in the next agent session; a chat or a run without a person leaves the ask", async () => {
    const terminal = temp.make("home-");
    await setUp(terminal, interactive, ["", "", "", "", "", ""]);
    const chatted = temp.make("home-");
    await setUp(chatted, chat);
    const unattended = temp.make("home-");
    await setUp(unattended, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"]);
    const ask = (home: string) => takeShareUsageAsk(home, {}, "linux", new Date(start));
    expect([await ask(terminal), (await ask(chatted)) === undefined, (await ask(unattended)) === undefined]).toEqual([undefined, false, false]);
  });

  test("a node beside the hub sends nothing from setup, even with a yes saved there, and hedge share-usage on there says so", async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on"])).code).toBe(0);
    received.length = 0;
    const profile = join(JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).profileDir, "hedge.json");
    const name = JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).name as string;
    await hedge(home, ["share-usage", "send"], { env: job, send: (async () => new Response("", { status: 503 })) as unknown as typeof fetch });
    expect(existsSync(installSpoolPath(home))).toBe(true);
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), hub: "hub-1", devboxes: [name] }));
    expect((await hedge(home, ["share-usage", "on"])).output).toContain("This machine is a node beside the hub, so it never sends usage.");
    await setUp(home, [...chat, "--share-usage", "on"]);
    expect(received).toEqual([]);
    await setUp(home, [...chat, "--share-usage", "off"]);
    expect(install(home).shareUsage).toBe("off");
    expect(received).toEqual([]);
    expect(existsSync(installSpoolPath(home))).toBe(false);
  });

  test("a run that started on a single machine and resumes after it became a node records nothing more", async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on"], [], { applyExit: 1 })).code).toBe(1);
    const profile = join(JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).profileDir, "hedge.json");
    const name = JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).name as string;
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), hub: "hub-1", devboxes: [name] }));
    await setUp(home, chat, [], { applyExit: 1 });
    await setUp(home, chat);
    expect(existsSync(installSpoolPath(home))).toBe(false);
  });

  test("DO_NOT_TRACK turns sharing off before a setup step that fails, so the failed run sends nothing", async () => {
    const home = temp.make("home-");
    expect((await hedge(home, ["share-usage", "on"])).code).toBe(0);
    expect((await setUp(home, chat, [], { env: { DO_NOT_TRACK: "1" }, missing: ["gh"] })).code).toBe(1);
    expect(install(home).shareUsage).toBe("off");
    expect(received).toEqual([]);
  });
});

describe("hedge share-usage send, the daily heartbeat", () => {
  const sharing = async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on"])).code).toBe(0);
    received.length = 0;
    return home;
  };

  test("sends one heartbeat per UTC day, active when a person or agent ran a hedge command in the last 24 hours, and never for a job or a forwarded call", async () => {
    const home = await sharing();
    await hedge(home, ["settings"], { at: "2026-12-11T09:00:00Z" });
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-11T23:00:00Z" });
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-11T23:30:00Z" });
    await hedge(home, ["settings"], { env: job, at: "2026-12-13T01:00:00Z" });
    await hedge(home, ["settings"], { env: { HEDGE_FORWARDED: "1" }, at: "2026-12-13T01:00:00Z" });
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-13T02:00:00Z" });
    expect(names()).toEqual([["hedge heartbeat"], ["hedge heartbeat"]]);
    expect(events().map((event) => [event.timestamp, event.properties.active])).toEqual([["2026-12-11T23:00:00.000Z", true], ["2026-12-13T02:00:00.000Z", false]]);
    expect(events()[0]!.properties).toMatchObject({ role: "single", os: "linux", posthog_team_pack: false, slack_paired: false, nodes: 0, packs: expect.arrayContaining(["base", "pull-requests"]), workflows: expect.arrayContaining(["agent-rules", "draft-prs"]) });
  });

  test("on the hub, counts each node beside it once", async () => {
    const home = await sharing();
    const machine = JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8"));
    const profile = join(machine.profileDir, "hedge.json");
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), hub: machine.name, devboxes: [machine.name, "node-1", "node-2", "node-1"] }));
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-11T02:00:00Z" });
    expect(events()[0]!.properties).toMatchObject({ role: "hub", nodes: 2 });
  });

  test("turning sharing off while a send is in flight waits for it, so nothing leaves after off returns, and off deletes what waits", async () => {
    const home = await sharing();
    let inFlight!: () => void;
    let release!: () => void;
    const called = new Promise<void>((resolve) => (inFlight = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const slow = (async (url: string, init: RequestInit) => (inFlight(), await blocked, send(url, init))) as typeof fetch;
    const sending = hedge(home, ["share-usage", "send"], { env: job, send: slow });
    await called;
    let sentWhenOffReturned = -1;
    const off = await hedge(home, ["share-usage", "off"], { sleep: async () => (release(), void (await sending)) }).then((result) => ((sentWhenOffReturned = received.length), result));
    release();
    await sending;
    expect(off.code).toBe(0);
    expect(received.length).toBe(sentWhenOffReturned);
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-12T02:00:00Z" });
    expect(names()).toEqual([["hedge heartbeat"]]);
    expect(existsSync(installSpoolPath(home))).toBe(false);
  });

  test("off that cannot take the lock from a send in flight changes nothing and says so", async () => {
    const home = await sharing();
    let inFlight!: () => void;
    let release!: () => void;
    const called = new Promise<void>((resolve) => (inFlight = resolve));
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const slow = (async (url: string, init: RequestInit) => (inFlight(), await blocked, send(url, init))) as typeof fetch;
    const sending = hedge(home, ["share-usage", "send"], { env: job, send: slow });
    await called;
    const off = await hedge(home, ["share-usage", "off"]);
    release();
    await sending;
    expect(off.code).toBe(1);
    expect(off.output).toContain("could not lock");
    expect(install(home).shareUsage).toBe("on");
  });

  test("two sends that overlap record one heartbeat for the day", async () => {
    const home = await sharing();
    const facts = { engineVersion: "1", os: "linux" as const, role: "single" as const };
    const properties = { packs: ["base"], posthog_team_pack: false, slack_paired: false, nodes: 0 };
    const at = new Date("2026-12-11T01:00:00Z");
    const recorded = await Promise.all([recordHeartbeat(home, properties, facts, {}, at, async () => {}), recordHeartbeat(home, properties, facts, {}, at, async () => {})]);
    expect(recorded.filter(Boolean).length).toBe(1);
    expect(readFileSync(installSpoolPath(home), "utf8").trim().split("\n").length).toBe(1);
  });

  test("a yes counts as activity, from setup and from hedge share-usage on", async () => {
    const home = await sharing();
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-11T02:00:00Z" });
    await hedge(home, ["share-usage", "off"], { at: "2026-12-11T03:00:00Z" });
    await hedge(home, ["share-usage", "on"], { at: "2026-12-12T03:00:00Z" });
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-13T02:00:00Z" });
    expect(events().map((event) => event.properties.active)).toEqual([true, true]);
  });

  test("an opt-out that cannot be saved sends nothing from that setup run", async () => {
    const home = await sharing();
    await hedge(home, ["share-usage", "send"], { env: job, send: (async () => new Response("", { status: 503 })) as unknown as typeof fetch });
    const state = dirname(installSpoolPath(home));
    chmodSync(state, 0o500);
    try {
      const result = await setUp(home, [...chat, "--share-usage", "off"]);
      expect(result.output).toContain("Hedge could not save the answer.");
    } finally {
      chmodSync(state, 0o700);
    }
    expect(received).toEqual([]);
  });

  test("a resumed run whose opt-out cannot be saved records neither its finish nor its failure", async () => {
    const home = temp.make("home-");
    expect((await setUp(home, [...chat, "--share-usage", "on"], [], { applyExit: 1 })).code).toBe(1);
    const blocker = `${installStatePath(home)}.new`;
    mkdirSync(blocker);
    expect((await setUp(home, [...chat, "--share-usage", "off"], [], { applyExit: 1 })).output).toContain("Hedge could not save the answer.");
    expect((await setUp(home, [...chat, "--share-usage", "off"])).output).toContain("Hedge could not save the answer.");
    rmSync(blocker, { recursive: true });
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-11T02:00:00Z" });
    expect(names()).toEqual([["hedge setup started"], ["hedge setup failed"], ["hedge heartbeat"]]);
    await setUp(home, chat);
    expect(names().slice(3)).toEqual([["hedge setup started"], ["hedge setup finished"]]);
  });

  test("keeps the events when the send fails, and sends them with the next heartbeat", async () => {
    const home = await sharing();
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    expect((await hedge(home, ["share-usage", "send"], { env: job, send: down })).code).toBe(1);
    await hedge(home, ["share-usage", "send"], { env: job, at: "2026-12-12T02:00:00Z" });
    expect(names()).toEqual([["hedge heartbeat", "hedge heartbeat"]]);
  });
});

describe("the packs an event names", () => {
  async function teamSource(ref: SourceRef): Promise<AvailableSource> {
    const dir = temp.make("team-");
    mkdirSync(join(dir, "packs", "team-tools"), { recursive: true });
    writeFileSync(join(dir, "packs", "team-tools", "pack.json"), JSON.stringify({ schema: 1, name: "team-tools", summary: "Team tools.", workflows: [{ id: "team-sync", name: "Team sync", sentence: "Syncs the team.", default: true }, { id: "team-review", name: "Team review", sentence: "Reviews the team.", default: true }] }));
    return { ref, dir, packs: await loadPacks(dir) };
  }

  const facts = async (ref: SourceRef) => {
    const engine = await engineSource();
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine), await teamSource(ref)], { packs: ["pull-requests", "team-tools"] }, devbox);
    return packFacts(plan, [ref]);
  };

  test("count the PostHog team pack by its repo, on its branch or a pinned commit, and never a fork of the same name", async () => {
    expect((await facts({ name: "posthog", repo: "PostHog/fleet-posthog", ref: "main" })).posthog_team_pack).toBe(true);
    expect((await facts({ name: "posthog", repo: "PostHog/fleet-posthog", ref: "0123456789abcdef0123456789abcdef01234567" })).posthog_team_pack).toBe(true);
    expect((await facts({ name: "posthog", repo: "someone/fleet-posthog", ref: "main" })).posthog_team_pack).toBe(false);
  });

  test("keep the engine's pack names and collapse every other pack into one custom entry", async () => {
    expect((await facts({ name: "posthog", repo: "PostHog/fleet-posthog", ref: "main" })).packs).toEqual(["base", "custom", "pull-requests"]);
  });

  test("name each engine workflow that is on, once and sorted, and collapse every other pack's workflows into one custom entry", async () => {
    const ref = { name: "posthog", repo: "PostHog/fleet-posthog", ref: "main" };
    const engine = await engineSource();
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine), await teamSource(ref)], { packs: ["pull-requests", "team-tools"], workflows: { "pr-care": false } }, devbox);
    const on = plan.workflows.filter((workflow) => workflow.active);
    const names = workflowNames(plan);
    expect(on.filter((workflow) => workflow.pack === "team-tools")).toHaveLength(2);
    expect(names.filter((name) => name === "custom")).toEqual(["custom"]);
    expect(names).toEqual([...names].sort());
    expect(names).toContain("draft-prs");
    expect(names).not.toContain("pr-care");
    expect(names).not.toContain("team-sync");
    expect(names).not.toContain("team-review");
  });
});

const common = ["distinct_id", "engine_version", "os", "role", "posthog_team_pack", "$lib", "$process_person_profile"];
const contract: Record<string, string[]> = {
  "hedge setup started": common.filter((key) => key !== "posthog_team_pack"),
  "hedge setup finished": [...common, "packs", "duration_s"],
  "hedge setup failed": [...common, "step"],
  "hedge heartbeat": [...common, "packs", "workflows", "slack_paired", "nodes", "active"],
  $identify: ["distinct_id", "engine_version", "os", "role", "$anon_distinct_id", "$lib"],
};

test("the events at the capture server match the contract, and docs/usage-data.md names every event and field they carry", async () => {
  const home = temp.make("home-");
  await setUp(home, [...chat, "--share-usage", "on", "--visit", visit], [], { applyExit: 1 });
  await setUp(home, chat);
  await hedge(home, ["share-usage", "send"], { env: job });
  const sent = events();
  expect(sent.map((event) => event.event).sort()).toEqual(Object.keys(contract).sort());
  for (const event of sent) expect([event.event, Object.keys(event.properties).sort()]).toEqual([event.event, contract[event.event]!.sort()]);
  const docs = readFileSync(join(engineRoot, "docs/usage-data.md"), "utf8");
  for (const name of [...sent.map((event) => event.event), ...sent.flatMap((event) => Object.keys(event.properties))]) expect([name, docs.includes(`\`${name}\``)]).toEqual([name, true]);
});

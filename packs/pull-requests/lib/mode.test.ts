import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ShellThread } from "../../base/lib/t3/index.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import { prRef, type LedgerEvent, type ModeGrant } from "./decision-ledger.ts";
import { decideAlone } from "./decision-cli.ts";
import { graded } from "./proof-testing.ts";
import { autonomyOf } from "./proof-autonomy.ts";
import { modeCommand, type ModeContext } from "./mode-cli.ts";
import { fullHeldAtAuto, givenReader, grantedBy, lineage, modeQuestion, settingsMode, type Lineage } from "./mode.ts";
import { authorize, authorizedEnv, decidesAlone, threadMode, type Answers } from "./authorization.ts";
import type { ThreadWord } from "./proof-answers.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const settings = (values: Record<string, unknown>) => ({ HEDGE_SETTINGS: JSON.stringify(values) });
const applied = (home: string, text = "{}") => {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), `${JSON.stringify(JSON.parse(text), null, 2)}\n`, { mode: 0o600 });
  return home;
};
const thread = (id: string, parent?: string): ShellThread => ({ id, title: id, projectId: "p", status: "idle", ...parent ? { lineage: { parentThreadId: parent } } : {} });
const grant = (mode: ModeGrant["mode"], target: string, at = "2026-11-27T08:00:00.000Z"): ModeGrant => ({ type: "mode", mode, for: target, words: `2026-11-27 "mode ${mode}"`, thread: target, message: `m-${mode}-${at}`, machine: "box", at });

const cardFor = (one: ModeGrant): ThreadWord => ({ thread: one.thread, id: one.message, text: `mode ${one.mode}`, answered: modeQuestion(one.for), at: one.at, source: "question" });
const heardAll = (events: LedgerEvent[]): Answers => Object.fromEntries(events.flatMap((event) => event.type === "mode" ? [[event.thread, events.flatMap((one) => one.type === "mode" && one.thread === event.thread ? [cardFor(one)] : [])]] : []));
const resolveMode = (env: { HEDGE_SETTINGS: string }, events: LedgerEvent[], chain: Lineage, repository?: string, answers = heardAll(events)) => {
  const { holds: _, granted: __, ...resolved } = authorize({ events: events.flatMap((event) => event.type === "mode" ? [event] : []), lineage: chain, answers, settings: { applied: env.HEDGE_SETTINGS, current: true } }, { kind: "merge", repository });
  return resolved;
};

describe("the answer that grants a mode", () => {
  test("only a mode option, as the question tool returns it, grants that mode", () => {
    expect(grantedBy("mode full")).toBe("full");
    expect(grantedBy("Mode Auto (Recommended)")).toBe("auto");
    expect(grantedBy('2026-11-27 "mode supervised"')).toBe("supervised");
    expect(modeQuestion("lane-1")).toBe("Which mode should thread lane-1 run in?");
  });

  test("any other text grants nothing, however close", () => {
    for (const text of ["Mode full.", "Run this task in full mode.", "Mode full, please", "full mode", "Use this text for the heading. `Mode full`.", "Mode full. Scratch that, keep the current settings.", "mode full/auto", "mode fullest"]) {
      expect(grantedBy(text)).toBeUndefined();
    }
  });
});

describe("where a mode comes from", () => {
  test("the repository's default beats the profile's, which beats the older autonomy setting", () => {
    const rest = { "pull-requests.repoModes": "Own/Tools=supervised, own/*=auto", "pull-requests.mode": "auto", "pull-requests.autonomy": "ask" };
    const modeOf = (values: Record<string, unknown>, repository?: string) => settingsMode(JSON.stringify(values), repository);
    expect(modeOf(rest, "own/tools").mode).toBe("supervised");
    expect(modeOf(rest, "own/other").mode).toBe("auto");
    expect(modeOf({ ...rest, "pull-requests.mode": "full" }, "else/where")).toEqual({ mode: "full", from: "the profile default" });
    expect(modeOf({ "pull-requests.autonomy": "end" }).mode).toBe("auto");
    expect(modeOf({ "pull-requests.autonomy": "ask" }).mode).toBe("supervised");
    expect(modeOf({}).mode).toBe("supervised");
  });

  test("a mode that is not one of the three refuses", () => {
    expect(() => settingsMode(JSON.stringify({ "pull-requests.mode": "yolo" }))).toThrow("not one of supervised, auto, full");
    expect(() => settingsMode(JSON.stringify({ "pull-requests.repoModes": "own/tools" }), "own/tools")).toThrow("owner/name=mode pairs");
  });

  test("a lane inherits the grant of the thread that started it, its own grant wins, the latest grant counts, and a thread on its own takes the defaults", () => {
    const threads = [thread("conductor"), thread("lane", "conductor"), thread("grill", "lane"), thread("side-fix")];
    const events: LedgerEvent[] = [grant("full", "conductor"), grant("supervised", "grill"), grant("auto", "grill", "2026-11-27T09:00:00.000Z")];
    const env = settings({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/tools=supervised" });
    expect(lineage(threads, "grill")).toEqual({ threads: ["grill", "lane", "conductor"], complete: true });
    expect(resolveMode(env, events, lineage(threads, "lane"), "own/tools")).toEqual({ mode: "full", from: "inherited from thread conductor, granted 2026-11-27 in thread conductor" });
    expect(resolveMode(env, events, lineage(threads, "grill")).mode).toBe("auto");
    expect(resolveMode(env, events, lineage(threads, "side-fix"), "own/tools")).toEqual({ mode: "supervised", from: "the default of own/tools" });
    expect(resolveMode(env, events, lineage(threads, "side-fix"))).toEqual({ mode: "auto", from: "the profile default" });
  });

  test("a lineage that loops, misses a parent, or names an unknown thread is incomplete", () => {
    expect(lineage([thread("a", "b"), thread("b", "a")], "a")).toEqual({ threads: ["a", "b"], complete: false });
    expect(lineage([thread("a", "gone")], "a")).toEqual({ threads: ["a"], complete: false });
    expect(lineage([], "x")).toEqual({ threads: ["x"], complete: false });
  });

  test("an incomplete lineage without a grant of its own runs supervised, whatever the defaults say", () => {
    const env = settings({ "pull-requests.mode": "full", "pull-requests.repoModes": "own/tools=full, own/strict=supervised" });
    const broken = { threads: ["lane"], complete: false };
    expect(resolveMode(env, [], broken, "own/tools").mode).toBe("supervised");
    expect(resolveMode(env, [], broken, "own/strict").mode).toBe("supervised");
    expect(resolveMode(env, [grant("full", "lane")], broken, "own/tools").mode).toBe("full");
  });

  test("full defaults from settings the hook did not apply are held at auto", () => {
    const held = fullHeldAtAuto(JSON.stringify({ "pull-requests.mode": "full", "pull-requests.repoModes": "own/tools=full, own/strict=supervised" }));
    expect(settingsMode(held, "own/tools").mode).toBe("auto");
    expect(settingsMode(held, "own/strict").mode).toBe("supervised");
    expect(settingsMode(held, "else/where").mode).toBe("auto");
    for (const unreadable of ["{", "[]", "", "null", undefined]) expect(fullHeldAtAuto(unreadable)).toBe("{}");
  });

  test("a full grant counts only while its thread still holds the card answer it names", async () => {
    const chain = { threads: ["lane", "conductor"], complete: true };
    const full = grant("full", "conductor");
    const auto = grant("auto", "conductor", "2026-11-26T08:00:00.000Z");
    const answer = (changes: Partial<ThreadWord> = {}): ThreadWord => ({ thread: "conductor", id: full.message, text: "mode full", answered: modeQuestion("conductor"), at: full.at, source: "question", ...changes });
    const modeWith = async (...answers: ThreadWord[]) => resolveMode(settings({ "pull-requests.mode": "supervised" }), [auto, full], chain, undefined, { conductor: answers }).mode;
    expect(await modeWith(answer())).toBe("full");
    expect(await modeWith()).toBe("auto");
    expect(await modeWith(answer({ source: "typed" }))).toBe("auto");
    expect(await modeWith(answer({ answered: modeQuestion("elsewhere") }))).toBe("auto");
    expect(await modeWith(answer({ text: "mode auto" }))).toBe("auto");
    expect(await modeWith(answer({ id: "other" }))).toBe("auto");
    expect(resolveMode(settings({}), [full], chain, undefined, { conductor: null }).mode).toBe("supervised");
  });

  test("a ledger row whose words do not grant its mode counts for nothing", () => {
    const forged: ModeGrant = { ...grant("full", "lane"), words: '2026-11-27 "Run the tests for full mode."' };
    expect(resolveMode(settings({ "pull-requests.mode": "auto" }), [forged], { threads: ["lane"], complete: true }).mode).toBe("auto");
  });

});

describe("hedge mode", () => {
  const card = (choice: string, question: string, id = choice, at = "2026-11-27T08:00:00.000Z", where = "conductor"): ThreadWord => ({ thread: where, id, text: choice, answered: question, at, source: "question" });
  const typed = (text: string, where = "conductor"): ThreadWord => ({ thread: where, id: `t-${text}`, text, answered: "", at: "2026-11-27T08:00:00.000Z", source: "typed" });
  const context = (words: ThreadWord[], threads: ShellThread[], printed: string[]): ModeContext => {
    const env = settings({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/strict=supervised" });
    const home = applied(temp.make("mode-home-"), env.HEDGE_SETTINGS);
    return { home, cwd: home, env, print: (text) => printed.push(text), threadWords: async (id) => words.filter((one) => one.thread === id), threads: async () => threads, repository: () => "own/tools" };
  };
  const threads = [thread("conductor"), thread("lane", "conductor"), thread("lane-2", "conductor"), thread("side-fix")];
  const set = (run: ModeContext, mode: string, choice: string, message: string, where = "conductor", target?: string) =>
    modeCommand(["set", mode, "--thread", where, "--message", message, "--words", `2026-11-27 "${choice}"`, ...target ? ["--for", target] : []], run);

  test("set records the user's answer once, and show prints it for the thread and the lanes it started", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", "Which mode should thread conductor run in? The importer is ready to build.", "m1")], threads, printed);
    expect(await set(run, "full", "mode full", "m1")).toBe(0);
    expect(await set(run, "full", "mode full", "m1")).toBe(0);
    expect(printed.at(-1)).toContain("already recorded");
    const recorded = readFileSync(join(run.home, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n");
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0]!)).toEqual(expect.objectContaining({ type: "mode", mode: "full", for: "conductor", thread: "conductor", message: "m1" }));
    await modeCommand(["show", "--thread", "lane"], run);
    expect(printed.at(-1)).toBe("Mode: Full\nfrom: inherited from thread conductor, granted 2026-11-27 in thread conductor\nlabel: mode:full");
    await modeCommand(["show", "--thread", "side-fix"], run);
    expect(printed.at(-1)).toStartWith("Mode: Auto\nfrom: the profile default");
  });

  test("typed words, an answer to another question, another option, or a missing quote switch nothing", async () => {
    const run = context([
      typed("mode full"),
      card("mode full", "Which mode should we demonstrate in the docs?", "docs"),
      card("mode full", "Which mode should thread lane run in?", "lane-card"),
      card("mode auto", "Which mode should thread conductor run in?", "auto-card"),
    ], threads, []);
    await expect(modeCommand(["set", "full", "--thread", "conductor", "--words", '2026-11-27 "mode full"', "--message", "t-mode full"], run)).rejects.toThrow("is a typed message");
    await expect(set(run, "full", "mode full", "docs")).rejects.toThrow('does not start with "Which mode should thread conductor run in?"');
    await expect(set(run, "full", "mode full", "lane-card")).rejects.toThrow('does not start with "Which mode should thread conductor run in?"');
    await expect(set(run, "full", "mode auto", "auto-card")).rejects.toThrow('not "mode full"');
    await expect(modeCommand(["set", "full", "--thread", "conductor"], run)).rejects.toThrow("only the user's answer switches a mode");
  });

  test("an answer for a lane counts only on a question that names that lane, asked in a thread that started it", async () => {
    const run = context([
      card("mode full", "Which mode should thread lane run in?", "lane-card"),
      card("mode full", "Which mode should thread lane-2 run in?", "lane-2-card"),
      card("mode supervised", "Which mode should thread side-fix run in?", "side-card"),
    ], threads, []);
    await expect(set(run, "full", "mode full", "lane-card", "conductor", "lane-2")).rejects.toThrow('does not start with "Which mode should thread lane-2 run in?"');
    await expect(set(run, "supervised", "mode supervised", "side-card", "conductor", "side-fix")).rejects.toThrow("was not started by thread conductor");
    expect(await set(run, "full", "mode full", "lane-card", "conductor", "lane")).toBe(0);
    expect(await set(run, "full", "mode full", "lane-2-card", "conductor", "lane-2")).toBe(0);
  });

  test("an older answer never replaces a newer grant, and an answer for one lane never blocks another", async () => {
    const printed: string[] = [];
    const run = context([
      card("mode full", "Which mode should thread conductor run in?", "early", "2026-11-27T08:00:00.000Z"),
      card("mode supervised", "Which mode should thread conductor run in?", "late", "2026-11-27T09:00:00.000Z"),
      card("mode full", "Which mode should thread lane run in?", "lane-early", "2026-11-27T07:00:00.000Z"),
      card("mode auto", "Which mode should thread lane-2 run in?", "lane-2-late", "2026-11-27T10:00:00.000Z"),
    ], threads, printed);
    expect(await set(run, "full", "mode full", "early")).toBe(0);
    expect(await set(run, "supervised", "mode supervised", "late")).toBe(0);
    expect(await set(run, "full", "mode full", "early")).toBe(0);
    expect(printed.at(-1)).toBe("Mode: Supervised for thread conductor, the answer for mode full already recorded\nlabel: mode:supervised. Put it on the thread's tracking issue in place of the other mode labels.");
    expect(await set(run, "auto", "mode auto", "lane-2-late", "conductor", "lane-2")).toBe(0);
    await expect(set(run, "full", "mode full", "lane-early", "conductor", "lane")).rejects.toThrow("newer than this one");
    await modeCommand(["show", "--thread", "lane-2"], run);
    expect(printed.at(-1)).toStartWith("Mode: Auto\nfrom: granted");
  });

  test("a card names its thread in either T3 id form", async () => {
    const run = context([card("mode full", "Which mode should thread lane run in?", "bare"), card("mode full", "Which mode should thread `t3:lane` run in?", "code")], [thread("conductor"), thread("t3:lane", "conductor")], []);
    expect(await set(run, "full", "mode full", "bare", "conductor", "t3:lane")).toBe(0);
    expect(await set(run, "full", "mode full", "code", "conductor", "lane")).toBe(0);
  });

  test("show reads the repository from the checkout's GitHub origin, with or without a trailing slash", async () => {
    for (const origin of ["https://github.com/own/strict/", "git@github.com:own/strict.git"]) {
      const printed: string[] = [];
      const { repository: _, ...run } = context([], threads, printed);
      Bun.spawnSync(["git", "init", "-q", run.cwd]);
      Bun.spawnSync(["git", "-C", run.cwd, "remote", "add", "origin", origin]);
      await modeCommand(["show", "--thread", "side-fix"], run);
      expect(printed.at(-1)).toStartWith("Mode: Supervised\nfrom: the default of own/strict");
    }
  });

  test("show prints supervised while the decision ledger cannot be read, whatever the repository's default", async () => {
    const printed: string[] = [];
    const run = context([], threads, printed);
    mkdirSync(join(run.home, ".local/state/hedge/decisions.jsonl"), { recursive: true });
    await modeCommand(["show", "--thread", "lane", "--repo", "own/tools"], run);
    expect(printed.at(-1)).toStartWith("Mode: Supervised\nfrom: the decision ledger could not be read, so the thread has no grant to go by\nlabel: mode:supervised\nheld by ledger: the decision ledger could not be read");
  });

  test("show counts a full grant only while its thread holds the card answer it names, as the merge hook does", async () => {
    const printed: string[] = [];
    const run = context([], threads, printed);
    mkdirSync(join(run.home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(run.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify(grant("full", "conductor"))}\n`);
    await modeCommand(["show", "--thread", "lane"], run);
    expect(printed.at(-1)).toStartWith("Mode: Auto\nfrom: the profile default");
  });

  test("show holds a newer full default at auto while this session started with settings that give auto, as the merge hook does", async () => {
    const printed: string[] = [];
    const run = context([], threads, printed);
    const full = JSON.stringify({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/tools=full" });
    applied(run.home, full);
    const session = { ...run, env: { HEDGE_SETTINGS: full, HEDGE_SESSION_SETTINGS: JSON.stringify({ "pull-requests.mode": "auto" }) } };
    await modeCommand(["show", "--thread", "side-fix"], session);
    expect(printed.at(-1)).toStartWith("Mode: Auto\nfrom: the default of own/tools, held at auto");
  });

  test("show prints supervised outside T3 too while the decision ledger cannot be read", async () => {
    const printed: string[] = [];
    const run = context([], threads, printed);
    mkdirSync(join(run.home, ".local/state/hedge/decisions.jsonl"), { recursive: true });
    await modeCommand(["show", "--repo", "own/tools"], run);
    expect(printed.at(-1)).toStartWith("Mode: Supervised\nfrom: the decision ledger could not be read");
  });

  test("show prints supervised and names the settings hold while this machine has no applied settings, or the profile changed since they were applied", async () => {
    for (const machine of ["missing", "stale", "open"]) {
      const printed: string[] = [];
      const run = context([], threads, printed);
      if (machine === "missing") rmSync(join(run.home, ".local/state/hedge/settings.json"));
      if (machine === "stale") applied(run.home, JSON.stringify({ "pull-requests.mode": "full" }));
      if (machine === "open") chmodSync(join(run.home, ".local/state/hedge/settings.json"), 0o644);
      await modeCommand(["show", "--thread", "side-fix", "--repo", "own/tools"], run);
      expect(printed.at(-1)).toStartWith("Mode: Supervised");
      const why = { missing: "this machine has no applied settings", stale: "the profile's settings changed since the last hedge apply", open: "the applied settings could not be read (its file is not private to you)" }[machine];
      expect(printed.at(-1)).toContain(`held by settings: ${why}: run hedge apply; hedge update runs it after it moves the engine, so run it yourself when that apply failed`);
    }
  });

  test("set prints the mode the check gives when it replays an answer, never a grant whose card T3 no longer shows", async () => {
    const printed: string[] = [];
    const words = [card("mode full", "Which mode should thread conductor run in?", "m1")];
    const run = context(words, threads, printed);
    expect(await set(run, "full", "mode full", "m1")).toBe(0);
    let reads = 0;
    const once = async (id: string) => id === "conductor" && reads++ === 0 ? words : [];
    await modeCommand(["set", "full", "--thread", "conductor", "--message", "m1", "--words", '2026-11-27 "mode full"'], { ...run, threadWords: once });
    expect(printed.at(-1)).toStartWith("Mode: Auto for thread conductor, the answer for mode full already recorded");
  });

  test("show takes --repo over the checkout's repository", async () => {
    const printed: string[] = [];
    const run = { ...context([], threads, printed), repository: () => "own/strict" };
    await modeCommand(["show", "--thread", "side-fix", "--repo", "own/tools"], run);
    expect(printed.at(-1)).toStartWith("Mode: Auto");
  });
});

describe("the proof and decision commands", () => {
  const ledgerOf = (events: LedgerEvent[] | Error) => ({ read: async () => { if (events instanceof Error) throw events; return events; } });
  const reader = (threads: ShellThread[]) => givenReader({ threads: async () => threads, words: async () => [] });
  const authority = (events: LedgerEvent[]) => ({ "pull-requests.authority": { events, lineage: { threads: ["lane"], complete: true }, answers: {}, settings: { applied: JSON.stringify({ "pull-requests.mode": "full" }), current: true } } });
  const machine = (env: { HEDGE_SETTINGS: string }) => applied(temp.make("mode-env-"), JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(env.HEDGE_SETTINGS)).filter(([key]) => key !== "pull-requests.authority"))));

  test("decide alone by the thread's grant, never by an authority the environment brings in", async () => {
    const env = { ...settings({ "pull-requests.mode": "auto", ...authority([grant("full", "lane")]) }), T3CODE_THREAD_ID: "lane" };
    expect(decidesAlone(await authorizedEnv(machine(env), env, reader([thread("lane")]), ledgerOf([grant("supervised", "lane")])))).toBe(false);
    expect(threadMode(await authorizedEnv(machine(env), env, reader([thread("lane")]), ledgerOf([]))).mode).toBe("auto");
  });

  test("hedge decision takes the strictest mode across the repositories of its PRs", async () => {
    const given = settings({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/strict=supervised" });
    const home = machine(given);
    const bin = temp.make("mode-bin-");
    const body = (tier: string) => JSON.stringify({ body: graded(tier) }).replace(/'/g, "");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$*" in *own/tools*) printf '%s' '${body("critical")}';; *) printf '%s' '${body("non-critical")}';; esac\n`, { mode: 0o755 });
    const env = await authorizedEnv(home, { ...given, T3CODE_THREAD_ID: "lane", PATH: `${bin}:/usr/bin:/bin` }, reader([thread("lane")]), ledgerOf([]));
    const gap = (prs: string[]) => decideAlone({ class: "proof-gap", kinds: ["prod-shape"], prs: prs.map(prRef), question: "Accept the prod-shape gap?", answer: "Accept the gap", rejected: "Keep the gap open", reason: "No production read access", thread: "lane" }, { home, cwd: home, env, print: () => {} }, ledgerOf([]) as never);
    await expect(gap(["own/tools#1", "own/strict#2"])).rejects.toThrow("own/tools#1 is critical at HEAD");
    expect((await gap(["own/tools#1"])).mark).toBe("🤖");
  });

  test("a card T3 cannot read holds the proof's own decision and hedge decision, though the default alone lets the agent decide", async () => {
    const given = settings({ "pull-requests.mode": "auto" });
    const unreadable = givenReader({ threads: async () => [thread("lane")], words: async () => { throw new Error("T3 is down"); } });
    const env = await authorizedEnv(machine(given), { ...given, T3CODE_THREAD_ID: "lane" }, unreadable, ledgerOf([grant("full", "lane")]));
    expect(autonomyOf(env, () => ({ tier: "non-critical", oneWay: false }), "review", undefined, "own/tools")).toBe("ask");
    expect(decidesAlone(env, "own/tools")).toBe(false);
  });

  test("run supervised while the decision ledger cannot be read", async () => {
    const given = settings({ "pull-requests.mode": "auto" });
    const env = await authorizedEnv(machine(given), { ...given, T3CODE_THREAD_ID: "lane" }, reader([thread("lane")]), ledgerOf(new Error("hub down")));
    expect(threadMode(env)).toEqual(expect.objectContaining({ mode: "supervised", from: "the decision ledger could not be read, so the thread has no grant to go by" }));
  });

  test("run supervised without a grant of their own while the lineage cannot be read in full, whatever the defaults say", async () => {
    const given = settings({ "pull-requests.mode": "full" });
    const env = await authorizedEnv(machine(given), { ...given, T3CODE_THREAD_ID: "lane" }, reader([thread("lane", "gone")]), ledgerOf([]));
    for (const repository of ["own/strict", "own/tools", "else/where"]) expect(threadMode(env, repository).mode).toBe("supervised");
  });
});

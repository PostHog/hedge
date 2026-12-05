import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ShellThread } from "../../base/lib/t3/index.ts";
import { readThreadWords } from "../../../src/integrations/t3/index.ts";
import { startT3Stub, writeT3EventStore } from "../../../src/integrations/t3/testing.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import { ledgerPath, localLedger, type Env, type LedgerEvent, type ModeGrant, type Ssh, type SshResult } from "./decision-ledger.ts";
import { modeCommand, type ModeContext } from "./mode-cli.ts";
import { chainOf, commandModes, grantedBy, grantOf, lineage, modeQuestion, t3Threads, threadMode } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";
import { withFakeEngine } from "./proof-testing.ts";

const disclosure = "Full merges pull requests in every repository this scope covers on its own, also where a repository wants your approval for each one.";

const modeOf = async (events: LedgerEvent[], threads: ShellThread[], at: string, repository?: string) => threadMode(await grantOf(events, at, async () => threads)).of(repository);

const temp = tempDirs();
afterEach(() => temp.cleanup());

const settings = (values: Record<string, unknown>) => ({ HEDGE_SETTINGS: JSON.stringify(values) });
const thread = (id: string, parent?: string): ShellThread => ({ id, title: id, projectId: "p", status: "idle", ...parent ? { lineage: { parentThreadId: parent } } : {} });
const grant = (mode: ModeGrant["mode"], target: string, at = "2026-11-27T08:00:00.000Z"): ModeGrant => ({ type: "mode", mode, for: target, words: `2026-11-27 "mode ${mode}"`, thread: target, message: `m-${mode}-${at}`, machine: "box", at });

function ledgerHome(events: LedgerEvent[] | "unreadable") {
  const home = temp.make("mode-ledger-");
  mkdirSync(dirname(ledgerPath(home)), { recursive: true });
  if (events === "unreadable") mkdirSync(ledgerPath(home));
  else writeFileSync(ledgerPath(home), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  return home;
}

const noLineage = (problem: string) => `No mode: the T3 lineage of thread lane could not be read (${problem}). Hedge gives no lower or higher mode in its place. Run the same command again once; when it fails again, stop and ask the user`;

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
  test("a lane inherits the grant of the thread that started it, its own grant wins, the latest grant counts, and a thread on its own without a grant runs in mode supervised", async () => {
    const threads = [thread("conductor"), thread("lane", "conductor"), thread("grill", "lane"), thread("side-fix")];
    const events: LedgerEvent[] = [grant("full", "conductor"), grant("supervised", "grill"), grant("auto", "grill", "2026-11-27T09:00:00.000Z")];
    expect(lineage(threads, "grill")).toEqual(["grill", "lane", "conductor"]);
    expect(await modeOf(events, threads, "lane", "own/tools")).toEqual({ mode: "full", from: "inherited from thread conductor, granted 2026-11-27 in thread conductor" });
    expect((await modeOf(events, threads, "grill")).mode).toBe("auto");
    expect(await modeOf(events, threads, "side-fix", "own/tools")).toEqual({ mode: "supervised", from: "no grant for this thread or its repository" });
  });

  test("a lineage that loops, misses a parent, or names an unknown thread gives no mode", () => {
    expect(() => lineage([thread("lane", "b"), thread("b", "lane")], "lane")).toThrow(noLineage("it loops at thread lane"));
    expect(() => lineage([thread("lane", "gone")], "lane")).toThrow(noLineage("T3 does not list thread gone, which started thread lane"));
    expect(() => lineage([], "lane")).toThrow(noLineage("T3 does not list thread lane"));
    expect(() => lineage([{ ...thread("lane"), lineage: { parentThreadId: false as never } }], "lane")).toThrow(noLineage("T3 gives thread lane the parent false"));
    expect(() => lineage([{ ...thread("lane"), lineage: [] as never }], "lane")).toThrow(noLineage("T3 gives thread lane the lineage []"));
  });

  test("the lineage follows a parent that T3 archived, and reads the archive only when the active threads lack a parent", async () => {
    for (const [archived, chain] of [[{ projects: [], threads: [thread("conductor")] }, ["lane", "conductor"]], [false, ["side-fix"]], [{ projects: [], threads: [null, { title: "no id" }, thread("conductor")] }, ["lane", "conductor"]]] as const) {
      const stub = await startT3Stub({ shell: { projects: [], threads: [thread("lane", "conductor"), thread("side-fix")] }, archived: archived as never });
      try {
        const home = temp.make("t3-home-");
        mkdirSync(join(home, ".t3/userdata"), { recursive: true });
        copyFileSync(join(stub.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
        expect(await chainOf(chain[0], t3Threads(home))).toEqual([...chain]);
      } finally { await stub.stop(); }
    }
    const down = await startT3Stub({ shell: { projects: [], threads: [thread("lane", "conductor")] }, archived: false as never });
    try {
      const home = temp.make("t3-home-");
      mkdirSync(join(home, ".t3/userdata"), { recursive: true });
      copyFileSync(join(down.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
      await expect(chainOf("lane", t3Threads(home))).rejects.toThrow("No mode: the T3 lineage of thread lane could not be read (T3 RPC request failed)");
    } finally { await down.stop(); }
    for (const [shell, archived, which] of [[[thread("lane", "conductor")], "", "archived"], ["", [thread("lane", "conductor"), thread("conductor")], "active"]] as const) {
      const odd = await startT3Stub({ shell: { projects: [], threads: shell as never }, archived: { projects: [], threads: archived as never } });
      try {
        const home = temp.make("t3-home-");
        mkdirSync(join(home, ".t3/userdata"), { recursive: true });
        copyFileSync(join(odd.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
        await expect(chainOf("lane", t3Threads(home))).rejects.toThrow(`No mode: the T3 lineage of thread lane could not be read (T3 gave no list of ${which} threads)`);
      } finally { await odd.stop(); }
    }
  });

  test("an answer from T3 that is not a list of threads gives no mode", async () => {
    const lane = "the T3 lineage of thread lane could not be read (T3 gave no list of threads)";
    for (const answer of [{}, [undefined], [{ title: "lane" }]]) await expect(chainOf("lane", async () => answer as never)).rejects.toThrow(lane);
  });

  test("a thread's own grant needs no lineage; without one, a lineage T3 cannot give in full gives no mode", async () => {
    await expect(modeOf([], [thread("lane", "gone")], "lane", "own/tools")).rejects.toThrow(noLineage("T3 does not list thread gone, which started thread lane"));
    expect((await modeOf([grant("supervised", "lane")], [thread("lane", "gone")], "lane", "own/tools")).mode).toBe("supervised");
  });

  test("a ledger row whose words do not grant its mode counts for nothing", async () => {
    const forged: ModeGrant = { ...grant("full", "lane"), words: '2026-11-27 "Run the tests for full mode."' };
    expect((await modeOf([forged], [thread("lane")], "lane")).mode).toBe("supervised");
  });
});

describe("the mode of a proof or decision command", () => {
  const modesIn = (home: string, env: Env, threads: () => Promise<ShellThread[]>) => commandModes({ ...env, T3CODE_THREAD_ID: "lane" }, () => localLedger(home).read(), threads);

  test("goes by the thread's grant, never by a mode the settings the environment names bring in", async () => {
    const env = settings({ "pull-requests.mode": "full", "pull-requests.repoModes": "own/tools=full", "pull-requests.autonomy": "end", "pull-requests.threadMode": "full" });
    expect((await modesIn(ledgerHome([grant("supervised", "lane")]), env, async () => [thread("lane")])()).mode).toBe("supervised");
    expect((await modesIn(ledgerHome([]), env, async () => [thread("lane")])("own/tools")).mode).toBe("supervised");
    const unreadable = ledgerHome("unreadable");
    await expect(commandModes(env, () => localLedger(unreadable).read(), async () => [])()).rejects.toThrow("No mode: the decision ledger could not be read");
  });

  test("is read at the first call that asks, kept for the run, and needs no T3 for a thread with its own grant", async () => {
    const home = ledgerHome([]);
    const modes = modesIn(home, settings({}), async () => { throw new Error("T3 is down"); });
    writeFileSync(ledgerPath(home), `${JSON.stringify(grant("full", "lane"))}\n`);
    expect([(await modes("own/tools")).mode, (await modes("own/other")).mode]).toEqual(["full", "full"]);
    writeFileSync(ledgerPath(home), `${JSON.stringify(grant("supervised", "lane", "2026-11-27T09:00:00.000Z"))}\n`);
    expect((await modes()).mode).toBe("full");
  });

  test("is none while the decision ledger or the lineage cannot be read, and the call stops naming the source", async () => {
    const env = settings({});
    await expect(modesIn(ledgerHome("unreadable"), env, async () => [thread("lane")])()).rejects.toThrow("No mode: the decision ledger could not be read (EISDIR");
    await expect(modesIn(ledgerHome([]), env, async () => { throw new Error("T3 is down"); })()).rejects.toThrow(noLineage("T3 is down"));
  });
});

const racingHub = (landsFirst: LedgerEvent): Ssh => {
  const hub = withFakeEngine(temp.make("mode-hub-"));
  let landed = false;
  return async (_alias, command, input) => {
    if (input !== undefined && !landed) {
      landed = true;
      mkdirSync(dirname(ledgerPath(hub)), { recursive: true });
      appendFileSync(ledgerPath(hub), `${JSON.stringify(landsFirst)}\n`);
    }
    const ran = Bun.spawnSync(["sh", "-c", command], { env: { HOME: hub, PATH: process.env.PATH }, stdin: input === undefined ? "ignore" : Buffer.from(input) });
    return { code: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
  };
};

describe("hedge mode", () => {
  const card = (choice: string, question: string, id = choice, at = "2026-11-27T08:00:00.000Z", where = "conductor"): ThreadWord => ({ thread: where, id, text: choice, answered: question, at, source: "question" });
  const typed = (text: string, where = "conductor"): ThreadWord => ({ thread: where, id: `t-${text}`, text, answered: "", at: "2026-11-27T08:00:00.000Z", source: "typed" });
  const context = (words: ThreadWord[], threads: ShellThread[], printed: string[]): ModeContext => {
    const home = temp.make("mode-home-");
    return { home, cwd: home, env: settings({}), print: (text) => printed.push(text), threadWords: async (id) => words.filter((one) => one.thread === id), threads: async () => threads, repository: () => "own/tools" };
  };
  const threads = [thread("conductor"), thread("lane", "conductor"), thread("lane-2", "conductor"), thread("side-fix")];
  const noGrant = "Mode: Supervised\nfrom: no grant for this thread or its repository";
  const strictAuto = "Mode: Auto\nfrom: the repository grant for own/strict of 2026-11-27 in thread conductor";
  const grantStrict = (run: ModeContext) => {
    mkdirSync(dirname(ledgerPath(run.home)), { recursive: true });
    appendFileSync(ledgerPath(run.home), `${JSON.stringify({ type: "mode", mode: "auto", repo: "own/strict", words: '2026-11-27 "mode auto"', thread: "conductor", message: "strict", machine: "box", at: "2026-11-27T08:00:00.000Z" })}\n`);
    return run;
  };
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
    expect(printed.at(-1)).toBe("Mode: Full\nfrom: inherited from thread conductor, granted 2026-11-27 in thread conductor\nrepository: own/tools\nlabel: mode:full");
    await modeCommand(["show", "--thread", "side-fix"], run);
    expect(printed.at(-1)).toStartWith(noGrant);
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

  test("a lane's answer newer than its own grant counts over a parent's newer grant; an older or as new and wider answer is refused", async () => {
    const printed: string[] = [];
    const run = context([
      card("mode full", "Which mode should thread lane run in?", "lane-first", "2026-11-27T01:00:00.000Z"),
      card("mode supervised", "Which mode should thread conductor run in?", "parent", "2026-11-27T03:00:00.000Z"),
      card("mode supervised", "Which mode should thread lane run in?", "lane-newer", "2026-11-27T02:00:00.000Z"),
      card("mode full", "Which mode should thread lane run in?", "lane-older", "2026-11-27T01:30:00.000Z"),
      card("mode full", "Which mode should thread lane run in?", "lane-tie", "2026-11-27T02:00:00.000Z"),
    ], threads, printed);
    expect(await set(run, "full", "mode full", "lane-first", "conductor", "lane")).toBe(0);
    expect(await set(run, "supervised", "mode supervised", "parent")).toBe(0);
    expect(await set(run, "supervised", "mode supervised", "lane-newer", "conductor", "lane")).toBe(0);
    for (const message of ["lane-older", "lane-tie"]) {
      await expect(set(run, "full", "mode full", message, "conductor", "lane")).rejects.toThrow("Thread lane runs in mode supervised on an answer of 2026-11-27 in thread conductor, newer than this one or as new and stricter");
    }
    await modeCommand(["show", "--thread", "lane"], run);
    expect(printed.at(-1)).toStartWith("Mode: Supervised\nfrom: granted");
  });

  test("an answer that a newer answer for the same lane overtakes while it is recorded prints the mode the ledger gives, not the one asked for", async () => {
    const printed: string[] = [];
    const newer: ModeGrant = { type: "mode", mode: "supervised", for: "lane", words: '2026-11-27 "mode supervised"', thread: "conductor", message: "newer", machine: "box", at: "2026-11-27T09:00:00.000Z" };
    const run = { ...context([card("mode full", "Which mode should thread lane run in?", "lane")], threads, printed), ssh: racingHub(newer), env: settings({ "hub.alias": "hub" }) };
    expect(await set(run, "full", "mode full", "lane", "conductor", "lane")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Supervised for thread lane, as a grant recorded while this answer was written decides over the answer for mode full\nlabel: mode:supervised");
  });

  test("set prints the recorded mode from the lineage it read before the write, so T3 going down after the write fails nothing", async () => {
    const printed: string[] = [];
    const other: ModeGrant = { type: "mode", mode: "supervised", for: "side-fix", words: '2026-11-27 "mode supervised"', thread: "side-fix", message: "other", machine: "box", at: "2026-11-27T10:00:00.000Z" };
    const run = { ...context([card("mode full", "Which mode should thread lane run in?", "lane")], threads, printed), threads: async () => { if ((await localLedger(run.home).read()).length > 1) throw new Error("T3 restarted"); return threads; } };
    mkdirSync(dirname(ledgerPath(run.home)), { recursive: true });
    writeFileSync(ledgerPath(run.home), `${JSON.stringify(other)}\n`);
    expect(await set(run, "full", "mode full", "lane", "conductor", "lane")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Full for thread lane\nlabel: mode:full");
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

  test("an answer in the thread it names records while T3 no longer lists the thread that started it, and gives that thread its mode again", async () => {
    const printed: string[] = [];
    const orphaned = [thread("lane", "gone"), thread("grill", "lane")];
    const run = context([card("mode supervised", "Which mode should thread lane run in?", "own", undefined, "lane"), card("mode full", "Which mode should thread grill run in?", "for-grill", undefined, "lane")], orphaned, printed);
    await expect(modeCommand(["show", "--thread", "lane"], run)).rejects.toThrow("No mode: the T3 lineage of thread lane could not be read");
    expect(await set(run, "supervised", "mode supervised", "own", "lane")).toBe(0);
    await modeCommand(["show", "--thread", "lane"], run);
    expect(printed.at(-1)).toStartWith("Mode: Supervised\nfrom: granted");
    await expect(set(run, "full", "mode full", "for-grill", "lane", "grill")).rejects.toThrow("No mode: the T3 lineage of thread grill could not be read");
  });

  test("without its lineage, an answer in the thread it names records only when it is newer than every grant in the ledger, also with a lost middle thread", async () => {
    const run = context([
      card("mode full", "Which mode should thread lane run in?", "stale", "2026-11-27T08:00:00.000Z", "lane"),
      card("mode supervised", "Which mode should thread root run in?", "parent", "2026-11-27T09:00:00.000Z", "root"),
      card("mode auto", "Which mode should thread lane run in?", "tie", "2026-11-27T09:00:00.000Z", "lane"),
      card("mode supervised", "Which mode should thread lane run in?", "fresh", "2026-11-27T10:00:00.000Z", "lane"),
      card("mode supervised", "Which mode should thread lane run in?", "late", "2026-11-27T10:30:00.000Z", "lane"),
      card("mode full", "Which mode should thread other run in?", "unrelated", "2026-11-27T11:00:00.000Z", "other"),
      card("mode supervised", "Which mode should thread lane run in?", "under-own", "2026-11-27T11:30:00.000Z", "lane"),
      card("mode full", "Which mode should thread lane run in?", "own", "2026-11-27T12:00:00.000Z", "lane"),
    ], [thread("root"), thread("conductor", "root"), thread("lane", "conductor"), thread("other")], []);
    const orphaned = { ...run, threads: async () => [thread("root"), thread("lane", "conductor"), thread("other")] };
    const refused = (thread: string, mode: string) => `T3 gives no lineage for thread lane, and the ledger holds a grant for thread ${thread} in mode ${mode}, as new as this answer or newer`;
    expect(await set(run, "supervised", "mode supervised", "parent", "root")).toBe(0);
    for (const [mode, message] of [["full", "stale"], ["auto", "tie"]] as const) {
      await expect(set(orphaned, mode, `mode ${mode}`, message, "lane")).rejects.toThrow(refused("root", "supervised"));
    }
    expect(await set(orphaned, "supervised", "mode supervised", "fresh", "lane")).toBe(0);
    expect(await set(orphaned, "supervised", "mode supervised", "fresh", "lane")).toBe(0);
    expect(await set(run, "full", "mode full", "unrelated", "other")).toBe(0);
    await expect(set(orphaned, "supervised", "mode supervised", "late", "lane")).rejects.toThrow(refused("other", "full"));
    expect(await set(orphaned, "full", "mode full", "own", "lane")).toBe(0);
    await expect(set(orphaned, "supervised", "mode supervised", "under-own", "lane")).rejects.toThrow(refused("lane", "full"));
  });

  test("set --repo records the answer for the exact scope its question names, so a thread's answer or a narrower card never widens to a repository", async () => {
    const printed: string[] = [];
    const run = context([
      card("mode full", `Which mode should repository \`own/*\` run in? ${disclosure}`, "owner"),
      card("mode full", "Which mode should thread conductor run in?", "thread-card"),
      card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "narrow"),
      typed("mode full"),
    ], threads, printed);
    const setRepo = (scope: string, message: string) => modeCommand(["set", "full", "--thread", "conductor", "--message", message, "--words", '2026-11-27 "mode full"', "--repo", scope], run);
    await expect(setRepo("own/*", "thread-card")).rejects.toThrow('does not start with "Which mode should repository `own/*` run in?"');
    await expect(setRepo("own/*", "narrow")).rejects.toThrow('does not start with "Which mode should repository `own/*` run in?"');
    await expect(setRepo("*", "owner")).rejects.toThrow('does not start with "Which mode should repository `*` run in?"');
    await expect(setRepo("own", "owner")).rejects.toThrow("--repo takes owner/name, owner/* or *, not own");
    await expect(setRepo("own/*", "t-mode full")).rejects.toThrow("is a typed message");
    await expect(modeCommand(["set", "full", "--thread", "conductor", "--message", "owner", "--words", '2026-11-27 "mode full"', "--repo", "own/*", "--for", "lane"], run)).rejects.toThrow("Pass --for or --repo, not both");
    expect(await setRepo("own/*", "owner")).toBe(0);
    expect(await setRepo("OWN/*", "owner")).toBe(0);
    expect(printed.at(-1)).toContain("already recorded");
    const recorded = readFileSync(join(run.home, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(recorded).toHaveLength(1);
    for (const thread of ["conductor", "lane"]) {
      await modeCommand(["show", "--thread", thread, "--repo", "other/tools"], run);
      expect(printed.at(-1)).toStartWith(noGrant);
    }
    for (const repository of ["own/tools", "own/strict"]) {
      await modeCommand(["show", "--thread", "side-fix", "--repo", repository], run);
      expect(printed.at(-1)).toBe(`Mode: Full\nfrom: the repository grant for own/* of 2026-11-27 in thread conductor\nrepository: ${repository}\nlabel: mode:full`);
    }
    await modeCommand(["show", "--thread", "side-fix", "--repo", "other/tools"], run);
    expect(printed.at(-1)).toStartWith(noGrant);
  });

  test("a Full repository grant needs the question that says Full merges there alone and nothing else, since T3 keeps the question and not the option descriptions", async () => {
    const printed: string[] = [];
    const run = context([
      card("mode full", "Which mode should repository `own/*` run in? Every repository of own.", "generic"),
      card("mode full", "Which mode should repository `own/*` run in? Full merges pull requests in every repository this scope covers.", "partial"),
      card("mode full", `Which mode should repository \`own/*\` run in? Hedge used to say: ${disclosure} Now this answer is for planning only.`, "retracted"),
      card("mode full", `Which mode should repository \`own/*\` run in? ${disclosure} Not yet: this answer is for planning only.`, "taken-back"),
      card("mode supervised", "Which mode should repository `own/*` run in?", "strict", "2026-11-27T11:00:00.000Z"),
      card("mode full", `Which mode should repository \`own/*\` run in?\n**${disclosure.replace("on its own", "on  its own")}**`, "disclosed", "2026-11-27T12:00:00.000Z"),
    ], threads, printed);
    const setRepo = (mode: string, message: string) => modeCommand(["set", mode, "--thread", "conductor", "--message", message, "--words", `2026-11-27 "mode ${mode}"`, "--repo", "own/*"], run);
    for (const message of ["generic", "partial", "retracted", "taken-back"]) await expect(setRepo("full", message)).rejects.toThrow(`on a question that does not say what mode full does there: "${disclosure}"`);
    await expect(setRepo("full", "generic")).rejects.toThrow(`ask them with your question tool: "Which mode should repository \`own/*\` run in? ${disclosure}"`);
    expect(existsSync(join(run.home, ".local/state/hedge/decisions.jsonl"))).toBe(false);
    expect(await setRepo("supervised", "strict")).toBe(0);
    expect(await setRepo("full", "disclosed")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Full for repository own/*");
  });

  test("a Full answer to a repository question that T3's reader cuts at its cap is refused, so text past the cap never limits the approval unseen", async () => {
    const limited = `Which mode should repository \`own/*\` run in? ${disclosure}${" ".repeat(1000)}Not yet: this answer is for planning only.`;
    const item = { item: { id: "q1", requestId: "r1", type: "user_input_request", startedAt: "2026-11-27T08:00:00Z", updatedAt: "2026-11-27T08:00:00Z", questionAnswer: { questionTextById: { "0": limited }, answers: { "0": "mode full" } } } };
    const client = {
      getShell: async () => ({ projects: [], threads: [{ id: "conductor" }] }),
      call: async () => ({ projects: [], threads: [] }),
      get: async () => ({ projection: { visibleTurnItems: [item] }, historyCursor: null, hasMoreHistory: false }),
    };
    const words: ThreadWord[] = [];
    const run = context(words, threads, []);
    words.push(...await readThreadWords(client as never, "conductor", writeT3EventStore(join(run.home, "statev2.sqlite"), [{ thread: "conductor", request: "r1", command: "0f38263e-3c0c-45c0-9c6c-1a73d6000001" }])));
    expect(words.map((word) => [word.id, word.text, word.answered.length])).toEqual([["q1:0", "mode full", 1000]]);
    await expect(modeCommand(["set", "full", "--thread", "conductor", "--message", "q1:0", "--words", '2026-11-27 "mode full"', "--repo", "own/*"], run)).rejects.toThrow("on a question that does not say what mode full does there");
    expect(existsSync(join(run.home, ".local/state/hedge/decisions.jsonl"))).toBe(false);
  });

  test("an older answer for a repository scope never replaces a newer one", async () => {
    const run = context([
      card("mode supervised", "Which mode should repository `own/tools` run in?", "late", "2026-11-27T09:00:00.000Z"),
      card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "early", "2026-11-27T08:00:00.000Z"),
      card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "oldest", "2026-11-27T07:00:00.000Z"),
    ], threads, []);
    const setRepo = (mode: string, message: string) => modeCommand(["set", mode, "--thread", "conductor", "--message", message, "--words", `2026-11-27 "mode ${mode}"`, "--repo", "own/tools"], run);
    expect(await setRepo("full", "early")).toBe(0);
    expect(await setRepo("supervised", "late")).toBe(0);
    await expect(setRepo("full", "oldest")).rejects.toThrow("Repository own/tools runs in mode supervised on an answer of 2026-11-27 in thread conductor, newer than this one or as new and as strict");
  });

  test("a repository answer that a newer grant overtakes while it is recorded says that the newer grant decides", async () => {
    const printed: string[] = [];
    const newer = { type: "mode", mode: "supervised", repo: "own/tools", words: '2026-11-27 "mode supervised"', thread: "conductor", message: "newer", machine: "box", at: "2026-11-27T09:00:00.000Z" } as LedgerEvent;
    const run = { ...context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "older")], threads, printed), ssh: racingHub(newer), env: settings({ "hub.alias": "hub" }) };
    expect(await setRepoIn(run)("full", "older", "own/tools")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Supervised for repository own/tools, as a grant recorded while this answer was written decides over the answer for mode full.");
    const same: string[] = [];
    const sameMode = { ...newer, mode: "full", words: '2026-11-27 "mode full"' } as LedgerEvent;
    const again = { ...context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "older")], threads, same), ssh: racingHub(sameMode), env: settings({ "hub.alias": "hub" }) };
    expect(await setRepoIn(again)("full", "older", "own/tools")).toBe(0);
    expect(same.at(-1)).toStartWith("Mode: Full for repository own/tools, as a grant recorded while this answer was written decides over the answer for mode full.");
  });

  test("two times written differently for the same instant are one time, so the wider answer after the stricter one is refused", async () => {
    const run = context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "wide", "2026-11-27T08:00:00.000Z")], threads, []);
    const strict = { type: "mode", mode: "supervised", repo: "own/tools", words: '2026-11-27 "mode supervised"', thread: "conductor", message: "strict", machine: "box", at: "2026-11-27T08:00:00Z" };
    mkdirSync(dirname(ledgerPath(run.home)), { recursive: true });
    writeFileSync(ledgerPath(run.home), `${JSON.stringify(strict)}\n`);
    await expect(setRepoIn(run)("full", "wide", "own/tools")).rejects.toThrow("Repository own/tools runs in mode supervised");
  });

  test("of two answers for a scope at the same time, the stricter one counts in either order of recording", async () => {
    const answers = [
      card("mode supervised", "Which mode should repository `own/tools` run in?", "strict", "2026-11-27T09:00:00.000Z"),
      card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "wide", "2026-11-27T09:00:00.000Z"),
    ];
    const strictFirst = context(answers, threads, []);
    expect(await setRepoIn(strictFirst)("supervised", "strict", "own/tools")).toBe(0);
    await expect(setRepoIn(strictFirst)("full", "wide", "own/tools")).rejects.toThrow("Repository own/tools runs in mode supervised on an answer of 2026-11-27 in thread conductor, newer than this one or as new and as strict");
    expect(await setRepoIn(strictFirst)("supervised", "strict", "own/tools")).toBe(0);
    const printed: string[] = [];
    const wideFirst = context(answers, threads, printed);
    expect(await setRepoIn(wideFirst)("full", "wide", "own/tools")).toBe(0);
    expect(await setRepoIn(wideFirst)("supervised", "strict", "own/tools")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Supervised for repository own/tools");
  });

  const setRepoIn = (run: ModeContext) => (mode: string, message: string, scope: string) => modeCommand(["set", mode, "--thread", "conductor", "--message", message, "--words", `2026-11-27 "mode ${mode}"`, "--repo", scope], run);

  test("a wider repository answer names the narrower grants that still come first", async () => {
    const printed: string[] = [];
    const setRepo = setRepoIn(context([
      card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "narrow"),
      card("mode supervised", "Which mode should repository `*` run in?", "every", "2026-11-27T09:00:00.000Z"),
    ], threads, printed));
    expect(await setRepo("full", "narrow", "own/tools")).toBe(0);
    expect(await setRepo("supervised", "every", "*")).toBe(0);
    expect(printed.at(-1)).toBe("Mode: Supervised for repository *. A thread's own or inherited grant still comes first, and so do the grants for own/tools (full).");
  });

  test("a repository card names its scope in inline code, so no emphasis can hide part of it", async () => {
    const printed: string[] = [];
    const setRepo = setRepoIn(context([
      card("mode full", `Which mode should repository \`own/site\` run in? ${disclosure}`, "code"),
      card("mode full", `“Which mode should repository \`own/*\` run in?” ${disclosure}`, "quoted"),
      card("mode full", `Which mode should repository \`own/_tools_\` run in? ${disclosure}`, "underscores"),
      card("mode full", `Which mode should repository own/tools run in? ${disclosure}`, "plain"),
      card("mode full", `Which mode should repository own/_tools_ run in? ${disclosure}`, "emphasis"),
      card("mode full", `**Which mode should repository \`own/tools\` run in?** ${disclosure}`, "bold-question"),
      card("mode full", `*Which mode should repository \`example/*\` run in? ${disclosure}`, "italic-star"),
      card("mode full", `Which mode should repository \`own/**\` run in? ${disclosure}`, "code-stars"),
      card("mode full", `Which mode should repository \`*****\` run in? ${disclosure}`, "five-stars"),
      card("mode full", `Which mode should repository \`own/..\` run in? ${disclosure}`, "dots"),
      card("mode full", `Which mode should repository \`\u212Aite/*\` run in? ${disclosure}`, "kelvin"),
    ], threads, printed));
    await expect(setRepo("full", "kelvin", "kite/*")).rejects.toThrow('does not start with "Which mode should repository `kite/*` run in?"');
    await expect(setRepo("full", "kelvin", "\u212Aite/*")).rejects.toThrow("--repo takes owner/name, owner/* or *, not \u212Aite/*");
    for (const [message, scope] of [["code", "own/site"], ["quoted", "own/*"], ["underscores", "own/_tools_"]]) expect(await setRepo("full", message!, scope!)).toBe(0);
    for (const [message, scope] of [["plain", "own/tools"], ["emphasis", "own/_tools_"], ["bold-question", "own/tools"], ["italic-star", "example/*"], ["code-stars", "own/*"], ["five-stars", "*"]]) {
      await expect(setRepo("full", message!, scope!)).rejects.toThrow(`does not start with "Which mode should repository \`${scope}\` run in?"`);
    }
    await expect(setRepo("full", "dots", "own/..")).rejects.toThrow("--repo takes owner/name, owner/* or *, not own/..");
  });

  test("a repository grant's source never starts with the words an earlier mode-full skill reads as the thread's own grant", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "tools")], threads, printed);
    expect(await setRepoIn(run)("full", "tools", "own/tools")).toBe(0);
    await modeCommand(["show", "--thread", "side-fix", "--repo", "own/tools"], run);
    const from = /\nfrom: (.*)\n/.exec(printed.at(-1)!)?.[1] ?? "";
    expect(from).toStartWith("the repository grant for own/tools");
    expect(from).not.toMatch(/^(?:granted|inherited from thread)/);
  });

  test("show matches a grant for * only for a named repository", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", `Which mode should repository \`*\` run in? ${disclosure}`, "every")], threads, printed);
    expect(await setRepoIn(run)("full", "every", "*")).toBe(0);
    const { repository: _, ...outside } = run;
    await modeCommand(["show", "--thread", "side-fix"], outside);
    expect(printed.at(-1)).toStartWith(noGrant);
    for (const named of ["", "tools", "own/*", "*", "own/..", "../tools", "-own/tools", "_own/tools", "own.er/tools"]) await expect(modeCommand(["show", "--thread", "side-fix", "--repo", named], outside)).rejects.toThrow(`--repo takes owner/name, not ${named}`);
    await modeCommand(["show", "--thread", "side-fix", "--repo", "alex_acme/tools"], outside);
    expect(printed.at(-1)).toStartWith("Mode: Full");
  });

  test("a repository answer the ledger holds prints its mode when the hub drops after the read-back", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "late")], threads, printed);
    const remote = withFakeEngine(temp.make("hub-home-"));
    let appended = false;
    let reads = 0;
    const hub: ModeContext = {
      ...run,
      env: { HEDGE_SETTINGS: JSON.stringify({ ...JSON.parse(run.env.HEDGE_SETTINGS!), "hub.alias": "hedge-hub" }) },
      ssh: async (_host, command, stdin) => {
        if (stdin !== undefined) appended = true;
        else if (appended && ++reads > 1) return { code: 255, stdout: "", stderr: "Connection refused" };
        const child = Bun.spawn(["bash", "-c", command], { env: { HOME: remote, PATH: process.env.PATH }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { code, stdout, stderr };
      },
    };
    expect(await setRepoIn(hub)("full", "late", "own/tools")).toBe(0);
    expect(printed.at(-1)).toStartWith("Mode: Full for repository own/tools.");
  });

  test("a repository answer recorded only in a row that grants nothing is recorded again", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", `Which mode should repository \`own/tools\` run in? ${disclosure}`, "answer")], threads, printed);
    const file = join(run.home, ".local/state/hedge/decisions.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: "mode", mode: "auto", repo: "own/tools", words: '2026-11-27 "mode supervised"', thread: "conductor", message: "answer", machine: "box", at: "2026-11-27T08:00:00.000Z" })}\n`);
    expect(await setRepoIn(run)("full", "answer", "own/tools")).toBe(0);
    expect(printed.at(-1)).toBe("Mode: Full for repository own/tools. A thread's own or inherited grant still comes first.");
    await modeCommand(["show", "--thread", "side-fix"], run);
    expect(printed.at(-1)).toStartWith("Mode: Full\nfrom: the repository grant for own/tools");
  });

  test("the narrower grants a wider answer names are read without case, as the resolver reads them", async () => {
    const printed: string[] = [];
    const run = context([card("mode full", `Which mode should repository \`*\` run in? ${disclosure}`, "every", "2026-11-27T10:00:00.000Z")], threads, printed);
    const file = join(run.home, ".local/state/hedge/decisions.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const row = (mode: string, repo: string, at: string) => JSON.stringify({ type: "mode", mode, repo, words: `2026-11-27 "mode ${mode}"`, thread: "conductor", message: `m-${at}`, machine: "box", at });
    writeFileSync(file, `${row("full", "Own/*", "2026-11-27T08:00:00.000Z")}\n${row("supervised", "own/*", "2026-11-27T09:00:00.000Z")}\n`);
    expect(await setRepoIn(run)("full", "every", "*")).toBe(0);
    expect(printed.at(-1)).toBe("Mode: Full for repository *. A thread's own or inherited grant still comes first, and so do the grants for own/* (supervised).");
  });

  test("a ledger row that names both a thread and a repository, or a scope that is no repository, grants nothing", async () => {
    const env = settings({});
    const row = { type: "mode", mode: "full", words: '2026-11-27 "mode full"', thread: "conductor", message: "m", machine: "box", at: "2026-11-27T08:00:00.000Z" };
    for (const bad of [{ ...row, for: "lane", repo: "own/tools" }, { ...row, repo: "own" }, { ...row, repo: "own/tools/x" }, { ...row, for: "lane", repo: null }, { ...row, for: null, repo: "own/tools" }]) {
      const home = temp.make("bad-row-");
      mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
      writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify(bad)}\n`);
      expect((await commandModes({ ...env, T3CODE_THREAD_ID: "lane" }, () => localLedger(home).read(), async () => [thread("lane")])("own/tools")).mode).toBe("supervised");
    }
  });

  test("a card names its thread in either T3 id form", async () => {
    const run = context([card("mode full", "Which mode should thread lane run in?", "bare"), card("mode full", "Which mode should thread `t3:lane` run in?", "code")], [thread("conductor"), thread("t3:lane", "conductor")], []);
    expect(await set(run, "full", "mode full", "bare", "conductor", "t3:lane")).toBe(0);
    expect(await set(run, "full", "mode full", "code", "conductor", "lane")).toBe(0);
  });

  test("show reads the repository from the checkout's GitHub origin, with or without a trailing slash", async () => {
    for (const origin of ["https://github.com/own/strict/", "git@github.com:own/strict.git", "ssh://git@github.com/own/strict.git", "https://token@github.com/own/strict", "https://GITHUB.COM/own/strict", "https://www.github.com/own/strict.git", ["https://app", "pw@github.com/own/strict.git"].join(":")]) {
      const printed: string[] = [];
      const { repository: _, ...run } = grantStrict(context([], threads, printed));
      Bun.spawnSync(["git", "init", "-q", run.cwd]);
      Bun.spawnSync(["git", "-C", run.cwd, "remote", "add", "origin", origin]);
      await modeCommand(["show", "--thread", "side-fix"], run);
      expect(printed.at(-1)).toStartWith(strictAuto);
    }
  });

  test("show reads no repository from an origin on another host or a local path, even one whose name or path holds github.com", async () => {
    for (const origin of ["https://notgithub.com/own/strict", "https://git.example.net/github.com/own/strict.git", "git@github.com.example.net:own/strict.git", "github.com/own/strict", "evil.example:x@github.com:own/strict", "https://github.com/own/strict!", "https://github.com/own/*", "https:github.com/unused/../own/strict", "https://github.com/unused/../own/strict", "https://github.com:443/own/strict", "https://github.com/own/str%69ct", "https://evil.example?x@github.com/own/strict", "https://evil.example#x@github.com/own/strict", "https://evil.example\\x@github.com/own/strict", "https://evil.example/x@github.com/own/strict"]) {
      const printed: string[] = [];
      const { repository: _, ...run } = grantStrict(context([], threads, printed));
      Bun.spawnSync(["git", "init", "-q", run.cwd]);
      Bun.spawnSync(["git", "-C", run.cwd, "remote", "add", "origin", origin]);
      await modeCommand(["show", "--thread", "side-fix"], run);
      expect(printed.at(-1)).toStartWith(noGrant);
    }
  });

  test("show stops and names the decision ledger while it cannot be read", async () => {
    const run = context([], threads, []);
    mkdirSync(join(run.home, ".local/state/hedge/decisions.jsonl"), { recursive: true });
    await expect(modeCommand(["show", "--thread", "lane", "--repo", "own/tools"], run)).rejects.toThrow("No mode: the decision ledger could not be read (EISDIR");
  });

  test("show stops on an unread decision ledger before it names the checkout's repository", async () => {
    const said: string[] = [];
    for (const unreadable of [true, false]) {
      const printed: string[] = [];
      const { repository: _, ...run } = context([], threads, printed);
      Bun.spawnSync(["git", "init", "-q", run.cwd]);
      Bun.spawnSync(["git", "-C", run.cwd, "remote", "add", "origin", "https://github.com/own/strict"]);
      if (unreadable) mkdirSync(join(run.home, ".local/state/hedge/decisions.jsonl"), { recursive: true });
      else grantStrict(run);
      const shown = await modeCommand(["show", "--thread", "side-fix"], run).then(() => printed.join("\n").split("\n").slice(0, 2).join("\n"), (error: Error) => error.message.split(" (")[0]!);
      said.push(shown);
    }
    expect(said).toEqual(["No mode: the decision ledger could not be read", strictAuto]);
  });

  describe("while the decision ledger cannot be read", () => {
    const unreadable = "EISDIR: illegal operation on a directory, read";
    const cachedAt = "2026-12-04T08:00:00.000Z";
    const source = "local";
    const noLedger = `No mode: the decision ledger could not be read (${unreadable}). Hedge gives no lower or higher mode in its place.`;
    const breakLedger = (run: ModeContext) => { rmSync(ledgerPath(run.home)); mkdirSync(ledgerPath(run.home)); };
    const show = (run: ModeContext) => modeCommand(["show", "--thread", "side-fix", "--repo", "own/strict"], run);
    const cachedLine = (age: string, at = cachedAt, problem = unreadable) => `ledger: the decision ledger could not be read (${problem}). This is this machine's last read of it, of ${at}, ${age} old: a grant since then does not show. The proof and decision commands and the merge hook still need the ledger itself.`;
    const tooOld = `No mode: the decision ledger could not be read (${unreadable}; this machine's last read of it, of ${cachedAt}, is older than 24 hours). Hedge gives no lower or higher mode in its place.`;
    const readsIn = (home: string) => join(home, ".local/state/hedge/logs/mode-ledger");
    const saveRead = (home: string, at: string, text: string, pid = 1) => {
      mkdirSync(readsIn(home), { recursive: true });
      writeFileSync(join(readsIn(home), `${String(Date.parse(at)).padStart(15, "0")}-${pid}.json`), text);
    };
    const savedText = (home: string) => readdirSync(readsIn(home)).map((name) => readFileSync(join(readsIn(home), name), "utf8")).join("\n");
    const firstLine = (run: ModeContext, printed: string[]) => show(run).then(() => printed.at(-1)!.split("\n")[0], (error: Error) => error.message);
    const refusal: SshResult = { code: 255, stdout: "", stderr: "ssh: connect to host hub port 22: Connection refused" };
    const refused = "hub hub unreachable over SSH (ssh: connect to host hub port 22: Connection refused)";
    const repoRow = (mode: string, at: string, message: string) => ({ type: "mode", mode, repo: "own/strict", words: `2026-11-27 "mode ${mode}"`, thread: "conductor", message, machine: "box", at });
    type Held = { run: () => SshResult; answer: (result: SshResult) => void };
    const fakeHub = () => {
      const home = withFakeEngine(temp.make("mode-hub-"));
      const run = (command: string, input?: string): SshResult => {
        const ran = Bun.spawnSync(["sh", "-c", command], { env: { HOME: home, PATH: process.env.PATH }, stdin: input === undefined ? "ignore" : Buffer.from(input) });
        return { code: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
      };
      const held: Held[] = [];
      let arrived = () => {};
      const hub = {
        hold: false,
        down: false,
        ssh: (async (_alias, command, input) => {
          if (hub.down) return refusal;
          if (!hub.hold) return run(command, input);
          return new Promise<SshResult>((answer) => { held.push({ run: () => run(command, input), answer }); arrived(); });
        }) as Ssh,
        next: async () => {
          while (!held.length) await new Promise<void>((go) => { arrived = go; });
          return held.shift()!;
        },
        grant: (row: object) => { mkdirSync(dirname(ledgerPath(home)), { recursive: true }); appendFileSync(ledgerPath(home), `${JSON.stringify(row)}\n`); },
      };
      return hub;
    };
    const onHub = (hub: ReturnType<typeof fakeHub>, printed: string[], clock: () => Date, words: ThreadWord[] = []) => ({ ...context(words, threads, printed), env: settings({ "hub.alias": "hub" }), ssh: hub.ssh, now: clock });
    const conductorOnHub = async (more: ThreadWord[]) => {
      const printed: string[] = [];
      const hub = fakeHub();
      const clock = { now: new Date(cachedAt) };
      const run = onHub(hub, printed, () => clock.now, [card("mode full", modeQuestion("conductor"), "m1"), ...more]);
      expect(await set(run, "full", "mode full", "m1")).toBe(0);
      const lane = () => modeCommand(["show", "--thread", "lane"], run).then(() => printed.at(-1)!.split("\n")[0]);
      return { hub, run, clock, lane };
    };

    test("show gives the mode of this machine's last read of it, says how old the read is, and stops once the read is older than 24 hours", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const run = grantStrict({ ...context([], threads, printed), now: () => clock });
      await show(run);
      breakLedger(run);
      for (const [now, age] of [["2026-12-04T08:00:59.000Z", "0 minutes"], ["2026-12-04T08:01:30.000Z", "1 minute"], ["2026-12-04T08:59:59.000Z", "59 minutes"], ["2026-12-04T09:30:00.000Z", "1 hour"], ["2026-12-05T08:00:00.000Z", "24 hours"]] as const) {
        clock = new Date(now);
        await show(run);
        expect(printed.at(-1)).toBe(`${strictAuto}\nrepository: own/strict\nlabel: mode:auto\n${cachedLine(age)}`);
      }
      clock = new Date("2026-12-05T08:00:00.001Z");
      await expect(show(run)).rejects.toThrow(tooOld);
    });

    test("a failed read keeps the last good read, a later good read replaces it with the mode rows alone, and an unreadable read stays until a person removes it", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const run = grantStrict({ ...context([], threads, printed), now: () => clock });
      appendFileSync(ledgerPath(run.home), `${JSON.stringify({ type: "gate", repository: "own/strict", pr: 9, commit: "a".repeat(40), passed: true, machine: "box", at: cachedAt })}\n`);
      await show(run);
      const ledger = readFileSync(ledgerPath(run.home), "utf8");
      breakLedger(run);
      clock = new Date("2026-12-04T20:00:00.000Z");
      await show(run);
      clock = new Date("2026-12-05T09:00:00.000Z");
      await expect(show(run)).rejects.toThrow(tooOld);
      rmSync(ledgerPath(run.home), { recursive: true });
      writeFileSync(ledgerPath(run.home), ledger);
      saveRead(run.home, "2026-12-04T21:00:00.000Z", "{not json");
      await show(run);
      expect(readdirSync(readsIn(run.home))).toHaveLength(2);
      expect(savedText(run.home)).not.toContain("a".repeat(40));
      breakLedger(run);
      await expect(show(run)).rejects.toThrow(`No mode: the decision ledger could not be read (${unreadable})`);
      rmSync(join(readsIn(run.home), `${String(Date.parse("2026-12-04T21:00:00.000Z")).padStart(15, "0")}-1.json`));
      await show(run);
      expect(printed.at(-1)).toEndWith(cachedLine("0 minutes", "2026-12-05T09:00:00.000Z"));
    });

    test("a read that is broken, has a broken row, has no time Hedge wrote, or a time other than its name gives no mode, and so does a read dated after now that saw more; a read of another ledger is passed over", async () => {
      const row = { type: "mode", mode: "full", repo: "own/strict", words: '2026-11-27 "mode full"', thread: "conductor", message: "forged", machine: "box", at: "2026-11-27T08:00:00.000Z" };
      const supervised = { ...row, mode: "supervised", words: '2026-11-27 "mode supervised"', at: "2026-11-27T09:00:00.000Z" };
      const good = JSON.stringify({ at: "2026-12-04T07:00:00.000Z", source, events: [row] });
      const saved = (newest: string, at = cachedAt) => {
        const printed: string[] = [];
        const run = { ...context([], threads, printed), now: () => new Date("2026-12-04T08:30:00.000Z") };
        mkdirSync(ledgerPath(run.home), { recursive: true });
        saveRead(run.home, "2026-12-04T07:00:00.000Z", good);
        saveRead(run.home, at, newest);
        return firstLine(run, printed);
      };
      expect(await saved(JSON.stringify({ at: cachedAt, source, events: [row, supervised] }))).toBe("Mode: Supervised");
      expect(await saved(JSON.stringify({ at: cachedAt, source: "old-hub", events: [] }))).toBe("Mode: Full");
      expect(await saved(JSON.stringify({ at: "2026-12-04T09:00:00.000Z", source, events: [] }), "2026-12-04T09:00:00.000Z")).toBe("Mode: Full");
      expect(await saved(JSON.stringify({ at: "2026-12-04T09:00:00.000Z", source, events: [row, supervised] }), "2026-12-04T09:00:00.000Z")).toStartWith(noLedger);
      for (const text of ["{not json", "", "null", "[]", JSON.stringify({ at: cachedAt, events: [] }),
        JSON.stringify({ at: cachedAt, source, events: [row, { ...supervised, message: "" }] }), JSON.stringify({ at: cachedAt, source, events: [row, { ...supervised, at: "late" }] }), JSON.stringify({ at: cachedAt, source, events: [row, "x"] }),
        JSON.stringify({ source, events: [] }), JSON.stringify({ at: "2026-12-04T08:00:00Z", source, events: [] }), JSON.stringify({ at: "2026-12-04T07:59:00.000Z", source, events: [] }), JSON.stringify({ at: cachedAt, source, events: "x" }), JSON.stringify({ at: 1, source, events: [] })]) {
        expect(await saved(text)).toStartWith(noLedger);
      }
    });

    test("a read of another ledger gives no mode, so a new hub that is down never shows the old ledger's grants, also when its name is the local ledger's tag", async () => {
      const run = grantStrict({ ...context([], threads, []), now: () => new Date(cachedAt) });
      await show(run);
      const down: Ssh = async () => ({ code: 255, stdout: "", stderr: "ssh: connect to host new-hub port 22: Connection refused" });
      await expect(show({ ...run, env: settings({ "hub.alias": "new-hub" }), ssh: down })).rejects.toThrow("No mode: the decision ledger could not be read (hub new-hub unreachable over SSH (ssh: connect to host new-hub port 22: Connection refused)). Hedge gives no lower or higher mode in its place.");
      for (const alias of ["this machine", "local"]) await expect(show({ ...run, env: settings({ "hub.alias": alias }), ssh: down })).rejects.toThrow(`No mode: the decision ledger could not be read (hub ${alias} unreachable over SSH`);
    });

    test("a slow read of the old hub that lands after a switch to a new hub keeps the new hub's read", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const oldHub = fakeHub();
      const newHub = fakeHub();
      newHub.grant(repoRow("auto", "2026-11-27T08:00:00.000Z", "strict"));
      const onOld = onHub(oldHub, printed, () => clock);
      const onNew = { ...onOld, env: settings({ "hub.alias": "new-hub" }), ssh: newHub.ssh };
      oldHub.hold = true;
      const slow = show(onOld);
      const read = await oldHub.next();
      const seen = read.run();
      clock = new Date("2026-12-04T08:01:00.000Z");
      expect(await firstLine(onNew, printed)).toBe("Mode: Auto");
      read.answer(seen);
      await slow;
      expect(printed.at(-1)).toStartWith(noGrant);
      newHub.down = true;
      expect(await firstLine(onNew, printed)).toBe("Mode: Auto");
    });

    test("a slow read that saw less never removes a newer read that turned unreadable, so the outage gives no mode", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const hub = fakeHub();
      hub.grant(repoRow("auto", "2026-11-27T08:00:00.000Z", "strict"));
      const run = onHub(hub, printed, () => clock);
      hub.hold = true;
      const slow = show(run);
      const read = await hub.next();
      const seen = read.run();
      hub.hold = false;
      hub.grant(repoRow("supervised", "2026-11-27T09:00:00.000Z", "revoked"));
      clock = new Date("2026-12-04T08:01:00.000Z");
      expect(await firstLine(run, printed)).toBe("Mode: Supervised");
      for (const name of readdirSync(readsIn(run.home))) writeFileSync(join(readsIn(run.home), name), "{not json");
      read.answer(seen);
      await slow;
      hub.down = true;
      expect(await firstLine(run, printed)).toStartWith(`No mode: the decision ledger could not be read (${refused})`);
    });

    test("a read of a new hub keeps the old hub's reads, so a switch back never revives a grant this machine saw revoked", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const oldHub = fakeHub();
      const newHub = fakeHub();
      oldHub.grant(repoRow("auto", "2026-11-27T08:00:00.000Z", "strict"));
      const onOld = onHub(oldHub, printed, () => clock);
      const onNew = { ...onOld, env: settings({ "hub.alias": "new-hub" }), ssh: newHub.ssh };
      oldHub.hold = true;
      const slow = show(onOld);
      const read = await oldHub.next();
      const seen = read.run();
      oldHub.hold = false;
      oldHub.grant(repoRow("supervised", "2026-11-27T09:00:00.000Z", "revoked"));
      clock = new Date("2026-12-04T08:01:00.000Z");
      expect(await firstLine(onOld, printed)).toBe("Mode: Supervised");
      clock = new Date("2026-12-04T08:02:00.000Z");
      await show(onNew);
      read.answer(seen);
      await slow;
      oldHub.down = true;
      expect(await firstLine(onOld, printed)).toBe("Mode: Supervised");
      newHub.down = true;
      expect(await firstLine(onNew, printed)).toStartWith("Mode: Supervised");
      expect(printed.at(-1)).toContain("ledger: the decision ledger could not be read (hub new-hub unreachable");
    });

    test("the age counts from when a good read starts to when the failed read ends, so a slow read neither outlives 24 hours nor misses a show that read meanwhile", async () => {
      const printed: string[] = [];
      let clock = new Date(cachedAt);
      const hub = fakeHub();
      hub.grant(repoRow("auto", "2026-11-27T08:00:00.000Z", "strict"));
      const run = onHub(hub, printed, () => clock);
      const slowShow = async (start: string, end: string, meanwhile = async () => {}) => {
        clock = new Date(start);
        hub.hold = true;
        const pending = show(run);
        const read = await hub.next();
        hub.hold = false;
        await meanwhile();
        clock = new Date(end);
        read.answer(refusal);
        return pending.then(() => printed.at(-1), (error: Error) => error.message);
      };
      await show(run);
      expect(await slowShow("2026-12-05T07:59:00.000Z", "2026-12-05T08:01:00.000Z")).toStartWith(`No mode: the decision ledger could not be read (${refused}; this machine's last read of it, of ${cachedAt}, is older than 24 hours)`);
      const meanwhile = async () => { clock = new Date("2026-12-04T08:10:00.000Z"); await show(run); };
      expect(await slowShow("2026-12-04T08:05:00.000Z", "2026-12-04T08:20:00.000Z", meanwhile)).toBe(`${strictAuto}\nrepository: own/strict\nlabel: mode:auto\n${cachedLine("10 minutes", "2026-12-04T08:10:00.000Z", refused)}`);
      clock = new Date("2026-12-04T09:00:00.000Z");
      hub.hold = true;
      const slowGood = show(run);
      const good = await hub.next();
      hub.hold = false;
      clock = new Date("2026-12-04T09:30:00.000Z");
      good.answer(good.run());
      await slowGood;
      hub.down = true;
      clock = new Date("2026-12-04T09:40:00.000Z");
      await show(run);
      expect(printed.at(-1)).toEndWith(cachedLine("40 minutes", "2026-12-04T09:00:00.000Z", refused));
    });

    test("of two reads, the one that saw more of the ledger wins, also when both start in the same millisecond and the other lands last", async () => {
      const printed: string[] = [];
      const hub = fakeHub();
      hub.grant(repoRow("auto", "2026-11-27T08:00:00.000Z", "strict"));
      const run = onHub(hub, printed, () => new Date(cachedAt));
      hub.hold = true;
      const early = show(run);
      const read = await hub.next();
      const seen = read.run();
      hub.hold = false;
      hub.grant(repoRow("supervised", "2026-11-27T09:00:00.000Z", "later"));
      expect(await firstLine(run, printed)).toBe("Mode: Supervised");
      read.answer(seen);
      await early;
      expect(printed.at(-1)).toStartWith(strictAuto);
      hub.down = true;
      expect(await firstLine(run, printed)).toBe("Mode: Supervised");
    });

    test("set saves the read it checks the answer against, also when it refuses the answer", async () => {
      const printed: string[] = [];
      const words = [card("mode full", modeQuestion("conductor"), "m1"), card("mode full", modeQuestion("conductor"), "m3", "2026-11-27T09:00:00.000Z")];
      const run = { ...context(words, threads, printed), now: () => new Date(cachedAt) };
      const lane = () => modeCommand(["show", "--thread", "lane"], run).then(() => printed.at(-1)!.split("\n")[0]);
      expect(await set(run, "full", "mode full", "m1")).toBe(0);
      expect(await lane()).toBe("Mode: Full");
      appendFileSync(ledgerPath(run.home), `${JSON.stringify({ ...grant("supervised", "conductor", "2026-11-27T10:00:00.000Z"), message: "elsewhere" })}\n`);
      await expect(set(run, "full", "mode full", "m3")).rejects.toThrow("Thread conductor runs in mode supervised");
      breakLedger(run);
      expect(await lane()).toBe("Mode: Supervised");
    });

    test("set's read back outranks a show that read while its write was on the way", async () => {
      const { hub, run, clock, lane } = await conductorOnHub([card("mode supervised", modeQuestion("conductor"), "m2", "2026-11-27T09:30:00.000Z")]);
      hub.hold = true;
      const setting = set(run, "supervised", "mode supervised", "m2");
      const check = await hub.next();
      check.answer(check.run());
      const write = await hub.next();
      hub.hold = false;
      clock.now = new Date("2026-12-04T08:02:00.000Z");
      expect(await lane()).toBe("Mode: Full");
      write.answer(write.run());
      expect(await setting).toBe(0);
      hub.down = true;
      expect(await lane()).toBe("Mode: Supervised");
    });

    test("a set retried on a recorded answer saves its read at the time it started, so a later show outranks it", async () => {
      const { hub, run, clock, lane } = await conductorOnHub([]);
      hub.hold = true;
      const retry = set(run, "full", "mode full", "m1");
      const check = await hub.next();
      const seen = check.run();
      hub.hold = false;
      hub.grant({ ...grant("supervised", "conductor", "2026-11-27T10:00:00.000Z"), message: "elsewhere" });
      clock.now = new Date("2026-12-04T08:02:00.000Z");
      expect(await lane()).toBe("Mode: Supervised");
      clock.now = new Date("2026-12-04T08:03:00.000Z");
      check.answer(seen);
      expect(await retry).toBe(0);
      hub.down = true;
      expect(await lane()).toBe("Mode: Supervised");
    });

    test("set saves its read back also when the read back lacks its answer", async () => {
      const { hub, run, lane } = await conductorOnHub([card("mode auto", modeQuestion("conductor"), "m2", "2026-11-27T09:30:00.000Z")]);
      hub.hold = true;
      const setting = set(run, "auto", "mode auto", "m2");
      const check = await hub.next();
      check.answer(check.run());
      const write = await hub.next();
      hub.hold = false;
      hub.grant({ ...grant("supervised", "conductor", "2026-11-27T10:00:00.000Z"), message: "elsewhere" });
      write.answer({ code: 0, stdout: "", stderr: "" });
      await expect(setting).rejects.toThrow("Not recorded");
      hub.down = true;
      expect(await lane()).toBe("Mode: Supervised");
    });

    test("set --repo saves the read it records the answer in", async () => {
      const printed: string[] = [];
      const question = `Which mode should repository \`own/strict\` run in? ${disclosure}`;
      const run = { ...context([card("mode auto", question, "r1")], threads, printed), now: () => new Date(cachedAt) };
      await show(run);
      expect(printed.at(-1)).toStartWith(noGrant);
      await modeCommand(["set", "auto", "--thread", "conductor", "--message", "r1", "--words", '2026-11-27 "mode auto"', "--repo", "own/strict"], run);
      breakLedger(run);
      await show(run);
      expect(printed.at(-1)).toStartWith(strictAuto);
    });

    test("set --repo saves the read it refuses an older answer on", async () => {
      const printed: string[] = [];
      const question = `Which mode should repository \`own/strict\` run in? ${disclosure}`;
      const run = { ...context([card("mode auto", question, "r1"), card("mode auto", question, "r3", "2026-11-27T09:00:00.000Z")], threads, printed), now: () => new Date(cachedAt) };
      const repo = (message: string) => modeCommand(["set", "auto", "--thread", "conductor", "--message", message, "--words", '2026-11-27 "mode auto"', "--repo", "own/strict"], run);
      await repo("r1");
      await show(run);
      expect(printed.at(-1)).toStartWith(strictAuto);
      appendFileSync(ledgerPath(run.home), `${JSON.stringify({ type: "mode", mode: "supervised", repo: "own/strict", words: '2026-11-27 "mode supervised"', thread: "conductor", message: "elsewhere", machine: "box", at: "2026-11-27T10:00:00.000Z" })}\n`);
      await expect(repo("r3")).rejects.toThrow("Repository own/strict runs in mode supervised");
      breakLedger(run);
      expect(await firstLine(run, printed)).toBe("Mode: Supervised");
    });

    test("the proof and decision commands never read this machine's last read", async () => {
      const run = grantStrict({ ...context([], threads, []), now: () => new Date(cachedAt) });
      await show(run);
      breakLedger(run);
      await expect(commandModes({ ...run.env, T3CODE_THREAD_ID: "side-fix" }, () => localLedger(run.home).read(), async () => threads)("own/strict")).rejects.toThrow(`No mode: the decision ledger could not be read (${unreadable})`);
    });
  });

  test("show takes --repo over the checkout's repository", async () => {
    const printed: string[] = [];
    const run = grantStrict({ ...context([], threads, printed), repository: () => "own/tools" });
    await modeCommand(["show", "--thread", "side-fix", "--repo", "own/strict"], run);
    expect(printed.at(-1)).toStartWith(strictAuto);
  });
});

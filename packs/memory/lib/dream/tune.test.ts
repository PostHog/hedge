import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git, tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import { AnalystFailure } from "./analyze.ts";
import { dreamCommand } from "./command.ts";
import { dreamNow, dreamSettings, note, quietIo, realGit } from "./testing.ts";
import type { TuneModels } from "./tune.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());

const better = "- Keep the codes.";
const day = 86_400_000;
const codes = (name: string) => [0, 1, 2, 3].map((n) => `${name}-q${n} is ${name}-code${n}.`).join(" ");
const longNote = (name: string) => note(name, {}, `${codes(name)}\n${"How it was learned. ".repeat(70)}`);
const after = (input: string, label: string) => input.split(`${label}:\n`).slice(1).join(`${label}:\n`);
const nameIn = (input: string) => /(n\d+)-q0/.exec(input)![1]!;
const lines = (input: string) => [...input.matchAll(/^(\d+)\. (.*)$/gm)].map(([, n, text]) => ({ n: Number(n), text: text! }));

// Each note states four codes. The fake condenser keeps them only under the better rules, so every gain comes from the rules.
function memory(count = 10, files: Record<string, string> = {}) {
  const home = temp.make("hedge-dream-tune-");
  const names = Array.from({ length: count }, (_, n) => `n${n}`);
  writeHome(home, {
    "repo/memory/MEMORY.md": "# Memory index\n",
    ...Object.fromEntries(names.map((name) => [`repo/memory/${name}.md`, longNote(name)])),
    ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`repo/${path}`, text])),
  });
  const repo = join(home, "repo");
  git(home, "init", "-q", repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "memory");
  const asked = { ask: [] as string[], condense: [] as string[], answer: [] as string[], grade: [] as string[], rewrite: [] as string[] };
  const models: TuneModels = {
    ask: async (input) => (asked.ask.push(input), { questions: [0, 1, 2, 3].map((n) => ({ question: `What is ${nameIn(input)}-q${n}?`, key: `${nameIn(input)}-code${n}` })) }),
    condense: async (input) => (asked.condense.push(input), { note: input.includes(better) ? codes(nameIn(input)) : "Nothing much." }),
    answer: async (input) => (asked.answer.push(input), { answers: lines(after(input, "Questions")).map(({ n, text }) => ({ n, answer: new RegExp(`${/n\d+-q\d/.exec(text)![0]} is ([\\w-]+)`).exec(input)?.[1] ?? "The note does not say" })) }),
    grade: async (input) => (asked.grade.push(input), { grades: [...input.matchAll(/^(\d+)\. Question: .*\nKey: (.*)\nAnswer: (.*)$/gm)].map(([, n, key, answer]) => ({ n: Number(n), correct: key === answer, reason: "" })) }),
    rewrite: async (input) => (asked.rewrite.push(input), { rules: `${better}\n` }),
  };
  const run = async (args: string[] = [], days = 0) => {
    const { io, printed, said } = quietIo(home, { git: realGit, now: () => dreamNow + days * day, env: { HEDGE_SETTINGS: JSON.stringify(dreamSettings) }, tuneModels: () => models });
    const code = await dreamCommand(["tune", repo, ...args], io);
    return { code, out: [...printed, ...said].join("\n") };
  };
  const kept = () => (existsSync(join(repo, "dreams/condense.md")) ? readFileSync(join(repo, "dreams/condense.md"), "utf8") : undefined);
  const practiced = () => asked.ask.slice(0, asked.ask.length - Math.ceil(asked.ask.length / 2)).map(nameIn);
  return { home, repo, asked, models, run, kept, practiced };
}

test("tune keeps rules that help every unseen note, uncommitted, and prints the scores, the chance, and both rule sets", async () => {
  const { repo, run, kept } = memory(10, { "dreams/condense.md": "- Old rule.\n" });
  expect(await run()).toEqual({ code: 0, out: [
    "Practice, 5 notes: 0 of 20 (0%) right with the old rules, 20 of 20 (100%) with the new.",
    "Unseen, 5 notes, two sittings: 0 of 40 (0%) right with the old rules, 40 of 40 (100%) with the new, p = 0.0313.",
    `Kept: the new rules are in ${join(repo, "dreams/condense.md")}, not committed.`, "", "Old rules:", "- Old rule.", "", "New rules:", better,
  ].join("\n") });
  expect(kept()).toBe(`${better}\n`);
  expect(git(repo, "status", "--porcelain")).toBe("M dreams/condense.md");
});

test("a gain on four of five unseen notes is not proven, though 16 of 20 questions improved, and changes nothing", async () => {
  const { repo, asked, models, run } = memory();
  const { condense } = models;
  models.condense = async (input, dir) => (asked.ask.length === 10 && nameIn(input) === nameIn(asked.ask.at(-1)!) ? { note: "Nothing much." } : condense(input, dir));
  const { code, out } = await run();
  expect(code).toBe(0);
  expect(out).toContain("0 of 40 (0%) right with the old rules, 32 of 40 (80%) with the new, p = 0.0625.\nNot kept: the gain on the unseen notes was not proven. Nothing changed.");
  expect(git(repo, "status", "--porcelain")).toBe("");
});

test("rules that help only the practice notes are not kept", async () => {
  const { models, run, kept, practiced } = memory();
  const { condense } = models;
  models.condense = async (input, dir) => (practiced().includes(nameIn(input)) ? condense(input, dir) : { note: "Nothing much." });
  expect((await run()).out).toContain("20 of 20 (100%) with the new.\nUnseen, 5 notes, two sittings: 0 of 40 (0%) right with the old rules, 0 of 40 (0%) with the new, p = 1.0000.\nNot kept");
  expect(kept()).toBeUndefined();
});

test("the model that rewrites the rules sees the practice misses with the old rules, no question it got right, and nothing of an unseen note", async () => {
  const { asked, models, run, practiced } = memory(10, { "dreams/condense.md": "- Old rule.\n" });
  const { condense } = models;
  models.condense = async (input, dir) => (input.includes(better) ? condense(input, dir) : { note: `${nameIn(input)}-q0 is ${nameIn(input)}-code0.` });
  await run();
  expect(asked.rewrite).toHaveLength(1);
  expect(asked.rewrite[0]).toStartWith("Rules:\n- Old rule.\n\nMisses:\n0. Question: ");
  expect([...new Set([...asked.rewrite[0]!.matchAll(/n\d+(?=-)/g)].map(String))].sort()).toEqual(practiced().sort());
  expect(asked.rewrite[0]).not.toContain("-q0");
  expect(asked.rewrite[0]!.match(/^Answer: The note does not say$/gm)).toHaveLength(15);
});

test("without a practice miss there is nothing to learn, and no unseen note is used", async () => {
  const { asked, run, kept } = memory(10, { "dreams/condense.md": `${better}\n` });
  expect(await run()).toEqual({ code: 0, out: "Nothing to learn: 20 of 20 (100%) right on the practice notes with the rules as they are." });
  expect([asked.ask.length, asked.rewrite.length, kept()]).toEqual([5, 0, `${better}\n`]);
});

test("a condensed note over 30% gets one more try with its length, and is then cut", async () => {
  const { asked, models, run } = memory();
  const tries: string[] = [];
  models.condense = async (input) => (tries.push(input), { note: "x".repeat(1000) });
  await run();
  const limit = Number(/At most (\d+) characters/.exec(tries[0]!)![1]);
  expect(limit).toBe(Math.floor(longNote("n0").length * 0.3));
  expect(tries).toHaveLength(asked.answer.length * 2);
  expect(tries.filter((input) => input.includes(`Your last try has 1000 characters, over the limit of ${limit}.`))).toHaveLength(asked.answer.length);
  expect(asked.answer.map((input) => input.split("Questions:")[0]!)).toEqual(asked.answer.map(() => `Note:\n${"x".repeat(limit)}\n\n`));
});

test("the condensing model sees no question, and the answering model neither a key nor the full note", async () => {
  const { asked, models, run } = memory();
  models.condense = async (input) => (asked.condense.push(input), { note: "Short." });
  await run();
  expect(asked.condense.join("\n")).not.toContain("What is");
  expect(asked.answer.join("\n")).not.toMatch(/-code\d|How it was learned/);
});

test("without dreams/condense.md, tune starts from the bullets under Condense in the installed dream skill, else in the pack's", async () => {
  const pack = memory();
  await pack.run();
  const bullets = readFileSync(join(import.meta.dir, "../../skills/dream/SKILL.md"), "utf8").split("## Condense\n")[1]!.split("\n## ")[0]!.trim();
  const start = /^Rules:\n([\s\S]*?)\n\nMisses:/.exec(pack.asked.rewrite[0]!)![1]!;
  expect(start).toStartWith("- **Keep first");
  expect(bullets).toEndWith(start);

  const own = memory();
  writeHome(own.home, { ".agents/skills/dream/SKILL.md": "# Dream\n\n## Condense\n\nWhy.\n\n- My rule.\n  Its end.\n\n## Next\n\n- Not a rule.\n" });
  await own.run();
  expect(own.asked.rewrite[0]).toStartWith("Rules:\n- My rule.\n  Its end.\n\nMisses:");

  const without = memory();
  writeHome(without.home, { ".agents/skills/dream/SKILL.md": "# Dream\n\n- A step.\n" });
  expect(await without.run()).toEqual({ code: 1, out: `Hedge dream: ${join(without.home, ".agents/skills/dream/SKILL.md")} has no rules under "## Condense". Write the rules your dream follows to dreams/condense.md first.` });
  expect(without.asked.ask).toEqual([]);
});

test("a failed model call, a skipped answer, and a missing question each change nothing and exit 1", async () => {
  const breaks: Array<[string, (models: TuneModels) => void]> = [
    ["timed out", (models) => { models.condense = async () => { throw new AnalystFailure("timed out"); }; }],
    ["exit 1", (models) => { models.rewrite = async () => { throw new AnalystFailure("exit 1"); }; }],
    ["the answer did not name each question once", (models) => { models.answer = async () => ({ answers: [] }); }],
    ["the grade did not name each question once", (models) => { models.grade = async () => ({ grades: [] }); }],
    ["a note got 1 questions, not 4", (models) => { models.ask = async () => ({ questions: [{ question: "?", key: "!" }] }); }],
    ["the rewritten rules were empty", (models) => { models.rewrite = async () => ({ rules: " \n" }); }],
    ["the rewritten rules were over 2000 characters twice", (models) => { models.rewrite = async () => ({ rules: "x".repeat(2001) }); }],
  ];
  for (const [reason, damage] of breaks) {
    const { repo, models, run } = memory();
    damage(models);
    expect(await run()).toEqual({ code: 1, out: `The tuning did not finish: ${reason}. It changed nothing. Run it again.` });
    expect(git(repo, "status", "--porcelain")).toBe("");
  }
});

test("the sample is the same within a day, and other notes come up a week later", async () => {
  const sample = async (days: number) => {
    const { asked, run } = memory(30);
    await run(["--notes", "10"], days);
    return asked.ask.map(nameIn);
  };
  const first = await sample(0);
  expect(new Set(first).size).toBe(10);
  expect(await sample(0)).toEqual(first);
  expect((await sample(7)).sort()).not.toEqual(first.sort());
});

test("tune takes 24 notes unless told otherwise, and only long notes of the memory that are no index", async () => {
  const { asked, run } = memory(30);
  await run();
  expect(asked.ask).toHaveLength(24);
  const few = memory(7, { "memory/projects/app/INDEX.md": longNote("n90"), "memory/short.md": note("short"), "dreams/2026-11-01.md": longNote("n91"), "private.md": longNote("n92") });
  expect(await few.run()).toEqual({ code: 1, out: "Not enough to learn from: the memory has 7 notes over 1200 characters, and tune needs 8." });
  expect(few.asked.ask).toEqual([]);
});

test("with the fewest notes, five stay unseen, so that a gain can still be proven", async () => {
  const { run, kept } = memory(8);
  expect((await run()).out).toContain("Practice, 3 notes: 0 of 12 (0%)");
  expect(kept()).toBe(`${better}\n`);
});

test("tune refuses a number of notes out of range and a missing worktree with its usage", async () => {
  const { home, asked, run } = memory();
  for (const value of [["7"], ["41"], ["9.5"], ["many"], []]) expect(await run(["--notes", ...value])).toEqual({ code: 2, out: "Usage: hedge dream tune <worktree> [--notes <8 to 40>]" });
  const { io, said } = quietIo(home);
  expect([await dreamCommand(["tune"], io), said]).toEqual([2, ["Usage: hedge dream tune <worktree> [--notes <8 to 40>]"]]);
  expect(asked.ask).toEqual([]);
});

test("tune refuses the checkout that the memory sync pushes, and takes a worktree of it", async () => {
  const { home, repo, asked, run, kept } = memory();
  mkdirSync(join(home, ".agents"));
  symlinkSync(join(repo, "memory"), join(home, ".agents/memory"));
  const { code, out } = await run();
  expect(code).toBe(1);
  expect(out).toContain("is the checkout that the memory sync pushes");
  expect(asked.ask).toEqual([]);
  rmSync(join(home, ".agents/memory"));
  git(home, "clone", "-q", repo, join(home, ".agents/memory"));
  expect((await run()).code).toBe(0);
  expect(kept()).toBe(`${better}\n`);
});

test("tune neither reads nor writes rules through a symlink, and names an empty rules file", async () => {
  const { home, repo, asked, run } = memory();
  writeHome(home, { "outside.md": "- Outside.\n" });
  mkdirSync(join(repo, "dreams"));
  symlinkSync(join(home, "outside.md"), join(repo, "dreams/condense.md"));
  expect(await run()).toEqual({ code: 1, out: "Hedge dream: dreams/condense.md is not a plain file." });
  expect(asked.ask).toEqual([]);
  const empty = memory(10, { "dreams/condense.md": "\n" });
  expect((await empty.run()).out).toBe("Hedge dream: dreams/condense.md is empty. Write rules to it, or delete it to use the dream skill's own.");
});

import { afterAll, expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git, tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import { AnalystFailure } from "./analyze.ts";
import { dreamCommand } from "./command.ts";
import type { QuizModels } from "./quiz.ts";
import { dreamNow, dreamSettings, note, quietIo, realGit } from "./testing.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());

const port = { id: "port", question: "Which port?", key: "4417", source: "server.ts:3", verified: "2026-11-01" };
const flag = { id: "flag", question: "Which flag?", key: "--keep-order", source: "export.ts:9", verified: "2026-11-01", repo: "app" };
const lines = (...items: object[]) => items.map((item) => `${JSON.stringify(item)}\n`).join("");
const tasksIn = (input: string) => [...input.split("Tasks:\n")[1]!.matchAll(/^(\d+)\. (.*)$/gm)].map((match) => ({ n: Number(match[1]), text: match[2]! }));

const envOf = (home: string) => ({ HEDGE_SETTINGS: JSON.stringify(dreamSettings), HEDGE_MEMORY_DIR: join(home, "linked-memory") });

function memory(bank: string) {
  const home = temp.make("hedge-dream-quiz-");
  writeHome(home, {
    "repo/evals/memory-quiz.jsonl": bank,
    "repo/memory/MEMORY.md": "# Memory index\n\n- [Port](port.md) — port\n",
    "repo/memory/port.md": note("port", {}, "The port is 4417."),
    "repo/memory/projects/app/INDEX.md": "- [Flag](flag.md) — flag\n",
    "repo/memory/projects/app/flag.md": note("flag", {}, "Pass --keep-order."),
    "repo/private.md": "outside the memory",
  });
  git(home, "init", "-q", join(home, "repo"));
  const write = (text: string) => writeHome(home, { "repo/evals/memory-quiz.jsonl": text });
  const asked = { pick: [] as string[], answer: [] as string[], grade: [] as string[] };
  const opens: Record<string, string[]> = { "Which port?": ["port.md"], "(in the repository app) Which flag?": ["projects/app/../app/flag.md"] };
  const models: QuizModels = {
    pick: async (input) => (asked.pick.push(input), { picks: tasksIn(input).map(({ n, text }) => ({ n, files: opens[text] ?? [] })) }),
    answer: async (input) => (asked.answer.push(input), { answer: /4417|--keep-order/.exec(input)?.[0] ?? "I do not know." }),
    grade: async (input) => (asked.grade.push(input), { grades: [...input.matchAll(/^(\d+)\. Question: .*\nKey: (.*)\nAnswer: (.*)$/gm)].map(([, n, key, answer]) => ({ n: Number(n), correct: key === answer, reason: `said ${answer}` })) }),
  };
  let days = 0;
  const later = (count: number) => { days += count; };
  const run = async (...args: string[]) => {
    const { io, printed, said } = quietIo(home, { git: realGit, now: () => dreamNow + days * 86_400_000, env: { ...envOf(home) }, quizModels: () => models });
    const code = await dreamCommand(["quiz", ...(args.length ? args : [join(home, "repo")])], io);
    return { code, out: [...printed, ...said].join("\n") };
  };
  return { home, later, write, asked, opens, models, run };
}

test("quiz answers each question from the notes that its own pick opened, with the repository's index at hand", async () => {
  const { asked, run } = memory(lines(port, flag));
  expect(await run()).toEqual({ code: 0, out: "Memory quiz: 2 of 2 (100%) right." });
  expect(asked.pick[0]).toContain("=== projects/app/INDEX.md ===");
  expect(asked.answer.find((input) => input.includes("Which port?"))).not.toContain("--keep-order");
});

test("neither the picking nor the answering model sees a key", async () => {
  const { asked, run } = memory(lines({ ...port, key: "the secret key" }));
  await run();
  expect([...asked.pick, ...asked.answer].join("\n")).not.toContain("the secret key");
});

test("a picked path outside the memory, an index, and the sixth file are not opened", async () => {
  const { home, asked, opens, run } = memory(lines(port));
  const extra = Array.from({ length: 5 }, (_, n) => `n${n}.md`);
  writeHome(home, Object.fromEntries(extra.map((path) => [`repo/memory/${path}`, note(path)])));
  symlinkSync(join(home, "repo/private.md"), join(home, "repo/memory/linked.md"));
  opens["Which port?"] = ["../private.md", "linked.md", "MEMORY.md", "gone.md", ...extra, "port.md"];
  const { out } = await run();
  expect(asked.answer[0]).not.toContain("outside the memory");
  expect(out).toContain(`Opened: ${extra.join(", ")}. Source: server.ts:3`);
});

test("a question that was right last time and is wrong twice now is named as newly wrong, apart from the old ones", async () => {
  const { opens, later, run } = memory(lines(port, flag, { ...port, id: "never", key: "9" }));
  expect((await run()).out).toContain("Also wrong:\n- never: said 4417");
  later(7);
  opens["(in the repository app) Which flag?"] = [];
  const { out } = await run();
  expect(out).toStartWith("Memory quiz: 1 of 3 (33%) right. The same 3 questions on 2026-11-05: 2 of 3 (67%), now 1 of 3 (33%).");
  expect(out).toContain("Newly wrong, twice:\n- flag: said I do not know. Opened: nothing. Source: export.ts:9\nAlso wrong:\n- never:");
});

test("a question that is right on the second try is not named as newly wrong, and the score keeps the first try", async () => {
  const { models, later, run } = memory(lines(port));
  await run();
  later(7);
  const { answer } = models;
  let tries = 0;
  models.answer = async (input, cwd) => (tries++ ? answer(input, cwd) : { answer: "80" });
  const { out } = await run();
  expect(out).toContain("0 of 1 (0%) right.");
  expect(out).not.toContain("Newly wrong");
  expect(out).toContain("Also wrong:\n- port: said 80");
});

test("quiz names the keys that nobody checked for 30 days", async () => {
  const at = (days: number) => new Date(dreamNow - days * 86_400_000).toISOString().slice(0, 10);
  const { run } = memory(lines({ ...port, verified: at(29) }, { ...port, id: "old", verified: at(31) }));
  expect((await run()).out).toEndWith("Key not checked for 30 days: old");
});

test("a model that fails or leaves out a question gives no score, and the next run compares with the last full one", async () => {
  const { models, later, run } = memory(lines(port));
  await run();
  later(7);
  const { grade } = models;
  models.grade = async () => ({ grades: [] });
  expect(await run()).toEqual({ code: 1, out: "The quiz did not finish: the grade did not name each question once. Run it again." });
  models.grade = async () => { throw new AnalystFailure("timed out"); };
  expect((await run()).code).toBe(1);
  models.grade = grade;
  expect((await run()).out).toContain("The same 1 questions on 2026-11-05: 1 of 1 (100%), now 1 of 1 (100%).");
});

test("quiz names the line of a question it cannot use, and asks nothing", async () => {
  const bad: Array<[string, string]> = [["{", "is not JSON"], [lines({ ...port, key: "" }), "has no key"], [lines({ ...port, verified: "soon" }), "has no date in verified"], [lines({ ...port, repo: "../x" }), "has a repo that is not a folder name"], [lines(port), "repeats the id port"]];
  for (const [line, reason] of bad) {
    const { asked, run } = memory(`${lines(port)}\n${line}`);
    expect(await run()).toEqual({ code: 1, out: `Hedge dream: evals/memory-quiz.jsonl:3 ${reason}` });
    expect(asked.pick).toEqual([]);
  }
});

test("quiz says when the memory repo has no questions", async () => {
  expect((await memory("\n").run()).out).toContain("holds no question.");
});

test("without a path, quiz finds the questions from the linked memory folder", async () => {
  const { home, run } = memory(lines(port));
  symlinkSync(join(home, "repo/memory"), join(home, "linked-memory"));
  const { io, printed } = quietIo(home, { git: realGit, env: envOf(home), quizModels: () => { throw new Error("asked"); } });
  expect(await dreamCommand(["quiz"], io)).toBe(1);
  expect(printed).toEqual([]);
  expect((await run(join(home, "linked-memory"))).out).toBe("Memory quiz: 1 of 1 (100%) right.");
});

test("the answering model learns which repository the question is about", async () => {
  const { asked, run } = memory(lines(flag));
  await run();
  expect(asked.answer[0]).toEndWith("Task: (in the repository app) Which flag?");
});

test("a question with a corrected key has no earlier answer to compare with", async () => {
  const { write, later, run } = memory(lines(port));
  await run();
  later(7);
  write(lines({ ...port, key: "80" }));
  expect((await run()).out).toBe("Memory quiz: 0 of 1 (0%) right.\nAlso wrong:\n- port: said 4417 Opened: port.md. Source: server.ts:3");
});

test("two grades for one question give no score", async () => {
  const { models, run } = memory(lines(port));
  models.grade = async () => ({ grades: [{ n: 0, correct: false, reason: "" }, { n: 0, correct: true, reason: "" }] });
  expect((await run()).code).toBe(1);
});

test("a question lost after one unlucky first try is still newly wrong a week later", async () => {
  const { models, opens, later, run } = memory(lines(port));
  await run();
  later(7);
  const { answer } = models;
  let tries = 0;
  models.answer = async (input, cwd) => (tries++ ? answer(input, cwd) : { answer: "80" });
  await run();
  later(7);
  opens["Which port?"] = [];
  expect((await run()).out).toContain("Newly wrong, twice:\n- port:");
});

test("a second run on the same day still compares with the earlier day, so a failed repair stays newly wrong", async () => {
  const { opens, later, run } = memory(lines(port));
  await run();
  later(7);
  opens["Which port?"] = [];
  const first = await run();
  expect(first.out).toContain("Newly wrong, twice:\n- port:");
  expect(await run()).toEqual(first);
});

test("a fact that stands only in an index reaches the answering model", async () => {
  const { home, run } = memory(lines({ ...port, question: "Which day?", key: "4417" }));
  writeHome(home, { "repo/memory/MEMORY.md": "# Memory index\n\n- The answer is 4417.\n" });
  expect((await run()).out).toBe("Memory quiz: 1 of 1 (100%) right.");
});

test("quiz stops when Git cannot name the repository", async () => {
  const { home, asked, run } = memory(lines(port));
  rmSync(join(home, "repo/.git"), { recursive: true });
  const { code, out } = await run();
  expect(code).toBe(1);
  expect(out).toContain("cannot find the memory repository");
  expect(asked.pick).toEqual([]);
});

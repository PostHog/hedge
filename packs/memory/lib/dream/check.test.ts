import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { git, template, tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import { AnalystFailure } from "./analyze.ts";
import type { FactFinder, FactReader } from "./check.ts";
import { dreamCommand } from "./command.ts";
import { note, quietIo, realGit } from "./testing.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());

const flagLine = "Pass --keep-order to export, or rows arrive shuffled.";
const portLine = "The preview server listens on port 4417.";

const repoTemplate = template((home) => {
  const repo = join(home, "repo");
  git(home, "init", "-q", "-b", "main", repo);
  writeHome(repo, {
    "memory/MEMORY.md": "# Memory index\n\n- [Export](export.md) — export\n- [Preview](preview.md) — preview\n",
    "memory/export.md": note("export", {}, `${flagLine}\n\nLearned on a Tuesday.`),
    "memory/preview.md": note("preview", {}, portLine),
    "memory/untouched.md": note("untouched"),
  });
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "memory: hub");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
});

const reads: Record<string, { fact: string; source: string }[]> = {
  "name: export": [{ fact: "Export needs --keep-order.", source: flagLine }],
  "name: preview": [{ fact: "The preview port is 4417.", source: portLine }],
};
const nowhere: ReturnType<FactFinder> extends Promise<infer Answer> ? (input: string) => Answer : never = (input) =>
  ({ places: [...input.split("\nFacts:\n")[1]!.matchAll(/^(\d+)\. /gm)].map((match) => ({ n: Number(match[1]), file: "", quote: "" })) });

async function worktree(find: (input: string) => Awaited<ReturnType<FactFinder>> = nowhere) {
  const home = await repoTemplate(temp.make("hedge-dream-check-"));
  const repo = join(home, "repo");
  const asked: string[] = [];
  const searched: string[] = [];
  const answer: { reader: FactReader } = { reader: async (input) => ({ facts: Object.entries(reads).find(([name]) => input.includes(name))?.[1] ?? [] }) };
  const run = async (...args: string[]) => {
    const { io, printed, said } = quietIo(home, {
      cwd: repo, git: realGit,
      factReader: () => (input, cwd) => { asked.push(input); return answer.reader(input, cwd); },
      factFinder: () => async (input) => { searched.push(input); return find(input); },
    });
    const code = await dreamCommand(args, io);
    return { code, out: [...printed, ...said].join("\n") };
  };
  return { repo, asked, searched, answer, run, check: () => run("check", repo) };
}

const memory = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`memory/${path}`, text]));

test("check names a fact that a rewritten note lost, and passes once it is restored in another note", async () => {
  const { repo, check } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Take care when you export.") }));

  const lost = await check();
  expect(lost.code).toBe(1);
  expect(lost.out).toBe("Lost: export#1: Export needs --keep-order.\n1 changed notes, 1 facts: 1 lost, 0 dropped with a reason.");

  writeHome(repo, memory({ "preview.md": note("preview", {}, `${portLine}\n${flagLine}`) }));
  expect(await check()).toEqual({ code: 0, out: "1 changed notes, 1 facts: 0 lost, 0 dropped with a reason." });
});

test("check reads the facts of a deleted note", async () => {
  const { repo, check } = await worktree();
  rmSync(join(repo, "memory/preview.md"));
  expect((await check()).out).toContain("Lost: preview#1: The preview port is 4417.");
});

test("check asks no model when notes only gained lines or changed their frontmatter", async () => {
  const { repo, asked, check } = await worktree();
  writeHome(repo, memory({ "preview.md": note("preview", { status: "confirmed" }, `${portLine}\nMore.`), "new.md": note("new") }));
  expect(await check()).toEqual({ code: 0, out: "No note lost a line." });
  expect(asked).toEqual([]);
});

test("a reworded fact counts as kept only when the quote really stands in the named file", async () => {
  const reworded = "Use --keep-order with export.";
  const places = { real: { n: 0, file: "export.md", quote: reworded }, invented: { n: 0, file: "export.md", quote: "Always pass --keep-order to export." }, elsewhere: { n: 0, file: "preview.md", quote: reworded }, tiny: { n: 0, file: "export.md", quote: "export" } };
  for (const [name, place] of Object.entries(places)) {
    const { repo, check } = await worktree(() => ({ places: [place] }));
    writeHome(repo, memory({ "export.md": note("export", {}, reworded) }));
    expect([name, (await check()).code]).toEqual([name, name === "real" ? 0 : 1]);
  }
});

test("a fact that the finder leaves out of its answer is lost", async () => {
  const { repo, check } = await worktree(() => ({ places: [] }));
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  expect((await check()).code).toBe(1);
});

test("a note's facts are read once, so a second run keeps their ids", async () => {
  const { repo, asked, check } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  const first = await check();
  expect(await check()).toEqual(first);
  expect(asked.length).toBe(1);
});

test("check fails when a model does not answer, and names the note", async () => {
  const { repo, answer, check } = await worktree();
  answer.reader = async () => { throw new AnalystFailure("timed out"); };
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  const failed = await check();
  expect(failed.code).toBe(1);
  expect(failed.out).toContain("Not checked: export.md: timed out");
});

test("a commit's --dropped reason clears that fact and no other", async () => {
  const { repo, run, check } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone."), "preview.md": note("preview", {}, "Gone too.") }));
  const record = ["--why", "It was wrong.", "--prevalence", "Audit", "--evidence", "hub claude s-1", "--topics", "export"];
  git(repo, "config", "commit.gpgsign", "false");

  expect((await run("commit", "Correct: export", ...record, "--dropped", "export#1", "memory/export.md")).code).toBe(2);
  expect((await run("commit", "Correct: export", ...record, "--dropped", "export#1 the flag was removed in hub claude s-1", "memory/export.md")).code).toBe(0);

  const { code, out } = await check();
  expect(code).toBe(1);
  expect(out).toContain("Dropped: export#1: Export needs --keep-order. (the flag was removed in hub claude s-1)");
  expect(out).toContain("Lost: preview#1");
  expect(out).not.toContain("Lost: export#1");
});

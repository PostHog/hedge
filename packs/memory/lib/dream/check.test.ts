import { afterAll, expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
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

const reads: Record<string, string[]> = {
  "name: export": ["Export needs --keep-order."],
  "name: preview": ["The preview port is 4417."],
};
const standing: Record<string, string> = { "Export needs --keep-order.": flagLine, "The preview port is 4417.": portLine };
type Found = Awaited<ReturnType<FactFinder>>;
const literal = (input: string): Found => {
  const [library = "", facts = ""] = input.split("\nFacts:\n");
  const files = library.split(/^=== /m).slice(1).map((part) => ({ file: part.split(" ===")[0]!, text: part }));
  return { places: [...facts.matchAll(/^(\d+)\. (.*)$/gm)].map(([, n, fact]) => {
    const quote = standing[fact!] ?? fact!;
    return { n: Number(n), file: files.find(({ text }) => text.split("\n").includes(quote))?.file ?? "", quote };
  }) };
};

async function worktree(find: (input: string) => Found = literal) {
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
    const raw = [...printed, ...said].join("\n");
    return { code, raw, out: raw.replace(/#[0-9a-f]{8}\b/g, "#id") };
  };
  const check = async () => { const { code, out } = await run("check", repo); return { code, out }; };
  const idOf = async (path: string) => new RegExp(`${path}#[0-9a-f]{8}`).exec((await run("check", repo)).raw)![0];
  return { repo, asked, searched, answer, run, check, idOf };
}

const memory = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([path, text]) => [`memory/${path}`, text]));

test("check names a fact that a rewritten note lost, and passes once it is restored in another note", async () => {
  const { repo, check } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Take care when you export.") }));

  const lost = await check();
  expect(lost.code).toBe(1);
  expect(lost.out).toBe("Lost: export#id: Export needs --keep-order.\n1 changed notes, 1 facts: 1 lost, 0 dropped with a reason.");

  writeHome(repo, memory({ "preview.md": note("preview", {}, `${portLine}\n${flagLine}`) }));
  expect(await check()).toEqual({ code: 0, out: "1 changed notes, 1 facts: 0 lost, 0 dropped with a reason." });
});

test("check reads the facts of a deleted note", async () => {
  const { repo, check } = await worktree();
  rmSync(join(repo, "memory/preview.md"));
  expect((await check()).out).toContain("Lost: preview#id: The preview port is 4417.");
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
  const { repo, run, check, idOf } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone."), "preview.md": note("preview", {}, "Gone too.") }));
  const record = ["--why", "It was wrong.", "--prevalence", "Audit", "--evidence", "hub claude s-1", "--topics", "export"];
  git(repo, "config", "commit.gpgsign", "false");

  const id = await idOf("export");
  expect((await run("commit", "Correct: export", ...record, "--dropped", id, "memory/export.md")).code).toBe(2);
  expect((await run("commit", "Correct: export", ...record, "--dropped", `${id} the flag was removed in hub claude s-1`, "memory/export.md")).code).toBe(0);

  const { code, out } = await check();
  expect(code).toBe(1);
  expect(out).toContain("Dropped: export#id: Export needs --keep-order. (the flag was removed in hub claude s-1)");
  expect(out).toContain("Lost: preview#id");
  expect(out).not.toContain("Lost: export#id");
});

test("a reason stops counting once the note it was given for has another text on main", async () => {
  const { repo, check, idOf } = await worktree();
  git(repo, "config", "commit.gpgsign", "false");
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  const dropped = `Correct: export\n\nDropped: ${await idOf("export")} the flag is gone`;
  git(repo, "commit", "-qam", dropped);
  expect((await check()).code).toBe(0);

  git(repo, "checkout", "-q", "-B", "newer", "origin/main");
  writeHome(repo, memory({ "export.md": note("export", {}, `${flagLine}\nSince version 9.`) }));
  git(repo, "commit", "-qam", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  git(repo, "commit", "-qam", dropped);
  expect((await check()).code).toBe(1);
});

test("a fact of a cut note goes to the model even when its first line still stands, since its exception may be gone", async () => {
  const { repo, searched, check } = await worktree(() => ({ places: [{ n: 0, file: "", quote: "" }] }));
  writeHome(repo, memory({ "export.md": note("export", {}, flagLine) }));
  expect((await check()).code).toBe(1);
  expect(searched.length).toBe(1);
});

test("a rule that only an index held is lost when its line goes, under an id that other lost lines do not change, and a changed link to a note is not", async () => {
  const { repo, run, check } = await worktree();
  const index = "# Memory index\n\n- Never deploy on a Friday.\n- [Export](export.md) — export\n- [Preview](preview.md) — preview\n- Never push on a Friday, see [policy](https://example.com/policy.md).\n";
  writeHome(repo, memory({ "MEMORY.md": index }));
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qam", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeHome(repo, memory({ "MEMORY.md": index.replace("— export", "— rows in order") }));
  expect((await check()).code).toBe(0);
  writeHome(repo, memory({ "MEMORY.md": index.replace("- Never deploy on a Friday.\n", "") }));
  expect((await check()).out).toContain("Lost: MEMORY#id: - Never deploy on a Friday.");
  writeHome(repo, memory({ "MEMORY.md": index.replace(/- Never push.*\n/, "") }));
  const alone = await run("check", repo);
  expect(alone.out).toContain("Lost: MEMORY#id: - Never push on a Friday");
  writeHome(repo, memory({ "MEMORY.md": index.replace(/- Never push.*\n/, "").replace("- Never deploy on a Friday.\n", "") }));
  expect((await run("check", repo)).raw).toContain(/MEMORY#\w+/.exec(alone.raw)![0]);
});

test("a changed file that is no note is refused", async () => {
  const { repo, check } = await worktree();
  writeHome(repo, memory({ "rules.txt": "A rule.\n" }));
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  rmSync(join(repo, "memory/rules.txt"));
  expect(await check()).toEqual({ code: 1, out: "Not checked: rules.txt: not a Markdown note\n0 changed notes, 0 facts: 0 lost, 0 dropped with a reason." });
});

test("no model sees a credential of a note, or a file that a link points to", async () => {
  const { repo, asked, searched, check } = await worktree();
  const token = "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);
  writeHome(repo, { "outside.md": "outside the memory", ...memory({ "preview.md": note("preview", {}, `${portLine}\n${token}`) }) });
  git(repo, "add", "memory");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  symlinkSync(join(repo, "outside.md"), join(repo, "memory/linked.md"));
  writeHome(repo, memory({ "preview.md": note("preview", {}, token), "other.md": note("other", {}, token) }));
  await check();
  const sent = [...asked, ...searched].join("\n");
  expect(searched.length).toBe(1);
  expect(sent).not.toContain(token);
  expect(sent).not.toContain("outside the memory");
});

test("a reason can follow in a commit of its own, also for a note with a space in its name", async () => {
  const { repo, run, check, idOf } = await worktree();
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "mv", "memory/export.md", "memory/export rows.md");
  git(repo, "commit", "-qm", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeHome(repo, memory({ "export rows.md": note("export", {}, "Gone.") }));
  const record = ["--why", "It was wrong.", "--prevalence", "Audit", "--evidence", "hub claude s-1", "--topics", "export", "memory/export rows.md"];
  expect((await run("commit", "Correct: export", ...record)).code).toBe(0);
  expect((await run("commit", "Correct: export", ...record)).code).toBe(1);
  expect((await run("commit", "Correct: export", "--dropped", `${await idOf("export rows")} the flag is gone`, ...record)).code).toBe(0);
  expect((await check()).code).toBe(0);
});

test("a deleted conflict copy is read like a note", async () => {
  const { repo, check } = await worktree();
  writeHome(repo, memory({ ".conflicts/export.lost": note("export", {}, "Another text."), "export.md": note("export", {}, "Short.") }));
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "memory: laptop");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  rmSync(join(repo, "memory/.conflicts/export.lost"));
  expect((await check()).out).toContain("Lost: .conflicts/export.lost#id: Export needs --keep-order.");
});

test("a fact that only a git-ignored note states is lost, since that note never reaches main", async () => {
  const { repo, check } = await worktree();
  writeHome(repo, { "memory/.gitignore": "local.md\n", ...memory({ "local.md": note("local", {}, flagLine), "export.md": note("export", {}, "Gone.") }) });
  expect((await check()).code).toBe(1);
});

test("a reason of only spaces is no reason", async () => {
  const { repo, check, idOf } = await worktree();
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qa", "--cleanup=verbatim", "-m", `Correct: export\n\nDropped: ${await idOf("export")}    \n`);
  expect((await check()).code).toBe(1);
});

test("without its index the memory is not read, so no other file of the repository reaches a model", async () => {
  const { repo, asked, searched, check } = await worktree();
  rmSync(join(repo, "memory/MEMORY.md"));
  writeHome(repo, memory({ "export.md": note("export", {}, "Gone.") }));
  expect(await check()).toEqual({ code: 1, out: `Hedge dream: check failed: ${repo} has no memory/MEMORY.md` });
  expect([...asked, ...searched]).toEqual([]);
});

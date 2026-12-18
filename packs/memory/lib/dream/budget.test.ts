import { afterEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import { sessionIndexes } from "../../hooks/memory-index.ts";
import { dreamCommand } from "./command.ts";
import { dreamSettings, hubWithSubtree, note, quietIo } from "./testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function subtreeHome(files: Record<string, string>) {
  const home = temp.make("hedge-dream-budget-");
  hubWithSubtree(home, files);
  return home;
}

async function run(home: string, args: string[], extra: Record<string, string> = {}) {
  const { io, printed } = quietIo(home, { env: { HEDGE_SETTINGS: JSON.stringify({ ...dreamSettings, ...extra }) } });
  const code = await dreamCommand(["budget", ...args], io);
  return { code, lines: printed.join("\n").split("\n") };
}

const fresh = { modified: "2026-11-01" };

test("budget checks the one memory root of the subtree layout: repo indexes, status age, wiki links, stale repo paths and kept conflicts", async () => {
  const repoIndexLines = Array.from({ length: 100 }, (_, index) => `- line ${index}`).join("\n");
  const home = subtreeHome({
    "MEMORY.md": "# Memory index\n- [Good](good.md) — fine\n- [Links](links.md) — wiki\n- [Odd](odd.md) — status\n- [Old](old.md) — unconfirmed\n",
    "good.md": note("good", { ...fresh, status: "confirmed" }, "See [[links]]."),
    "links.md": note("links", fresh, "See [[good]] and [[gone]]."),
    "odd.md": note("odd", { ...fresh, status: "maybe" }),
    "old.md": note("old", { modified: "2026-10-01", status: "unconfirmed" }),
    "projects/app/INDEX.md": `# app\n- [Paths](paths.md) — paths\n${repoIndexLines}\n`,
    "projects/app/paths.md": note("paths", fresh, "Edit `src/main.ts` and `src/gone.ts`, not `vendor/lib.ts`, `removed/../src/old.ts`, `src/../../outside.ts`, `broken/x.ts`, the linked `lib/gone.ts` or `docs/gone.md` under a folder that is now a file.\n\nA stray ` sign.\n\nAlso `src/removed.ts`.\n\nAn escaped \\` sign, then `src/escaped.ts`."),
    ".conflicts/paths.md.abc.20261104.devbox-1.lost": "the other side\n",
  });
  writeHome(home, { "dev/app/src/main.ts": "export {};\n", "dev/app/docs": "# Docs\n" });
  mkdirSync(join(home, "dev/app/.git"), { recursive: true });
  symlinkSync(join(home, "dev/app/src/main.ts/x"), join(home, "dev/app/broken"));
  mkdirSync(join(home, "dev/shared-lib"));
  symlinkSync(join(home, "dev/shared-lib"), join(home, "dev/app/lib"));

  const { code, lines } = await run(home, []);

  expect(code).toBe(1);
  expect(lines.sort()).toEqual([
    ".conflicts/paths.md.abc.20261104.devbox-1.lost: a sync conflict replaced this version; merge what it has that the memory lacks, then delete it",
    "links.md: links [[gone]], which no memory is; repoint it, write that memory, or drop the link",
    "odd.md: status maybe; use confirmed or unconfirmed",
    "old.md: unconfirmed since 2026-10-01; confirm it against a session or the code, or delete it",
    "projects/app/INDEX.md: 102 lines; the limit is 100",
    "projects/app/paths.md: names `docs/gone.md`, which the hub's app checkout lacks; check it, then fix or delete the memory",
    "projects/app/paths.md: names `lib/gone.ts`, which the hub's app checkout lacks; check it, then fix or delete the memory",
    "projects/app/paths.md: names `removed/../src/old.ts`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "projects/app/paths.md: names `src/escaped.ts`, which the hub's app checkout lacks; check it, then fix or delete the memory",
    "projects/app/paths.md: names `src/gone.ts`, which the hub's app checkout lacks; check it, then fix or delete the memory",
    "projects/app/paths.md: names `src/removed.ts`, which the hub's app checkout lacks; check it, then fix or delete the memory",
  ]);
});

test("budget checks a repo index's size against the repo limit, and the main index against its own", async () => {
  const long = `- ${"x".repeat(200)}`;
  const home = subtreeHome({
    "MEMORY.md": `# Memory index\n${Array.from({ length: 60 }, () => long).join("\n")}\n`,
    "projects/app/INDEX.md": `# app\n${Array.from({ length: 60 }, () => long).join("\n")}\n`,
  });

  const { code, lines } = await run(home, ["--json"]);

  expect(code).toBe(1);
  expect(JSON.parse(lines.join("\n"))).toEqual([
    { file: "projects/app/INDEX.md", problem: "12186 bytes; the limit is 12000. Shorten its lines or move notes into topic notes" },
  ]);
});

test("budget skips path checks for a repo the hub has no checkout of, and finds a checkout in the home folder", async () => {
  const home = subtreeHome({
    "MEMORY.md": "# Memory index\n",
    "projects/app/INDEX.md": "# app\n- [Paths](paths.md) — paths\n",
    "projects/app/paths.md": note("paths", fresh, "Edit `src/gone.ts`."),
    "projects/web/INDEX.md": "# web\n- [Paths](paths.md) — paths\n",
    "projects/web/paths.md": note("paths", fresh, "Edit `src/gone.ts`."),
  });
  mkdirSync(join(home, "web/.git"), { recursive: true });
  mkdirSync(join(home, "web/src"), { recursive: true });

  const { code, lines } = await run(home, []);

  expect(code).toBe(1);
  expect(lines).toEqual(["projects/web/paths.md: names `src/gone.ts`, which the hub's web checkout lacks; check it, then fix or delete the memory"]);
});

test("budget given a dream worktree of the whole memory repo checks its memory.subtree folder", async () => {
  const home = subtreeHome({ "MEMORY.md": "# Memory index\n", "stray.md": note("stray", fresh) });
  const worktree = join(home, ".local/state/hedge/dream/2026-11-05/memory");
  writeHome(home, { ".local/state/hedge/dream/2026-11-05/memory/memory/MEMORY.md": "# Memory index\n- [Kept](kept.md) — kept\n", ".local/state/hedge/dream/2026-11-05/memory/memory/kept.md": note("kept", fresh), ".local/state/hedge/dream/2026-11-05/memory/memory/loose.md": note("loose", fresh) });

  expect(await run(home, [])).toEqual({ code: 1, lines: ["stray.md: no index links it"] });
  expect(await run(home, [worktree])).toEqual({ code: 1, lines: ["loose.md: no index links it"] });
});

test("budget reads frontmatter as YAML: quoted values, comments, and keys under metadata, but not text inside a description", async () => {
  const home = subtreeHome({
    "MEMORY.md": "# Memory index\n- [Quoted](quoted.md) — q\n- [Commented](commented.md) — c\n- [Folded](folded.md) — f\n",
    "quoted.md": "---\nname: quoted\ndescription: q\nmetadata:\n  type: user\n  status: 'confirmed'\nmodified: \"2026-11-01\"\n---\nA fact.\n",
    "commented.md": "---\nname: commented\ndescription: c\nmetadata:\n  type: user\n  status: unconfirmed # checked later\n  modified: 2026-11-01\n---\nA fact.\n",
    "folded.md": "---\nname: folded\ndescription: >-\n  status: maybe\nmetadata:\n  type: user\nmodified: 2026-11-01\n---\nA fact.\n",
  });

  expect(await run(home, [])).toEqual({ code: 0, lines: ["Memory is within budget."] });
});

test("budget accepts a wiki link by path or with .md, and a ./ path whose first folder the checkout lacks", async () => {
  const home = subtreeHome({
    "MEMORY.md": "# Memory index\n- [Other](tech/cli/other.md) — o\n",
    "tech/cli/other.md": note("other", fresh),
    "projects/app/INDEX.md": "# app\n- [Links](links.md) — l\n",
    "projects/app/links.md": note("links", fresh, "See [[tech/cli/other]], [[other.md]] and `./vendor/missing.ts`."),
  });
  mkdirSync(join(home, "dev/app/.git"), { recursive: true });

  expect(await run(home, [])).toEqual({ code: 0, lines: ["Memory is within budget."] });
});

test("budget counts lines as the memory cap does: a repo index of exactly 100 lines passes, 101 fails", async () => {
  const lines = (count: number) => `${Array.from({ length: count }, (_, index) => `- line ${index}`).join("\n")}\n`;
  const home = subtreeHome({ "MEMORY.md": "# Memory index\n", "projects/app/INDEX.md": lines(100), "projects/web/INDEX.md": lines(101) });

  expect(await run(home, [])).toEqual({ code: 1, lines: ["projects/web/INDEX.md: 101 lines; the limit is 100"] });
});

test("budget never leaves the folder it was given for a memory.subtree that climbs out of it", async () => {
  const home = subtreeHome({ "MEMORY.md": "# Memory index\n" });
  const worktree = join(home, "run/memory");
  writeHome(home, { "run/memory/README.md": "# Notes\n", "run/sibling/MEMORY.md": "# Memory index\n", "run/sibling/stray.md": note("stray", fresh) });

  expect(await run(home, [worktree], { "memory.subtree": "../sibling" })).toEqual({ code: 1, lines: ["MEMORY.md: missing"] });
});

test("budget names each plain packs path outside a repo folder that the installed engine lacks or that leads out of it, asks to rewrite any other spelling, and skips paths outside the engine, packs it does not ship and another repo's packs", async () => {
  const home = subtreeHome({
    "MEMORY.md": "# Memory index\n- [Wait](wait.md) — w\n- [Hook](tech/cli/hook.md) — h\n- [Spans](spans.md) — s\n",
    "spans.md": note("spans", fresh, "Run `cat `packs/guards/bin/retired` | head`; see ` packs/guards/bin/padded ` and ``packs/guards/bin/double``.\n\n- a stray ` sign\n- see `packs/guards/bin/listed`\n\n~~~sh\necho `packs/guards/bin/fenced`\n~~~\n"),
    "wait.md": note("wait", fresh, "Read `packs/guards/lib/wait.ts`, `packs/guards/lib/old+helper.ts`, `packs/guards/lib/café.ts` and `packs/guards/lib/git.ts`, and the profile's `packs/profile/skills/dream/SKILL.md`."),
    "tech/cli/hook.md": note("hook", fresh, "The exit mask lives in `packs/guards/hooks/exit-mask.ts`, its launcher in `packs/guards/bin/mask`, its old folder `packs/guards/masks/`, its old name `./packs/guards/gone.ts`, `packs/guards/lib/git.ts/` as a folder, the same file as `packs/guards/lib/git.ts/.`, `packs/guards/lib//git.ts`, `packs/guards/old/../lib/git.ts` and `.//packs/guards/lib/git.ts`, the outside `packs/guards/../../../outside.ts`, the bare `packs/gone/../`, a file as a pack `packs/catalog.ts/bin/old`, paths out of packs `packs/a/../../README.md/x/y` and `packs/a/../../scripts/lib/f.ts`, links out as `packs/guards/link/one.ts`, `packs/guards/link/../tool` and `packs/linked/one.ts`, and the folder in `packs/guards/lib/`."),
    "projects/other/INDEX.md": "# other\n- [Own](own.md) — o\n",
    "projects/other/own.md": note("own", fresh, "Its own `packs/guards/lib/own.ts`."),
  });
  writeHome(home, { "engine/packs/guards/lib/git.ts": "export {};\n", "engine/packs/catalog.ts": "export {};\n", "engine/README.md": "# Engine\n", "engine/scripts/lib/keep.ts": "export {};\n", "outside/tool": "x\n", "outside/guards/one.ts": "x\n" });
  symlinkSync(join(home, "outside/guards"), join(home, "engine/packs/guards/link"));
  symlinkSync(join(home, "outside/guards"), join(home, "engine/packs/linked"));
  const { io, printed } = quietIo(home, { env: { HEDGE_SETTINGS: JSON.stringify(dreamSettings), HEDGE_ENGINE_DIR: join(home, "engine") } });

  expect(await dreamCommand(["budget"], io)).toBe(1);

  expect(printed.join("\n").split("\n").sort()).toEqual([
    "spans.md: names `packs/guards/bin/double`, which the installed engine lacks; check it, then fix or delete the memory",
    "spans.md: names `packs/guards/bin/listed`, which the installed engine lacks; check it, then fix or delete the memory",
    "spans.md: names `packs/guards/bin/padded`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `.//packs/guards/lib/git.ts`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "tech/cli/hook.md: names `./packs/guards/gone.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/bin/mask`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/hooks/exit-mask.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/lib//git.ts`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "tech/cli/hook.md: names `packs/guards/lib/git.ts/.`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "tech/cli/hook.md: names `packs/guards/lib/git.ts/`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/link/../tool`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "tech/cli/hook.md: names `packs/guards/link/one.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/masks/`, which the installed engine lacks; check it, then fix or delete the memory",
    "tech/cli/hook.md: names `packs/guards/old/../lib/git.ts`, which is not a plain path; write the path it means without `.`, `..` or `//`, then run the budget again",
    "wait.md: names `packs/guards/lib/café.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "wait.md: names `packs/guards/lib/old+helper.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "wait.md: names `packs/guards/lib/wait.ts`, which the installed engine lacks; check it, then fix or delete the memory",
  ]);
});

const memoriesWithBodies = (count: number, bodyBytes: number) => {
  const files: Record<string, string> = { "MEMORY.md": `# Memory index\n${Array.from({ length: count }, (_, index) => `- [M${index}](m${index}.md) — m\n`).join("")}` };
  for (let index = 0; index < count; index++) files[`m${index}.md`] = note(`m${index}`, fresh, "x".repeat(bodyBytes - 1));
  return files;
};

test("budget counts only the memory bodies toward the total, not their frontmatter", async () => {
  expect(await run(subtreeHome(memoriesWithBodies(37, 5000)), [])).toEqual({ code: 0, lines: ["Memory is within budget."] });

  const over = subtreeHome({ ...memoriesWithBodies(37, 5000), "m0.md": note("m0", fresh, "x".repeat(5000)) });
  expect(await run(over, [])).toEqual({ code: 1, lines: [".: 185001 bytes of memory bodies; the limit is 185000. Condense or delete some"] });
});

test("budget skips the memory folder's README, even a dangling link, before it reads any file", async () => {
  const home = subtreeHome({ "MEMORY.md": "# Memory index\n" });
  symlinkSync(join(home, "gone.md"), join(home, ".agents/memory-repo/memory/README.md"));

  expect(await run(home, [])).toEqual({ code: 0, lines: ["Memory is within budget."] });
});

test("budget on a Bun without Bun.markdown reads one-line code spans as main did, and still names a gone engine path", async () => {
  const home = subtreeHome({ "MEMORY.md": "# Memory index\n- [Wait](wait.md) — w\n", "wait.md": note("wait", fresh, "Read \\`x `packs/guards/lib/wait.ts`, \\`then`packs/guards/lib/gone.ts` and `packs/guards/lib/git.ts`.") });
  writeHome(home, { "engine/packs/guards/lib/git.ts": "export {};\n" });
  const { io, printed } = quietIo(home, { env: { HEDGE_SETTINGS: JSON.stringify(dreamSettings), HEDGE_ENGINE_DIR: join(home, "engine") } });
  const markdown = Bun.markdown;
  Object.assign(Bun, { markdown: undefined });
  try {
    expect(await dreamCommand(["budget"], io)).toBe(1);
  } finally {
    Object.assign(Bun, { markdown });
  }

  expect(printed.join("\n").split("\n")).toEqual([
    "wait.md: names `packs/guards/lib/wait.ts`, which the installed engine lacks; check it, then fix or delete the memory",
    "wait.md: names `packs/guards/lib/gone.ts`, which the installed engine lacks; check it, then fix or delete the memory",
  ]);
});

test("a passing index reaches startup through the last complete link, including the header and Unicode", async () => {
  const last = "- [Last](last.md) — 🧭";
  const home = subtreeHome({ "MEMORY.md": last, "last.md": note("last", fresh) });
  const start = () => sessionIndexes({ session_id: "fresh", cwd: home }, "codex", home);
  const first = await start();
  const index = join(home, ".agents/memory/MEMORY.md");
  const exact = "x".repeat(16_000 - first!.length - 1) + `\n${last}`;
  await Bun.write(index, `  ${exact}\n`);
  expect(await run(home, [])).toEqual({ code: 0, lines: ["Memory is within budget."] });
  const full = await start();
  expect(full).toHaveLength(16_000);
  expect(full?.endsWith(last)).toBe(true);

  await Bun.write(index, "x" + exact);
  expect(await run(home, [])).toEqual({
    code: 1,
    lines: ["MEMORY.md: 16001 UTF-16 units at startup including the header; the limit is 16000. Shorten its lines or move a section into an INDEX.md"],
  });
});

test("an oversized index stops before an incomplete line and names the omitted range", async () => {
  const home = subtreeHome({ "MEMORY.md": `\n  \n# Index\n- [Long](long.md) — ${"🧭".repeat(9000)}\n- [Last](last.md)\n` });
  const shown = await sessionIndexes({ session_id: "fresh", cwd: home }, "codex", home);
  expect(shown?.endsWith("# Index\n[… open MEMORY.md from line 4 for the rest]")).toBe(true);
});

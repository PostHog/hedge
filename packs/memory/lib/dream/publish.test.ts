import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { git, gitEnv, template, tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import { dreamCommand } from "./command.ts";
import { dreamSettings, isSigned, note, quietIo, realGit, signCommits } from "./testing.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());
const fakeToken = () => "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);

function commit(dir: string, message: string, files: Record<string, string>) {
  writeHome(dir, files);
  git(dir, "add", "-A");
  git(dir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
}

const dreamTemplates = new Map<string, (target: string) => Promise<string>>();

function dreamTemplate(subtree: string) {
  const built = dreamTemplates.get(subtree) ?? template((home) => {
    const origin = join(home, "origin.git");
    const laptop = join(home, "laptop");
    const prefix = subtree ? `${subtree}/` : "";
    git(home, "init", "-q", "--bare", "-b", "main", origin);
    git(home, "clone", "-q", origin, laptop);
    commit(laptop, "memory: laptop", { "README.md": "# Notes\n", [`${prefix}MEMORY.md`]: "# Memory index\n", [`${prefix}tech/rule.md`]: note("rule") });
    git(laptop, "push", "-q", "origin", "HEAD:main");
    const checkout = join(home, subtree ? ".agents/memory-repo" : ".agents/memory");
    git(home, "clone", "-q", origin, checkout);
    if (subtree) symlinkSync(join(checkout, subtree), join(home, ".agents/memory"));
    writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "hub" }) });
    git(checkout, "worktree", "add", "-q", join(home, "dev/dream/2026-11-05"), "-b", "dream/2026-11-05", "origin/main");
  });
  dreamTemplates.set(subtree, built);
  return built;
}

async function dreamWorktree(subtree = "memory") {
  const home = await dreamTemplate(subtree)(temp.make("hedge-dream-publish-"));
  const laptop = join(home, "laptop");
  const prefix = subtree ? `${subtree}/` : "";
  const checkout = join(home, subtree ? ".agents/memory-repo" : ".agents/memory");
  const worktree = join(home, "dev/dream/2026-11-05");
  const settings = { ...dreamSettings, "memory.subtree": subtree };
  return { home, laptop, checkout, worktree, prefix, io: () => quietIo(home, { git: realGit, env: { HEDGE_SETTINGS: JSON.stringify(settings) } }) };
}

const mainOf = (home: string, ...args: string[]) => git(home, "--git-dir", join(home, "origin.git"), ...args);

test("publish rebases the Dream's commits onto the memory repo's newer main, pushes them, and removes the worktree", async () => {
  const { home, laptop, checkout, worktree, prefix, io } = await dreamWorktree();
  commit(worktree, "Condense: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  commit(worktree, "Report: 2026-11-05", { "dreams/2026-11-05.md": "1 session from hub.\n" });
  commit(laptop, "memory: laptop", { [`${prefix}tech/new.md`]: note("new") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  const { io: dream, printed } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(0);

  expect(printed).toEqual([`Hedge dream: pushed ${mainOf(home, "rev-parse", "--short", "main")} to main. Removed the worktree ${worktree}.`]);
  expect(existsSync(worktree)).toBe(false);
  expect(git(checkout, "worktree", "list", "--porcelain")).not.toContain(worktree);
  expect(mainOf(home, "log", "--format=%s", "main")).toBe(["Report: 2026-11-05", "Condense: rule", "memory: laptop", "memory: laptop"].join("\n"));
  expect(mainOf(home, "show", "main:memory/tech/rule.md")).toContain("Shorter.");
  expect(mainOf(home, "show", "main:memory/tech/new.md")).toContain("name: new");
});

test("publish signs the commits it rebases onto main, as the checkout's signing settings say", async () => {
  const { home, laptop, checkout, worktree, io } = await dreamWorktree();
  commit(worktree, "Condense: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  commit(worktree, "Report: 2026-11-05", { "dreams/2026-11-05.md": "1 session from hub.\n" });
  commit(laptop, "memory: laptop", { "memory/tech/new.md": note("new") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  signCommits(worktree, home);
  const { io: dream } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(0);

  git(checkout, "fetch", "-q", "origin", "main");
  expect(mainOf(home, "log", "--format=%s", "-2", "main")).toBe("Report: 2026-11-05\nCondense: rule");
  expect([isSigned(checkout, "origin/main"), isSigned(checkout, "origin/main~1")]).toEqual([true, true]);
});

test("publish rebases once more when signing times out, and stops with a clear line when it times out again", async () => {
  const { home, laptop, checkout, worktree, io } = await dreamWorktree();
  commit(worktree, "Condense: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  commit(laptop, "memory: laptop", { "memory/tech/new.md": note("new") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  const signer = signCommits(worktree, home);
  const before = mainOf(home, "rev-parse", "main");
  signer.timeOut(2);
  const first = io();

  expect(await dreamCommand(["publish", worktree], first.io)).toBe(1);

  expect(first.said).toEqual(["Hedge dream: signing the rebased commits timed out twice. Publish again."]);
  expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dream/2026-11-05");
  expect(mainOf(home, "rev-parse", "main")).toBe(before);
  signer.timeOut(1);
  const second = io();

  expect(await dreamCommand(["publish", worktree], second.io)).toBe(0);

  git(checkout, "fetch", "-q", "origin", "main");
  expect(mainOf(home, "log", "-1", "--format=%s", "main")).toBe("Condense: rule");
  expect(isSigned(checkout, "origin/main")).toBe(true);
});

test("publish names a signing failure that is not a timeout, and leaves the worktree on its branch", async () => {
  const { home, laptop, worktree, io } = await dreamWorktree();
  commit(worktree, "Condense: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  commit(laptop, "memory: laptop", { "memory/tech/new.md": note("new") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  signCommits(worktree, home);
  git(worktree, "config", "user.signingkey", join(home, "missing-key"));
  const { io: dream, said } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(1);

  expect(said[0]).toStartWith("Hedge dream: rebasing onto main failed: ");
  expect(said[0]).toEndWith(". Publish again.");
  expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dream/2026-11-05");
});

test("publish refuses commits outside the memory folder and dreams/, a conflict marker, a binary file, or a secret, even one a later commit removes or one in a commit message, and pushes nothing", async () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ["outside", { "README.md": "# Changed\n" }, "Hedge dream: the commits change files outside memory/ and dreams/: README.md."],
    ["marker", { "memory/tech/rule.md": "<<<<<<< HEAD\nA\n=======\nB\n>>>>>>> main\n" }, "Hedge dream: the commits add a conflict marker."],
    ["binary", { "memory/tech/blob.md": "a\0b" }, "Hedge dream: the commits add a binary file. Memory holds text only."],
    ["secret", { "memory/tech/token.md": `token ${fakeToken()}\n` }, "Hedge dream: the commits hold a secret (GitHub token), in this or an earlier commit. Remove it and rewrite the commits."],
    ["message", { "memory/tech/fine.md": note("fine") }, "Hedge dream: the commits hold a secret (GitHub token), in this or an earlier commit. Remove it and rewrite the commits."],
  ];
  for (const [name, files, refusal] of cases) {
    const { home, worktree, io } = await dreamWorktree();
    const before = mainOf(home, "rev-parse", "main");
    commit(worktree, name === "message" ? `Change: ${fakeToken()}` : `Change: ${name}`, files);
    if (name === "secret") commit(worktree, "Remove the token", { "memory/tech/token.md": "no token\n" });
    const { io: dream, said } = io();

    expect([name, await dreamCommand(["publish", worktree], dream)]).toEqual([name, 1]);

    expect(said).toEqual([refusal]);
    expect(mainOf(home, "rev-parse", "main")).toBe(before);
  }
});

test("publish in the flat layout lets the Dream change any file", async () => {
  const { home, worktree, io } = await dreamWorktree("");
  commit(worktree, "Update: readme", { "README.md": "# Changed\n" });
  const { io: dream } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(0);

  expect(mainOf(home, "show", "main:README.md")).toBe("# Changed");
});

test("publish stops on a rebase conflict, names the file, and leaves the worktree on its branch", async () => {
  const { home, laptop, worktree, io } = await dreamWorktree();
  commit(worktree, "Update: rule", { "memory/tech/rule.md": note("rule", {}, "Dream's version.") });
  commit(laptop, "memory: laptop", { "memory/tech/rule.md": note("rule", {}, "Laptop's version.") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  const { io: dream, said } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(1);

  expect(said).toEqual(["Hedge dream: rebasing onto main conflicts in memory/tech/rule.md. Merge origin/main, keep both sides, and publish again."]);
  expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dream/2026-11-05");
  expect(readFileSync(join(worktree, "memory/tech/rule.md"), "utf8")).toContain("Dream's version.");
  expect(mainOf(home, "show", "main:memory/tech/rule.md")).toContain("Laptop's version.");
});

test("publish refuses uncommitted changes and keeps the worktree, and says when there is nothing to publish and removes it", async () => {
  const { worktree, io } = await dreamWorktree();
  writeHome(worktree, { "memory/tech/draft.md": "draft\n" });
  const first = io();

  expect(await dreamCommand(["publish", worktree], first.io)).toBe(1);

  expect(first.said).toEqual(["Hedge dream: the worktree has uncommitted changes. Commit each change first."]);
  expect(existsSync(join(worktree, "memory/tech/draft.md"))).toBe(true);
  rmSync(join(worktree, "memory/tech/draft.md"));
  const second = io();
  expect(await dreamCommand(["publish", worktree], second.io)).toBe(0);
  expect(second.printed).toEqual([`Hedge dream: nothing to publish. Removed the worktree ${worktree}.`]);
  expect(existsSync(worktree)).toBe(false);
});

test("publish with no worktree prints its usage and exits 2", async () => {
  const { io } = await dreamWorktree();
  const { io: dream, said } = io();

  expect(await dreamCommand(["publish"], dream)).toBe(2);

  expect(said).toEqual(["Usage: hedge dream publish <worktree>"]);
});

test("publish refuses what the final tree hides from a commit-by-commit check: a merge that drops main's outside change, a padded name, a secret in a name, a symlink, and a submodule", async () => {
  const cases: Array<[string, (worktree: string, laptop: string) => void, string]> = [
    ["ours", (worktree, laptop) => {
      commit(worktree, "Update: rule", { "memory/tech/rule.md": note("rule", {}, "Dream's version.") });
      commit(laptop, "Docs: readme", { "README.md": "# Notes, by the laptop\n" });
      git(laptop, "push", "-q", "origin", "HEAD:main");
      git(worktree, "fetch", "-q", "origin", "main");
      git(worktree, "-c", "commit.gpgsign=false", "merge", "-q", "-s", "ours", "--no-edit", "origin/main");
    }, "Hedge dream: the commits change files outside memory/ and dreams/: README.md."],
    ["padded", (worktree) => commit(worktree, "Change: padded", { " memory/leak.md": "leak\n" }), "Hedge dream: the commits change files outside memory/ and dreams/:  memory/leak.md."],
    ["named", (worktree) => commit(worktree, "Change: named", { [`memory/${fakeToken()}.md`]: "harmless\n" }), "Hedge dream: the commits hold a secret (GitHub token), in this or an earlier commit. Remove it and rewrite the commits."],
    ["symlink", (worktree) => {
      rmSync(join(worktree, "memory/MEMORY.md"));
      symlinkSync("../README.md", join(worktree, "memory/MEMORY.md"));
      commit(worktree, "Change: symlink", {});
    }, "Hedge dream: the commits add a symlink or a submodule: memory/MEMORY.md. Memory holds plain files only."],
    ["submodule", (worktree) => {
      git(worktree, "update-index", "--add", "--cacheinfo", `160000,${git(worktree, "rev-parse", "HEAD")},memory/vendor`);
      git(worktree, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "Change: submodule");
      mkdirSync(join(worktree, "memory/vendor"));
    }, "Hedge dream: the commits add a symlink or a submodule: memory/vendor. Memory holds plain files only."],
  ];
  for (const [name, change, refusal] of cases) {
    const { home, laptop, worktree, io } = await dreamWorktree();
    change(worktree, laptop);
    const before = mainOf(home, "rev-parse", "main");
    const { io: dream, said } = io();

    expect([name, await dreamCommand(["publish", worktree], dream)]).toEqual([name, 1]);

    expect([name, said]).toEqual([name, [refusal]]);
    expect(mainOf(home, "rev-parse", "main")).toBe(before);
  }
});

test("publish refuses when a guard's Git command fails, and pushes nothing", async () => {
  const { home, worktree, io } = await dreamWorktree();
  commit(worktree, "Change: outside", { "README.md": "# Changed\n" });
  const before = mainOf(home, "rev-parse", "main");
  const { io: dream, said } = io();
  const failingLog = async (args: string[]) => (args.includes("log") || args.includes("diff") ? { code: 128, stdout: "", stderr: "broken" } : realGit(args));

  expect(await dreamCommand(["publish", worktree], { ...dream, git: failingLog })).toBe(1);

  expect(said[0]).toStartWith("Hedge dream: cannot check the outgoing commits: git ");
  expect(mainOf(home, "rev-parse", "main")).toBe(before);
});

test("publish refuses a worktree paused in a rebase, and leaves it paused", async () => {
  const { home, worktree, io } = await dreamWorktree();
  commit(worktree, "Change: one", { "memory/tech/one.md": note("one") });
  commit(worktree, "Change: two", { "memory/tech/two.md": note("two") });
  const paused = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "rebase", "-q", "-i", "HEAD~2"], { cwd: worktree, env: { ...gitEnv, GIT_SEQUENCE_EDITOR: "sed -i -e 1s/^pick/edit/" } });
  expect(paused.exitCode).toBe(0);
  const before = mainOf(home, "rev-parse", "main");
  const { io: dream, said } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(1);

  expect(said).toEqual(["Hedge dream: the worktree is in the middle of a rebase, merge, cherry-pick or revert. Finish or abort it, then publish again."]);
  expect(mainOf(home, "rev-parse", "main")).toBe(before);
});

test("publish refuses a checkout that is not the memory repo's, and pushes nothing", async () => {
  const { home, io } = await dreamWorktree("");
  const other = join(home, "other.git");
  const project = join(home, "dev/project");
  git(home, "init", "-q", "--bare", "-b", "main", other);
  git(home, "clone", "-q", other, project);
  commit(project, "Start", { "README.md": "# Project\n" });
  git(project, "push", "-q", "origin", "HEAD:main");
  commit(project, "Change: project", { "src.md": "code\n" });
  const { io: dream, said } = io();

  expect(await dreamCommand(["publish", project], dream)).toBe(1);

  expect(said).toEqual([`Hedge dream: ${project} is not a worktree of the memory checkout ${join(home, ".agents/memory")}.`]);
  expect(git(home, "--git-dir", other, "log", "--format=%s", "main")).toBe("Start");
});

test("publish refuses an outside file or a symlink that only an earlier outgoing commit or merge holds", async () => {
  const cases: Array<[string, (worktree: string, laptop: string) => void, string]> = [
    ["outside", (worktree) => {
      commit(worktree, "Change: readme", { "README.md": "# Private text\n" });
      commit(worktree, "Change: restore", { "README.md": "# Notes\n", "memory/tech/new.md": note("new") });
    }, "Hedge dream: the commits change files outside memory/ and dreams/: README.md."],
    ["symlink", (worktree) => {
      symlinkSync("../../README.md", join(worktree, "memory/tech/link.md"));
      commit(worktree, "Change: link", {});
      rmSync(join(worktree, "memory/tech/link.md"));
      commit(worktree, "Change: text", { "memory/tech/link.md": note("link") });
    }, "Hedge dream: the commits add a symlink or a submodule: memory/tech/link.md. Memory holds plain files only."],
    ["merge", (worktree, laptop) => {
      commit(worktree, "Change: rule", { "memory/tech/rule.md": note("rule", {}, "Dream's version.") });
      commit(laptop, "memory: laptop", { "memory/tech/other.md": note("other") });
      git(laptop, "push", "-q", "origin", "HEAD:main");
      git(worktree, "fetch", "-q", "origin", "main");
      git(worktree, "-c", "commit.gpgsign=false", "merge", "-q", "--no-commit", "origin/main");
      symlinkSync("../../README.md", join(worktree, "memory/tech/link.md"));
      git(worktree, "add", "-A");
      git(worktree, "-c", "commit.gpgsign=false", "commit", "-q", "--no-edit");
      rmSync(join(worktree, "memory/tech/link.md"));
      commit(worktree, "Change: text", { "memory/tech/link.md": note("link") });
    }, "Hedge dream: the commits add a symlink or a submodule: memory/tech/link.md. Memory holds plain files only."],
  ];
  for (const [name, change, refusal] of cases) {
    const { home, laptop, worktree, io } = await dreamWorktree();
    change(worktree, laptop);
    const before = mainOf(home, "rev-parse", "main");
    const { io: dream, said } = io();

    expect([name, await dreamCommand(["publish", worktree], dream)]).toEqual([name, 1]);

    expect([name, said]).toEqual([name, [refusal]]);
    expect(mainOf(home, "rev-parse", "main")).toBe(before);
  }
});

test("publish pushes the commit it checked, not one made in the worktree after the check", async () => {
  const { home, worktree, io } = await dreamWorktree();
  commit(worktree, "Change: rule", { "memory/tech/rule.md": note("rule", {}, "Checked.") });
  const checked = git(worktree, "rev-parse", "HEAD");
  const { io: dream, printed } = io();
  const lateCommit = async (args: string[]) => {
    if (args.includes("push")) commit(worktree, "Change: late", { "memory/tech/late.md": `token ${fakeToken()}\n` });
    return realGit(args);
  };

  expect(await dreamCommand(["publish", worktree], { ...dream, git: lateCommit })).toBe(0);

  expect(mainOf(home, "rev-parse", "main")).toBe(checked);
  expect(printed).toEqual([`Hedge dream: pushed ${checked.slice(0, 7)} to main. Kept the worktree ${worktree}: it has commits after ${checked.slice(0, 7)}.`]);
  expect(git(worktree, "log", "-1", "--format=%s")).toBe("Change: late");
});

test("publish leaves a worktree outside ~/dev/dream, and keeps a dream worktree that holds an ignored file", async () => {
  const { home, checkout, worktree, io } = await dreamWorktree();
  const other = join(home, "notes-draft");
  git(checkout, "worktree", "add", "-q", other, "-b", "draft", "origin/main");
  commit(other, "Change: other", { "memory/tech/other.md": note("other") });
  const first = io();

  expect(await dreamCommand(["publish", other], first.io)).toBe(0);

  expect(first.printed).toEqual([`Hedge dream: pushed ${git(other, "rev-parse", "--short", "HEAD")} to main.`]);
  expect(existsSync(other)).toBe(true);
  writeHome(join(checkout, ".git/info"), { exclude: "*.draft\n" });
  writeHome(worktree, { "memory/tech/rule.draft": "unpublished\n" });
  const second = io();

  expect(await dreamCommand(["publish", worktree], second.io)).toBe(0);

  expect(second.printed).toEqual([`Hedge dream: nothing to publish. Kept the worktree ${worktree}: it holds ignored files: memory/tech/rule.draft.`]);
  expect(readFileSync(join(worktree, "memory/tech/rule.draft"), "utf8")).toBe("unpublished\n");
});

test("publish leaves a worktree that a link under ~/dev/dream points to", async () => {
  const { home, checkout, io } = await dreamWorktree();
  const other = join(home, "notes-draft");
  git(checkout, "worktree", "add", "-q", other, "-b", "draft", "origin/main");
  commit(other, "Change: other", { "memory/tech/other.md": note("other") });
  const link = join(home, "dev/dream/2026-11-06");
  symlinkSync(other, link);
  const { io: dream, printed } = io();

  expect(await dreamCommand(["publish", link], dream)).toBe(0);

  expect(printed).toEqual([`Hedge dream: pushed ${git(other, "rev-parse", "--short", "HEAD")} to main.`]);
  expect(existsSync(join(other, "memory/tech/other.md"))).toBe(true);
});

test("publish removes a dream worktree named by its real path when ~/dev is a link to another volume", async () => {
  const { home, checkout, io } = await dreamWorktree();
  const volume = join(home, "volume/dev");
  mkdirSync(join(home, "volume"));
  renameSync(join(home, "dev"), volume);
  symlinkSync(volume, join(home, "dev"));
  const worktree = join(volume, "dream/2026-11-05");
  git(checkout, "worktree", "repair", worktree);
  commit(worktree, "Change: new", { "memory/tech/new.md": note("new") });
  const { io: dream, printed } = io();

  expect(await dreamCommand(["publish", worktree], dream)).toBe(0);

  expect(printed).toEqual([`Hedge dream: pushed ${mainOf(home, "rev-parse", "--short", "main")} to main. Removed the worktree ${worktree}.`]);
  expect(existsSync(worktree)).toBe(false);
});

test("publish accepts memory.subtree with a trailing slash, as the memory sync does", async () => {
  const { home, worktree } = await dreamWorktree();
  commit(worktree, "Change: new", { "memory/tech/new.md": note("new") });
  const { io: dream } = quietIo(home, { git: realGit, env: { HEDGE_SETTINGS: JSON.stringify({ ...dreamSettings, "memory.subtree": "memory/" }) } });

  expect(await dreamCommand(["publish", worktree], dream)).toBe(0);

  expect(mainOf(home, "show", "main:memory/tech/new.md")).toContain("name: new");
});

test("publish to a memory repo with no main yet says the memory sync creates it", async () => {
  const home = temp.make("hedge-dream-publish-");
  const checkout = join(home, ".agents/memory");
  git(home, "init", "-q", "--bare", "-b", "main", join(home, "origin.git"));
  git(home, "clone", "-q", join(home, "origin.git"), checkout);
  commit(checkout, "memory: hub", { "MEMORY.md": "# Memory index\n" });
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "hub" }) });
  const { io: dream, said } = quietIo(home, { git: realGit, env: { HEDGE_SETTINGS: JSON.stringify({ ...dreamSettings, "memory.subtree": "" }) } });

  expect(await dreamCommand(["publish", checkout], dream)).toBe(1);

  expect(said).toEqual(["Hedge dream: the memory repo has no main yet. Run hedge memory-sync to create it, then publish again."]);
});

test("publish pushes nothing while a changed note has lost a fact, and pushes once its reason is committed", async () => {
  const { home, worktree } = await dreamWorktree();
  commit(worktree, "Condense: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  const before = mainOf(home, "rev-parse", "main");
  const { io, said } = quietIo(home, { git: realGit, factReader: () => async () => ({ facts: ["The rule holds."] }), factFinder: () => async () => ({ places: [] }) });

  expect(await dreamCommand(["publish", worktree], io)).toBe(1);
  expect(said.join("\n")).toMatch(/Lost: tech\/rule#[0-9a-f]{8}: The rule holds\./);
  const id = /tech\/rule#\w+/.exec(said.join("\n"))![0];
  expect(mainOf(home, "rev-parse", "main")).toBe(before);

  git(worktree, "-c", "commit.gpgsign=false", "commit", "-q", "--amend", "-m", `Condense: rule\n\nDropped: ${id} the code shows it is gone`);
  expect(await dreamCommand(["publish", worktree], io)).toBe(0);
  expect(mainOf(home, "show", "main:memory/tech/rule.md")).toContain("Shorter.");
});

test.each([
  ["evals/memory-quiz.jsonl", "The quiz grades the dream, so only the person changes it."],
  ["dreams/condense.md", "The dream follows those rules, so only the person changes them. Open a pull request with that commit."],
])("publish refuses a commit that changes %s, also when the memory is the whole repo", async (path, reason) => {
  for (const subtree of ["memory", ""]) {
    const { home, worktree } = await dreamWorktree();
    commit(worktree, "Update: own exam", { [path]: "{}\n" });
    const before = mainOf(home, "rev-parse", "main");
    const { io, said } = quietIo(home, { git: realGit, env: { HEDGE_SETTINGS: JSON.stringify({ ...dreamSettings, "memory.subtree": subtree }) } });
    expect(await dreamCommand(["publish", worktree], io)).toBe(1);
    expect(said).toEqual([`Hedge dream: the commits change ${path}. ${reason}`]);
    expect(mainOf(home, "rev-parse", "main")).toBe(before);
  }
});

test("publish checks the facts again when main moved during the first check", async () => {
  const { home, laptop, worktree } = await dreamWorktree();
  commit(laptop, "memory: laptop", { "memory/copy.md": note("copy", {}, "The rule holds on every port.") });
  git(laptop, "push", "-q", "origin", "HEAD:main");
  commit(worktree, "Delete: rule", { "memory/tech/rule.md": note("rule", {}, "Shorter.") });
  let checks = 0;
  const { io, said } = quietIo(home, {
    git: realGit, factReader: () => async () => ({ facts: ["The rule holds."] }),
    factFinder: () => async () => {
      if (checks++ === 0) {
        commit(laptop, "memory: laptop", { "memory/copy.md": note("copy", {}, "Nothing.") });
        git(laptop, "push", "-q", "origin", "HEAD:main");
      }
      return { places: [{ n: 0, file: "copy.md", quote: "The rule holds on every port." }] };
    },
  });
  expect(await dreamCommand(["publish", worktree], io)).toBe(1);
  expect(checks).toBe(2);
  expect(said.join("\n")).toContain("Lost: tech/rule#");
  expect(mainOf(home, "log", "-1", "--format=%s", "main")).toBe("memory: laptop");
});

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { secretKinds } from "../../../base/hooks/secret-guard.ts";
import type { Result } from "../../../hub/lib/coder.ts";
import { isMemoryPath, limitProblems, type MemoryFile } from "./budget.ts";
import { onceMoreOnSigningTimeout, signingTimedOut } from "./signing.ts";

type Git = (...args: string[]) => Promise<Result>;
type Must = (...args: string[]) => Promise<string>;
export type Published = { code: number; message: string };

const attempts = 3;
const linkModes = new Set(["120000", "160000"]);
const operations = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];

function rawEntries(output: string) {
  const fields = output.split("\0");
  const entries: Array<{ mode: string; path: string }> = [];
  for (let index = 0; index < fields.length; index++) {
    const meta = fields[index]!.replace(/^\n+/, "");
    if (!meta.startsWith(":") || index + 1 >= fields.length) continue;
    const parents = /^:+/.exec(meta)![0].length;
    entries.push({ mode: meta.slice(parents).split(" ")[parents] ?? "", path: fields[++index]! });
  }
  return entries;
}

async function outgoingProblem(must: Must, subtree: string, base: string, head: string): Promise<string | undefined> {
  const range = `${base}..${head}`;
  const entries = [
    ...rawEntries(await must("diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head)),
    ...rawEntries(await must("log", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-merges=dense-combined", "--format=", range)),
  ];
  const outside = subtree ? [...new Set(entries.map(({ path }) => path).filter((path) => !path.startsWith(`${subtree}/`) && !path.startsWith("dreams/")))] : [];
  if (outside.length) return `the commits change files outside ${subtree}/ and dreams/: ${outside.join(", ")}.`;
  const links = [...new Set(entries.filter(({ mode }) => linkModes.has(mode)).map(({ path }) => path))];
  if (links.length) return `the commits add a symlink or a submodule: ${links.join(", ")}. Memory holds plain files only.`;
  const names = await must("log", "--format=", "--name-only", "-z", "-m", "--no-renames", range);
  const messages = await must("log", "--format=%B", range);
  const objects = (await must("rev-list", "--objects", "--no-object-names", head, "--not", base)).split("\n").filter(Boolean);
  const kinds = new Set(secretKinds(`${messages}\n${names.replaceAll("\0", "\n")}`));
  for (const object of objects) {
    if ((await must("cat-file", "-t", object)).trim() !== "blob") continue;
    const text = await must("cat-file", "blob", object);
    if (text.includes("\0")) return "the commits add a binary file. Memory holds text only.";
    if (/^(<<<<<<<|>>>>>>>) /m.test(text)) return "the commits add a conflict marker.";
    for (const kind of secretKinds(text)) kinds.add(kind);
  }
  return kinds.size ? `the commits hold a secret (${[...kinds].join(", ")}), in this or an earlier commit. Remove it and rewrite the commits.` : undefined;
}

const sameRepo = async (g: Git, memory: string, git: (args: string[]) => Promise<Result>) => {
  const common = async (answer: Promise<Result>) => {
    const path = (await answer).stdout.trim();
    return path && existsSync(path) ? realpathSync(path) : undefined;
  };
  const worktree = await common(g("rev-parse", "--path-format=absolute", "--git-common-dir"));
  return worktree !== undefined && worktree === await common(git(["-C", memory, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
};

async function committedMemory(must: Must, subtree: string, commit: string): Promise<MemoryFile[]> {
  const prefix = subtree ? `${subtree}/` : "";
  const paths = (await must("ls-tree", "-r", "-z", "--name-only", commit, "--", prefix || ".")).split("\0").filter(Boolean);
  const files = paths.map((path) => path.slice(prefix.length)).filter(isMemoryPath);
  return Promise.all(files.map(async (file) => ({ file, text: await must("cat-file", "blob", `${commit}:${prefix}${file}`) })));
}

async function withinLimits(must: Must, subtree: string, commit: string, done: string): Promise<Published> {
  let over: string[];
  try {
    over = limitProblems(await committedMemory(must, subtree, commit)).map(({ file, problem }) => (file === "." ? problem : `${file}: ${problem}`));
  } catch (error) {
    return { code: 1, message: `${done}, but cannot check the merged memory's budget: ${(error as Error).message}. Run hedge dream budget.` };
  }
  if (!over.length) return { code: 0, message: `${done}.` };
  return { code: 1, message: `${done}, but the merged memory is over budget: ${over.join("; ")}. Run hedge dream budget, fix each line, commit, and publish again.` };
}

export async function publish(worktree: string, subtree: string, memory: string, git: (args: string[]) => Promise<Result>): Promise<Published> {
  const g: Git = (...args) => git(["-C", worktree, ...args]);
  const must: Must = async (...args) => {
    const answer = await g(...args);
    if (answer.code !== 0) throw new Error(`git ${args[0]} failed`);
    return answer.stdout;
  };
  if (!(await sameRepo(g, memory, git))) return { code: 1, message: `${worktree} is not a worktree of the memory checkout ${memory}.` };
  const markers = (await g("rev-parse", ...operations.flatMap((name) => ["--git-path", name]))).stdout.split("\n").filter(Boolean);
  if (markers.length !== operations.length || markers.some((path) => existsSync(resolve(worktree, path)))) return { code: 1, message: "the worktree is in the middle of a rebase, merge, cherry-pick or revert. Finish or abort it, then publish again." };
  if ((await g("status", "--porcelain", "--untracked-files=all")).stdout.trim()) return { code: 1, message: "the worktree has uncommitted changes. Commit each change first." };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if ((await g("fetch", "--quiet", "origin", "main")).code !== 0) {
      const remote = await g("ls-remote", "--heads", "origin", "main");
      return { code: 1, message: remote.code === 0 && !remote.stdout.trim() ? "the memory repo has no main yet. Run hedge memory-sync to create it, then publish again." : "cannot fetch origin main." };
    }
    const merges = Number((await g("rev-list", "--merges", "--count", "origin/main..HEAD")).stdout.trim()) > 0;
    const current = (await g("merge-base", "--is-ancestor", "origin/main", "HEAD")).code === 0;
    const operation = merges ? "merge" : "rebase";
    const abort = () => g(operation, "--abort");
    const settled = current ? { code: 0, stdout: "", stderr: "" } : await onceMoreOnSigningTimeout(() => (merges ? g("merge", "--quiet", "--no-edit", "origin/main") : g("rebase", "--quiet", "origin/main")), abort);
    if (settled.code !== 0) {
      const conflicts = (await g("diff", "--name-only", "--diff-filter=U")).stdout.trim().split("\n").filter(Boolean).join(", ");
      await abort();
      if (!conflicts && signingTimedOut(settled)) return { code: 1, message: "signing the rebased commits timed out twice. Publish again." };
      if (!conflicts) return { code: 1, message: `rebasing onto main failed: ${settled.stderr.trim().split("\n").at(-1) || `git ${operation} exited ${settled.code}`}. Publish again.` };
      return { code: 1, message: `rebasing onto main conflicts in ${conflicts}. Merge origin/main, keep both sides, and publish again.` };
    }
    let refused: string | undefined;
    let head = "";
    try {
      const base = (await must("rev-parse", "--verify", "origin/main^{commit}")).trim();
      head = (await must("rev-parse", "--verify", "HEAD^{commit}")).trim();
      if (base === head) return await withinLimits(must, subtree, head, "nothing to publish");
      refused = await outgoingProblem(must, subtree, base, head);
    } catch (error) {
      refused = `cannot check the outgoing commits: ${(error as Error).message}.`;
    }
    if (refused) return { code: 1, message: refused };
    if ((await g("push", "--quiet", "origin", `${head}:refs/heads/main`)).code === 0) return withinLimits(must, subtree, head, `pushed ${head.slice(0, 7)} to main`);
  }
  return { code: 1, message: `the push failed ${attempts} times; another machine kept pushing first. Publish again.` };
}

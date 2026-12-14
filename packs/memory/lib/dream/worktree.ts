import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../../../hub/lib/process.ts";
import { dreamWorktrees } from "./digest.ts";

type GitIn = (args: string[]) => Promise<Result>;

const lastLine = (answer: Result) => answer.stderr.trim().split("\n").at(-1) || `git exited ${answer.code}`;

export async function addDreamWorktree(home: string, memory: string, date: string, git: GitIn): Promise<string> {
  const path = join(dreamWorktrees(home), date);
  if (existsSync(path)) return path;
  const branch = `dream/${date}`;
  await git(["-C", memory, "fetch", "--quiet", "origin"]);
  const kept = (await git(["-C", memory, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  const added = await git(["-C", memory, "worktree", "add", "--quiet", path, ...(kept ? [branch] : ["-b", branch, "origin/main"])]);
  if (added.code !== 0) throw new Error(`cannot add the dream worktree ${path}: ${lastLine(added)}`);
  return path;
}

export async function removeDreamWorktree(worktree: string, memory: string, published: string, git: GitIn): Promise<string> {
  const read = async (...args: string[]) => (await git(["-C", worktree, ...args])).stdout.trim();
  const [own, common] = [await read("rev-parse", "--path-format=absolute", "--git-dir"), await read("rev-parse", "--path-format=absolute", "--git-common-dir")];
  if (!own || own === common) return "";
  if ((await read("rev-parse", "--verify", "HEAD^{commit}")) !== published) return ` Kept the worktree ${worktree}: it has commits after ${published.slice(0, 7)}.`;
  const branch = await read("symbolic-ref", "--quiet", "--short", "HEAD");
  const removed = await git(["-C", memory, "worktree", "remove", worktree]);
  if (removed.code !== 0) return ` Kept the worktree ${worktree}: ${lastLine(removed)}.`;
  if (branch && (await git(["-C", memory, "update-ref", "-d", `refs/heads/${branch}`, published])).code !== 0) return ` Removed the worktree ${worktree}, and kept ${branch}: it has commits after ${published.slice(0, 7)}.`;
  return ` Removed the worktree ${worktree}.`;
}

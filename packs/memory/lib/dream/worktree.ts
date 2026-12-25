import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../../../hub/lib/process.ts";
import { dreamWorktrees } from "./digest.ts";

type GitIn = (args: string[]) => Promise<Result>;

const lastLine = (answer: Result) => answer.stderr.trim().split("\n").at(-1) || `git exited ${answer.code}`;
const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : path);
const within = (path: string, root: string) => canonical(path).startsWith(`${canonical(root)}/`);

async function commonDir(path: string, git: GitIn): Promise<string | undefined> {
  const found = (await git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
  return found && existsSync(found) ? realpathSync(found) : undefined;
}

export async function sameRepo(path: string, memory: string, git: GitIn): Promise<boolean> {
  const own = await commonDir(path, git);
  return own !== undefined && own === (await commonDir(memory, git));
}

export async function addDreamWorktree(home: string, memory: string, date: string, git: GitIn, kind: "dream" | "deep" = "dream"): Promise<string> {
  const path = join(dreamWorktrees(home), kind === "deep" ? `deep-${date}` : date);
  if (existsSync(path)) {
    if (await sameRepo(path, memory, git)) return path;
    throw new Error(`${path} is not a worktree of the memory checkout ${memory}. Move it away, then run this again.`);
  }
  const branch = `${kind}/${date}`;
  await git(["-C", memory, "fetch", "--quiet", "origin"]);
  const kept = (await git(["-C", memory, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  const added = await git(["-C", memory, "worktree", "add", "--quiet", path, ...(kept ? [branch] : ["-b", branch, "origin/main"])]);
  if (added.code !== 0) throw new Error(`cannot add the dream worktree ${path}: ${lastLine(added)}`);
  return path;
}

export async function removeDreamWorktree(worktree: string, memory: string, published: string, dreams: string, git: GitIn): Promise<string> {
  if (!within(worktree, dreams)) return "";
  const read = async (...args: string[]) => (await git(["-C", worktree, ...args])).stdout.trim();
  const [own, common] = [await read("rev-parse", "--path-format=absolute", "--git-dir"), await read("rev-parse", "--path-format=absolute", "--git-common-dir")];
  if (!own || own === common) return "";
  if ((await read("rev-parse", "--verify", "HEAD^{commit}")) !== published) return ` Kept the worktree ${worktree}: it has commits after ${published.slice(0, 7)}.`;
  const ignored = (await read("status", "--porcelain", "--ignored=matching", "--untracked-files=all")).split("\n").filter((line) => line.startsWith("!! ")).map((line) => line.slice(3));
  if (ignored.length) return ` Kept the worktree ${worktree}: it holds ignored files: ${ignored.join(", ")}.`;
  const removed = await git(["-C", memory, "worktree", "remove", worktree]);
  if (removed.code !== 0) return ` Kept the worktree ${worktree}: ${lastLine(removed)}.`;
  return ` Removed the worktree ${worktree}.`;
}

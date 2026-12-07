import { fetchDestination, normalizeRepoKey } from "../pack/source-policy.ts";
import type { ProfileSource } from "../pack/types.ts";
import { withoutRepoEnv } from "../repo-env.ts";

export async function gitValue(dir: string, ...args: string[]) {
  try {
    const child = Bun.spawn(["git", "-C", dir, ...args], { env: withoutRepoEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return code === 0 && text.trim() ? text.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function readProfileSource(dir: string): Promise<ProfileSource | undefined> {
  const all = await gitValue(dir, "config", "--get-all", "remote.origin.url");
  const urls = all ? [...new Set(all.split("\n").map((line) => line.trim()).filter(Boolean))] : [];
  const url = urls.length === 1 ? urls[0] : undefined;
  const branch = await gitValue(dir, "symbolic-ref", "--short", "-q", "HEAD");
  const merge = branch && (await gitValue(dir, "config", "--get", `branch.${branch}.merge`));
  const remote = branch && (await gitValue(dir, "config", "--get", `branch.${branch}.remote`));
  if (!url || !merge || remote !== "origin") return undefined;
  return profileSourceOf(url, merge.replace(/^refs\/heads\//, ""));
}

export function profileSourceOf(url: string, branch: string): ProfileSource {
  const destination = /^https?:\/\/[^/]*@/i.test(url.trim()) ? undefined : fetchDestination(url);
  return { repoKey: normalizeRepoKey(url), ...(destination ? { destination } : {}), branch };
}

export async function anchoredProfileSource(saved: ProfileSource | undefined, dir: string): Promise<ProfileSource | undefined> {
  if (saved?.destination) return saved;
  const read = await readProfileSource(dir);
  if (!saved) return read;
  return read?.destination && read.repoKey === saved.repoKey && read.branch === saved.branch ? read : saved;
}

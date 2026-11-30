import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MergedPr = { title: string; mergedAt: string };
export type PrFacts = { repo: string; prs: Record<string, MergedPr> };
export type PrSource = { login: string; repo: string; gh?: string; stateDir: string; now: () => number; log: (line: string) => void };

const day = 86_400_000;
const refreshAfter = 6 * 3_600_000;
const lookBack = 180 * day;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function prRefs(text: string, fullRepo: string): string[] {
  const [owner = "", repo = ""] = fullRepo.split("/");
  const link = new RegExp(`github\\.com/${escaped(owner)}/([\\w.-]+)/pull/(\\d+)`, "gi");
  const links = [...text.matchAll(link)].map((match) => `${match[1]!.toLowerCase()}#${match[2]}`);
  const bare = [...text.replace(link, "").matchAll(/(?<![\w/])#(\d{5,6})\b/g)].map((match) => `${repo.toLowerCase()}#${match[1]}`);
  return [...links, ...bare];
}

export async function mergedPrs({ login, repo, gh = "gh", stateDir, now, log }: PrSource): Promise<PrFacts> {
  const path = join(stateDir, "mention-pager-prs.json");
  const cached = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { fetchedAt: number; prs: Record<string, MergedPr> }) : undefined;
  if (cached && now() - cached.fetchedAt < refreshAfter) return { repo, prs: cached.prs };
  const since = new Date(now() - lookBack).toISOString().slice(0, 10);
  const query = `author:${login} is:pr is:merged org:${repo.split("/")[0]} merged:>=${since}`;
  const child = Bun.spawn([gh, "api", "-X", "GET", "search/issues", "-f", `q=${query}`, "-f", "per_page=100", "--paginate", "--jq", ".items[] | [.repository_url, .number, .title, .pull_request.merged_at] | @json"], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) {
    log(`mention pager: merged PRs not refreshed: ${error.trim().split("\n").at(-1)}`);
    return { repo, prs: cached?.prs ?? {} };
  }
  const prs: Record<string, MergedPr> = {};
  for (const row of out.trim().split("\n").filter(Boolean)) {
    const [repoUrl, number, title, mergedAt] = JSON.parse(row) as [string, number, string, string | null];
    if (mergedAt) prs[`${repoUrl.split("/").at(-1)!.toLowerCase()}#${number}`] = { title: title.slice(0, 120), mergedAt };
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({ fetchedAt: now(), prs })}\n`);
  return { repo, prs };
}

export function prFactLines(visible: string, facts: PrFacts, cutTs: number): string[] {
  const seen = [...new Set(prRefs(visible, facts.repo))].sort();
  const owned = seen.flatMap((ref) => {
    const pr = facts.prs[ref];
    const merged = pr ? Date.parse(pr.mergedAt) / 1000 : Infinity;
    return pr && merged <= cutTs ? [`Fact: PR ${ref} ("${pr.title}") was written by the recipient and merged ${((cutTs - merged) / 86_400).toFixed(1)} days ago.`] : [];
  });
  return seen.length && !owned.length ? ["Fact: none of the PRs referenced above were written and merged by the recipient."] : owned;
}

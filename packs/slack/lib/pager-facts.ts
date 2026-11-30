import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type MergedPr = { title: string; mergedAt: string };
export type PrFacts = { refs: string[]; prs: Record<string, MergedPr>; vouched: boolean };
type Cache = { login: string; org: string; fetchedAt: number; prs: Record<string, MergedPr> };
export type PrSource = { login: string; repo: string; gh?: string; stateDir: string; now: () => number; log: (line: string) => void };

const day = 86_400_000;
const refreshAfter = 10 * 60_000;
const lookBack = 180 * day;
const lookUpAtMost = 5;
const searches = new Map<string, Promise<Record<string, MergedPr> | undefined>>();

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function prRefs(text: string, fullRepo: string): string[] {
  const [owner = "", repo = ""] = fullRepo.split("/");
  const link = new RegExp(`github\\.com/${escaped(owner)}/([\\w.-]+)/pull/(\\d+)`, "gi");
  const links = [...text.matchAll(link)].map((match) => `${match[1]!.toLowerCase()}#${match[2]}`);
  const bare = [...text.replace(link, "").matchAll(/(?<![\w/|])#(\d{5,6})\b/g)].map((match) => `${repo.toLowerCase()}#${match[1]}`);
  return [...new Set([...links, ...bare])].sort();
}

export async function prFacts(source: PrSource, visible: string): Promise<PrFacts> {
  const refs = prRefs(visible, source.repo);
  if (!refs.length) return { refs, prs: {}, vouched: true };
  const merged = (await mergedPrs(source)) ?? {};
  const found = await Promise.all(refs.map((ref, index) => merged[ref] ?? (index < lookUpAtMost ? lookUp(source, ref) : undefined)));
  const prs = Object.fromEntries(refs.flatMap((ref, index) => (found[index] ? [[ref, found[index]]] : [])));
  return { refs, prs, vouched: found.every((pr) => pr !== undefined) };
}

async function mergedPrs(source: PrSource): Promise<Record<string, MergedPr> | undefined> {
  const path = join(source.stateDir, "mention-pager-prs.json");
  const login = source.login.toLowerCase();
  const org = source.repo.split("/")[0]!.toLowerCase();
  const cached = readCache(path, login, org);
  if (cached && source.now() - cached.fetchedAt < refreshAfter) return cached.prs;
  const running = searches.get(path) ?? searchMerged(source, org).finally(() => searches.delete(path));
  searches.set(path, running);
  const prs = await running;
  if (!prs) return cached?.prs;
  try {
    mkdirSync(source.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({ login, org, fetchedAt: source.now(), prs } satisfies Cache)}\n`);
  } catch (error) {
    source.log(`mention pager: merged PRs not saved: ${(error as Error).message}`);
  }
  return prs;
}

function readCache(path: string, login: string, org: string): Cache | undefined {
  try {
    const cache = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Cache) : undefined;
    return cache?.login === login && cache.org === org ? cache : undefined;
  } catch {
    return undefined;
  }
}

async function ghRows(source: PrSource, args: string[]): Promise<unknown[] | undefined> {
  try {
    const child = Bun.spawn([source.gh ?? "gh", "api", ...args], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(error.trim().split("\n").at(-1) || `gh exited with ${code}`);
    return out.trim().split("\n").filter(Boolean).map((row) => JSON.parse(row) as unknown);
  } catch (error) {
    source.log(`mention pager: gh api ${args[0] === "-X" ? args[2] : args[0]} failed: ${(error as Error).message}`);
    return undefined;
  }
}

async function searchMerged(source: PrSource, org: string): Promise<Record<string, MergedPr> | undefined> {
  const since = new Date(source.now() - lookBack).toISOString().slice(0, 10);
  const query = `author:${source.login} is:pr is:merged org:${org} merged:>=${since}`;
  const rows = await ghRows(source, ["-X", "GET", "search/issues", "-f", `q=${query}`, "-f", "per_page=100", "--paginate", "--jq", ".items[] | [.repository_url, .number, .title, .pull_request.merged_at] | @json"]);
  if (!rows) return undefined;
  const prs: Record<string, MergedPr> = {};
  for (const [repoUrl, number, title, mergedAt] of rows as [string, number, string, string | null][]) {
    if (mergedAt) prs[`${repoUrl.split("/").at(-1)!.toLowerCase()}#${number}`] = { title: title.slice(0, 120), mergedAt };
  }
  return prs;
}

async function lookUp(source: PrSource, ref: string): Promise<MergedPr | null | undefined> {
  const [repo, number] = ref.split("#");
  const rows = await ghRows(source, [`repos/${source.repo.split("/")[0]}/${repo}/pulls/${number}`, "--jq", "[.user.login, .merged_at, .title] | @json"]);
  const [author, mergedAt, title] = (rows?.[0] ?? []) as [string?, (string | null)?, string?];
  if (author === undefined) return undefined;
  return author.toLowerCase() === source.login.toLowerCase() && mergedAt ? { title: (title ?? "").slice(0, 120), mergedAt } : null;
}

export function prFactLines(facts: PrFacts, cutTs: number): string[] {
  const owned = facts.refs.flatMap((ref) => {
    const pr = facts.prs[ref];
    const merged = pr ? Date.parse(pr.mergedAt) / 1000 : Infinity;
    return pr && merged <= cutTs ? [`Fact: PR ${ref} ("${pr.title}") was written by the recipient and merged ${((cutTs - merged) / 86_400).toFixed(1)} days ago.`] : [];
  });
  return facts.refs.length && !Object.keys(facts.prs).length && facts.vouched ? ["Fact: none of the PRs referenced above were written and merged by the recipient."] : owned;
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, posix, relative, resolve } from "node:path";

export const memoryLimits = {
  indexLines: 180, indexBytes: 24_000, repoIndexLines: 100, repoIndexBytes: 12_000,
  files: 150, fileLines: 80, fileBytes: 6000, bodyBytes: 185_000, staleDays: 60, unconfirmedDays: 14,
};
export const notMemory = new Set(["dreams", "node_modules"]);
export type Problem = { file: string; problem: string };
export type RepoCheckout = (repo: string) => string | undefined;
export type BudgetContext = { usage: Record<string, string>; now: number; checkouts: RepoCheckout; engine?: string };
export type MemoryFile = { file: string; text: string };

const day = 86_400_000;

const folderDepth = 6;

export function markdownFiles(root: string, depth = folderDepth): string[] {
  if (!existsSync(root) || depth < 0) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return notMemory.has(entry.name) || entry.name.startsWith(".") ? [] : markdownFiles(path, depth - 1);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

export const isIndex = (file: string) => basename(file) === "MEMORY.md" || basename(file) === "INDEX.md";
const isNote = (file: string) => !isIndex(file) && file !== "README.md";

export function isMemoryPath(file: string): boolean {
  const folders = file.split("/").slice(0, -1);
  return file.endsWith(".md") && folders.length <= folderDepth && !folders.some((folder) => notMemory.has(folder) || folder.startsWith("."));
}

export function memoryRootIn(folder: string, subtree: unknown): string {
  if (typeof subtree !== "string" || !subtree) return folder;
  const root = resolve(folder, subtree);
  return root.startsWith(`${resolve(folder)}/`) && existsSync(join(root, "MEMORY.md")) ? root : folder;
}

export function homeCheckouts(home: string): RepoCheckout {
  return (repo) => [join(home, "dev", repo), join(home, repo)].find((path) => existsSync(join(path, ".git")));
}

type Frontmatter = Record<string, unknown> & { metadata?: Record<string, unknown> };

const frontmatterBlock = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function frontmatterOf(text: string): Frontmatter {
  const block = frontmatterBlock.exec(text)?.[1];
  try {
    const parsed = block ? Bun.YAML.parse(block) : undefined;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Frontmatter : {};
  } catch {
    return {};
  }
}

export function frontmatterField(text: string, name: string): string | undefined {
  const frontmatter = frontmatterOf(text);
  const metadata = frontmatter.metadata && typeof frontmatter.metadata === "object" ? frontmatter.metadata : {};
  const value = frontmatter[name] ?? metadata[name];
  return typeof value === "string" || typeof value === "number" ? String(value).trim() || undefined : undefined;
}

const bodyBytes = (text: string) => Buffer.byteLength(text.replace(frontmatterBlock, ""));

export const lineCount = (text: string) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

const relativePaths = (text: string, pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map((match) => posix.normalize(match[1]!)).filter((path) => !path.startsWith("../") && !path.startsWith("/")))];
const namedPaths = (text: string) => relativePaths(text, /`([\w@.-]+(?:\/[\w@.-]+)+\.[a-z]{1,5})`/g);
const packPaths = (text: string) => relativePaths(text, /`(packs(?:\/[\w@.-]+){2,})`/g).filter((path) => path.startsWith("packs/"));
const wikiLinks = (text: string) => [...new Set([...text.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((match) => match[1]!.trim()))];
const withoutMd = (name: string) => name.replace(/\.md$/, "");

function indexProblems(index: string, text: string): Problem[] {
  const main = index === "MEMORY.md";
  const [lineLimit, byteLimit] = main ? [memoryLimits.indexLines, memoryLimits.indexBytes] : [memoryLimits.repoIndexLines, memoryLimits.repoIndexBytes];
  const lines = lineCount(text);
  const bytes = Buffer.byteLength(text);
  const advice = main ? "Shorten its lines or move a section into an INDEX.md" : "Shorten its lines or move notes into topic notes";
  return [
    ...(lines > lineLimit ? [{ file: index, problem: `${lines} lines; the limit is ${lineLimit}` }] : []),
    ...(bytes > byteLimit ? [{ file: index, problem: `${bytes} bytes; the limit is ${byteLimit}. ${advice}` }] : []),
  ];
}

function missingPaths(paths: string[], checkout: string, anchorDepth: number): string[] {
  return paths.filter((path) => {
    const anchor = path.split("/").slice(0, anchorDepth);
    return anchor.length === anchorDepth && existsSync(join(checkout, ...anchor)) && !existsSync(join(checkout, path));
  });
}

function pathProblems(file: string, text: string, { checkouts, engine }: BudgetContext): string[] {
  const repo = /^projects\/([^/]+)\//.exec(file)?.[1];
  const checkout = repo ? checkouts(repo) : undefined;
  if (checkout) return missingPaths(namedPaths(text), checkout, 1).map((path) => `names \`${path}\`, which the hub's ${repo} checkout lacks; check it, then fix or delete the memory`);
  if (repo || !engine) return [];
  return missingPaths(packPaths(text), engine, 2).map((path) => `names \`${path}\`, which the installed engine lacks; check it, then fix or delete the memory`);
}

function noteProblems(file: string, text: string, names: Set<string>, context: BudgetContext): string[] {
  const problems: string[] = [];
  for (const name of wikiLinks(text)) if (!names.has(withoutMd(name))) problems.push(`links [[${name}]], which no memory is; repoint it, write that memory, or drop the link`);
  const status = frontmatterField(text, "status");
  const modified = Date.parse(frontmatterField(text, "modified") ?? "");
  if (status && status !== "confirmed" && status !== "unconfirmed") problems.push(`status ${status}; use confirmed or unconfirmed`);
  if (status === "unconfirmed" && modified && context.now - modified > memoryLimits.unconfirmedDays * day) problems.push(`unconfirmed since ${new Date(modified).toISOString().slice(0, 10)}; confirm it against a session or the code, or delete it`);
  return [...problems, ...pathProblems(file, text, context)];
}

export function limitProblems(files: MemoryFile[]): Problem[] {
  const notes = files.filter(({ file }) => isNote(file));
  const total = notes.reduce((sum, { text }) => sum + bodyBytes(text), 0);
  return [
    ...files.filter(({ file }) => isIndex(file)).flatMap(({ file, text }) => indexProblems(file, text)),
    ...(notes.length > memoryLimits.files ? [{ file: ".", problem: `${notes.length} memories; the limit is ${memoryLimits.files}. Merge or delete some` }] : []),
    ...(total > memoryLimits.bodyBytes ? [{ file: ".", problem: `${total} bytes of memory bodies; the limit is ${memoryLimits.bodyBytes}. Condense or delete some` }] : []),
  ];
}

export function budget(memory: string, context: BudgetContext): Problem[] {
  const { usage, now } = context;
  const problems: Problem[] = [];
  if (!existsSync(join(memory, "MEMORY.md"))) return [{ file: "MEMORY.md", problem: "missing" }];
  const files = markdownFiles(memory).map((path) => ({ file: relative(memory, path), text: readFileSync(path, "utf8") }));
  const notes = files.filter(({ file }) => isNote(file));
  const names = new Set(notes.flatMap(({ file }) => [basename(file, ".md"), withoutMd(file)]));
  const linked = new Set<string>();
  for (const { file: index, text } of files.filter(({ file }) => isIndex(file))) {
    for (const match of text.matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
      const target = relative(memory, resolve(join(memory, index, ".."), match[1]!));
      linked.add(target);
      if (!existsSync(join(memory, target))) problems.push({ file: index, problem: `links ${match[1]}, which does not exist` });
    }
  }
  for (const { file, text } of notes) {
    const bytes = Buffer.byteLength(text);
    if (!linked.has(file)) problems.push({ file, problem: "no index links it" });
    const lines = lineCount(text);
    if (lines > memoryLimits.fileLines || bytes > memoryLimits.fileBytes) problems.push({ file, problem: `${lines} lines, ${bytes} bytes; condense it below ${memoryLimits.fileLines} lines and ${memoryLimits.fileBytes} bytes` });
    for (const name of ["name", "description", "type"]) if (!frontmatterField(text, name)) problems.push({ file, problem: `frontmatter has no ${name}` });
    problems.push(...noteProblems(file, text, names, context).map((problem) => ({ file, problem })));
    const touched = ["modified", "verified"].map((name) => Date.parse(frontmatterField(text, name) ?? "")).filter((at) => !Number.isNaN(at));
    const last = Math.max(0, ...touched, Date.parse(usage[file] ?? "") || 0);
    if (last && now - last > memoryLimits.staleDays * day) problems.push({ file, problem: `stale: not written, verified, or read since ${new Date(last).toISOString().slice(0, 10)}; delete it or set verified after checking it` });
  }
  const conflicts = join(memory, ".conflicts");
  for (const kept of existsSync(conflicts) ? readdirSync(conflicts) : []) {
    problems.push({ file: `.conflicts/${kept}`, problem: "a sync conflict replaced this version; merge what it has that the memory lacks, then delete it" });
  }
  return [...limitProblems(files), ...problems];
}

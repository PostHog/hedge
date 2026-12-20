import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, join, posix, relative, resolve } from "node:path";
import { indexLimit, startupIndex } from "../notes.ts";

export const memoryLimits = {
  indexLines: 180, indexBytes: 24_000, repoIndexLines: 100, repoIndexBytes: 12_000,
  files: 150, fileLines: 80, fileBytes: 6000, bodyBytes: 185_000, staleDays: 60, unconfirmedDays: 14,
};
export const notMemory = new Set(["dreams", "node_modules"]);
export type Problem = { file: string; problem: string };
export type RepoCheckout = (repo: string) => string | undefined;
export type BudgetContext = { usage: Record<string, string>; now: number; checkouts: RepoCheckout; engine?: string };

const day = 86_400_000;

export function markdownFiles(root: string, depth = 6): string[] {
  if (!existsSync(root) || depth < 0) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return notMemory.has(entry.name) || entry.name.startsWith(".") ? [] : markdownFiles(path, depth - 1);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

export const isIndex = (file: string) => basename(file) === "MEMORY.md" || basename(file) === "INDEX.md";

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

function codeSpans(text: string): string[] {
  if (typeof Bun.markdown?.render !== "function") return [...text.matchAll(/`(?=([^`\s]+)`)/g)].map((match) => match[1]!);
  const spans: string[] = [];
  Bun.markdown.render(text, { codespan: (content: string) => (spans.push(content), "") });
  return spans;
}

const citedPaths = (text: string, pattern: RegExp) => [...new Set(codeSpans(text).filter((content) => pattern.test(content)))];
const namedPaths = (text: string) => citedPaths(text, /^[\w@.-]+(?:\/[\w@.-]+)+\.[a-z]{1,5}$/);
const packPaths = (text: string) => citedPaths(text, /^(?:\.\/+)*packs(?:\/+[\p{L}\p{N}_@.+-]+){2,}\/*$/u);
const wikiLinks = (text: string) => [...new Set([...text.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)].map((match) => match[1]!.trim()))];
const withoutMd = (name: string) => name.replace(/\.md$/, "");

function indexProblems(index: string, text: string): Problem[] {
  const main = index === "MEMORY.md";
  const [lineLimit, byteLimit] = main ? [memoryLimits.indexLines, memoryLimits.indexBytes] : [memoryLimits.repoIndexLines, memoryLimits.repoIndexBytes];
  const lines = lineCount(text);
  const bytes = Buffer.byteLength(text);
  const units = startupIndex(index, text).length;
  const advice = main ? "Shorten its lines or move a section into an INDEX.md" : "Shorten its lines or move notes into topic notes";
  return [
    ...(units > indexLimit ? [{ file: index, problem: `${units} UTF-16 units at startup including the header; the limit is ${indexLimit}. ${advice}` }] : []),
    ...(lines > lineLimit ? [{ file: index, problem: `${lines} lines; the limit is ${lineLimit}` }] : []),
    ...(bytes > byteLimit ? [{ file: index, problem: `${bytes} bytes; the limit is ${byteLimit}. ${advice}` }] : []),
  ];
}

type Lookup = (root: string, path: string) => Stats | undefined;

const entryAt: Lookup = (root, path) => statSync(join(root, path), { throwIfNoEntry: false });

const entryInside: Lookup = (root, path) => {
  const top = realpathSync(root);
  const real = realpathSync(join(root, path));
  return real === top || real.startsWith(`${top}/`) ? statSync(real) : undefined;
};

const anchorFits = (anchor: Stats | undefined, mustBeFolder: boolean) => anchor !== undefined && (!mustBeFolder || anchor.isDirectory());

function lookup(find: Lookup, root: string, path: string) {
  try {
    return find(root, path);
  } catch {
    return undefined;
  }
}

type Scope = { owner: string; anchorDepth: number; find: Lookup; under: string; anchorIsFolder: boolean };

function checkPaths(paths: string[], checkout: string, { owner, anchorDepth, find, under, anchorIsFolder }: Scope): string[] {
  return paths.flatMap((path) => {
    const plain = posix.normalize(path);
    const anchor = plain.split("/").filter(Boolean).slice(0, anchorDepth);
    if (!plain.startsWith(under) || plain.startsWith("../") || anchor.length < anchorDepth || !anchorFits(lookup(find, checkout, anchor.join("/")), anchorIsFolder)) return [];
    if (path !== plain && path !== `./${plain}`) return [`names \`${path}\`, which is not a plain path; write the path it means without \`.\`, \`..\` or \`//\`, then run the budget again`];
    const found = lookup(find, checkout, plain);
    return found && (found.isDirectory() || !plain.endsWith("/")) ? [] : [`names \`${path}\`, which ${owner} lacks; check it, then fix or delete the memory`];
  });
}

function pathProblems(file: string, text: string, { checkouts, engine }: BudgetContext): string[] {
  const repo = /^projects\/([^/]+)\//.exec(file)?.[1];
  const checkout = repo ? checkouts(repo) : undefined;
  if (checkout) return checkPaths(namedPaths(text), checkout, { owner: `the hub's ${repo} checkout`, anchorDepth: 1, find: entryAt, under: "", anchorIsFolder: false });
  if (repo || !engine) return [];
  return checkPaths(packPaths(text), engine, { owner: "the installed engine", anchorDepth: 2, find: entryInside, under: "packs/", anchorIsFolder: true });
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

function noteFileProblems(file: string, text: string, linked: Set<string>, names: Set<string>, context: BudgetContext): string[] {
  const problems: string[] = [];
  const bytes = Buffer.byteLength(text);
  const lines = lineCount(text);
  if (!linked.has(file)) problems.push("no index links it");
  if (lines > memoryLimits.fileLines || bytes > memoryLimits.fileBytes) problems.push(`${lines} lines, ${bytes} bytes; condense it below ${memoryLimits.fileLines} lines and ${memoryLimits.fileBytes} bytes`);
  for (const name of ["name", "description", "type"]) if (!frontmatterField(text, name)) problems.push(`frontmatter has no ${name}`);
  problems.push(...noteProblems(file, text, names, context));
  const touched = ["modified", "verified"].map((name) => Date.parse(frontmatterField(text, name) ?? "")).filter((at) => !Number.isNaN(at));
  const last = Math.max(0, ...touched, Date.parse(context.usage[file] ?? "") || 0);
  if (last && context.now - last > memoryLimits.staleDays * day) problems.push(`stale: not written, verified, or read since ${new Date(last).toISOString().slice(0, 10)}; delete it or set verified after checking it`);
  return problems;
}

export function budget(memory: string, context: BudgetContext): Problem[] {
  if (!existsSync(join(memory, "MEMORY.md"))) return [{ file: "MEMORY.md", problem: "missing" }];
  const files = markdownFiles(memory).map((path) => relative(memory, path));
  const indexes = files.filter(isIndex).map((file) => ({ file, text: readFileSync(join(memory, file), "utf8") }));
  const notes = files.filter((file) => !isIndex(file) && file !== "README.md");
  const names = new Set(notes.flatMap((file) => [basename(file, ".md"), withoutMd(file)]));
  const problems: Problem[] = [];
  const linked = new Set<string>();
  for (const { file: index, text } of indexes) {
    for (const match of text.matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
      const target = relative(memory, resolve(join(memory, index, ".."), match[1]!));
      linked.add(target);
      if (!existsSync(join(memory, target))) problems.push({ file: index, problem: `links ${match[1]}, which does not exist` });
    }
  }
  let total = 0;
  for (const file of notes) {
    const text = readFileSync(join(memory, file), "utf8");
    total += bodyBytes(text);
    problems.push(...noteFileProblems(file, text, linked, names, context).map((problem) => ({ file, problem })));
  }
  const conflicts = join(memory, ".conflicts");
  for (const kept of existsSync(conflicts) ? readdirSync(conflicts) : []) {
    problems.push({ file: `.conflicts/${kept}`, problem: "a sync conflict replaced this version; merge what it has that the memory lacks, then delete it" });
  }
  return [
    ...indexes.flatMap(({ file, text }) => indexProblems(file, text)),
    ...(notes.length > memoryLimits.files ? [{ file: ".", problem: `${notes.length} memories; the limit is ${memoryLimits.files}. Merge or delete some` }] : []),
    ...(total > memoryLimits.bodyBytes ? [{ file: ".", problem: `${total} bytes of memory bodies; the limit is ${memoryLimits.bodyBytes}. Condense or delete some` }] : []),
    ...problems,
  ];
}

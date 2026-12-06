import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultBranch, fetchSource, isCommitPin, loadedCommit, sameRepo, sourceName } from "../pack/sources.ts";
import type { AvailableSource, FetchedSource, SourceRef } from "../pack/types.ts";
import { FlagError } from "../setup/flags.ts";

export type SourceFlag = { name: string; repo: string; ref?: string };

export type StagedSources = {
  wanted: SourceRef[];
  fetched: AvailableSource[];
  filled: AvailableSource[];
  moved: AvailableSource[];
  added: string[];
  unseen: string[];
};

const host = String.raw`\w[\w.-]*`;
const repoPath = String.raw`[\w.~/][\w.~/-]*`;
const repoForms = [
  new RegExp(String.raw`^\w[\w.-]*/[\w.][\w.-]*$`),
  new RegExp(String.raw`^https://${host}(?::\d+)?/${repoPath}$`),
  new RegExp(String.raw`^ssh://(?:${host}@)?${host}(?::\d+)?/${repoPath}$`),
  new RegExp(String.raw`^${host}@${host}:${repoPath}$`),
  new RegExp(String.raw`^file:///${repoPath}$`),
  new RegExp(String.raw`^/${repoPath}$`),
];
const gitRef = /^(?!.*\.\.)(?!.*\/\/)\w[\w./-]*(?<![./])$/;

const withoutStop = (text: string) => text.replace(/\.+$/, "");
const isRepo = (text: string) => repoForms.some((form) => form.test(text));

export function parseSourceFlag(text: string): SourceFlag {
  const at = text.indexOf("=");
  const name = text.slice(0, Math.max(at, 0));
  const given = text.slice(at + 1);
  if (at <= 0 || !given) throw new FlagError("--source takes <name>=<repo>[@ref], such as --source team=owner/repo");
  if (!sourceName.test(name)) throw new FlagError("--source: name the source with lowercase letters, digits and dashes, such as --source team=owner/repo");
  if (name === "engine") throw new FlagError("--source engine: engine names the Hedge engine itself. Give the source another name");
  const split = given.lastIndexOf("@");
  const [repo, ref] = split > 0 && isRepo(given.slice(0, split)) ? [given.slice(0, split), given.slice(split + 1)] : [given, undefined];
  if (!isRepo(repo)) {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(repo) || /[?#]/.test(repo)) throw new FlagError(`--source ${name}: put no user name, token or query in the repo URL. Git asks your credential helper for them`);
    throw new FlagError(`--source ${name}: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path`);
  }
  if (ref !== undefined && !gitRef.test(ref)) throw new FlagError(`--source ${name}: put a branch, tag or commit after @`);
  return ref === undefined ? { name, repo } : { name, repo, ref };
}

export function takeSourceFlags(args: string[]): { sources: SourceFlag[]; rest: string[] } {
  const sources: SourceFlag[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "--source") {
      rest.push(args[index]!);
      continue;
    }
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw new FlagError("--source needs a value");
    const source = parseSourceFlag(value);
    if (sources.some((other) => other.name === source.name)) throw new FlagError(`--source ${source.name}: name each source once`);
    sources.push(source);
  }
  return { sources, rest };
}

export async function withStaging<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hedge-sources-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function stageSources(flags: SourceFlag[], current: FetchedSource[], dir: string): Promise<StagedSources> {
  const saved = current.map((source) => source.ref);
  const wanted = await Promise.all(flags.map((flag) => wantedRef(flag, saved, dir)));
  const failed = wanted.flatMap((item) => ("error" in item ? [item.error] : []));
  if (failed.length) throw new FlagError(`${failed.map(withoutStop).join("; ")}. Hedge changed nothing`);
  const refs = wanted.flatMap((item) => ("ref" in item ? [item.ref] : []));
  const named = (name: string) => refs.some((ref) => ref.name === name);
  const kept = current.filter((source) => source.ref.name !== "engine" && !named(source.ref.name));
  const unfetched = kept.flatMap((source) => ("error" in source ? [source.ref] : []));
  const pinnedHere = async (source: AvailableSource) => isCommitPin(source.ref.ref) && (await loadedCommit(source.ref, dirname(source.dir)))?.toLowerCase() === source.ref.ref.toLowerCase();
  const moving = (await Promise.all(kept.map(async (source) => ("error" in source || (await pinnedHere(source)) ? [] : [source.ref])))).flat();
  const fetchAll = (list: SourceRef[], into: string) => Promise.all(list.map((ref) => fetchSource(ref, join(dir, into))));
  const [fetched, filled, moved] = await Promise.all([fetchAll(refs, "wanted"), fetchAll(unfetched, "saved"), fetchAll(moving, "moved")]);
  const problems = [
    ...fetched.flatMap((source) => ("error" in source ? [`${source.ref.name}: ${source.error}`] : source.packs.length ? [] : [`${source.ref.name}: ${source.ref.repo} at ${source.ref.ref} holds no packs`])),
    ...filled.flatMap((source) => ("error" in source ? [`${source.ref.name}, which your profile has and this machine has not fetched, so Hedge cannot check the change against it: ${safeReason(source)}`] : [])),
    ...moved.flatMap((source) => ("error" in source ? [`${source.ref.name}, which this machine has at another commit than ${source.ref.ref} now names, did not fetch, so Hedge cannot check the change against it: ${safeReason(source)}`] : [])),
  ];
  if (problems.length) throw new FlagError(`${problems.map(withoutStop).join("; ")}. Hedge changed nothing`);
  const available = (list: FetchedSource[]) => list.filter((source): source is AvailableSource => !("error" in source));
  return {
    wanted: refs,
    fetched: available(fetched),
    filled: available(filled),
    moved: available(moved),
    added: refs.filter((ref) => !saved.some((source) => source.name === ref.name)).map((ref) => ref.name),
    unseen: current.filter((source) => "error" in source && named(source.ref.name)).map((source) => source.ref.name),
  };
}

function safeReason(source: { ref: SourceRef; error: string }) {
  return /[?#]/.test(source.ref.repo) ? "it did not load, and its repo URL holds a query or fragment, which Hedge does not print" : source.error;
}

async function wantedRef(flag: SourceFlag, current: SourceRef[], dir: string): Promise<{ ref: SourceRef } | { error: string }> {
  if (flag.ref !== undefined) return { ref: { name: flag.name, repo: flag.repo, ref: flag.ref } };
  const saved = current.find((ref) => ref.name === flag.name && sameRepo(ref.repo, flag.repo));
  if (saved) return { ref: saved };
  const found = await defaultBranch(flag.repo, dir);
  if ("error" in found) return { error: `${flag.name}: ${found.error}` };
  if (!gitRef.test(found.branch)) return { error: `${flag.name}: the default branch of ${flag.repo} is not a plain branch name. Name a tag or commit SHA after @` };
  return { ref: { name: flag.name, repo: flag.repo, ref: found.branch } };
}

export function refuseClashes(sources: FetchedSource[]) {
  const seen = new Map<string, string>();
  for (const source of sources) {
    if ("error" in source) continue;
    for (const pack of source.packs) {
      const other = seen.get(pack.manifest.name);
      if (other) throw new FlagError(`pack ${pack.manifest.name} is in both ${other} and ${source.ref.name}. Hedge changed nothing`);
      seen.set(pack.manifest.name, source.ref.name);
    }
  }
}

export function withWanted(sources: SourceRef[], wanted: SourceRef[]): SourceRef[] {
  return [...sources.map((source) => wanted.find((ref) => ref.name === source.name) ?? source), ...wanted.filter((ref) => !sources.some((source) => source.name === ref.name))];
}

export function withStaged(sources: FetchedSource[], staged: AvailableSource[]): FetchedSource[] {
  return [...sources.filter((source) => !staged.some((item) => item.ref.name === source.ref.name)), ...staged];
}

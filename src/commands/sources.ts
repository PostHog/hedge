import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultBranch, fetchSource, sourceName } from "../pack/sources.ts";
import type { AvailableSource, FetchedSource, SourceRef } from "../pack/types.ts";
import { profileFile } from "../legacy.ts";
import { FlagError } from "../setup/flags.ts";

export type SourceFlag = { name: string; repo: string; ref?: string };

export type StagedSources = {
  wanted: SourceRef[];
  fetched: AvailableSource[];
  added: string[];
};

const host = String.raw`\w[\w.-]*`;
const repoForms = [
  new RegExp(String.raw`^\w[\w.-]*/\w[\w.-]*$`),
  new RegExp(String.raw`^https://${host}(?::\d+)?/[^\s@]+$`),
  new RegExp(String.raw`^ssh://(?:${host}@)?${host}(?::\d+)?/[^\s@]+$`),
  new RegExp(String.raw`^${host}@${host}:[^\s@-][^\s@]*$`),
  /^file:\/\/\/[^\s@]+$/,
  /^\/[^\s@]+$/,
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
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(repo)) throw new FlagError(`--source ${name}: put no user name or token in the repo URL. Git asks your credential helper for them`);
    throw new FlagError(`--source ${name}: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path`);
  }
  if (ref !== undefined && !gitRef.test(ref)) throw new FlagError(`--source ${name}: put a branch, tag or commit after @`);
  return ref === undefined ? { name, repo } : { name, repo, ref };
}

/** Takes each --source out of the arguments and leaves the rest. */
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

/** Runs work with a new, empty folder to fetch sources into, and removes the folder after. */
export async function withStaging<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "hedge-sources-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Fetches each named source into the staging folder, never into the
 * shared source cache, and stops when any of them cannot be fetched or holds
 * no packs. A source without a ref follows the repository's default branch,
 * or keeps its ref when the profile already lists it with that repository.
 */
export async function stageSources(flags: SourceFlag[], current: SourceRef[], dir: string): Promise<StagedSources> {
  const wanted = await Promise.all(flags.map((flag) => wantedRef(flag, current, dir)));
  const failed = wanted.flatMap((item) => ("error" in item ? [item.error] : []));
  if (failed.length) throw new FlagError(`${failed.map(withoutStop).join("; ")}. Hedge changed nothing`);
  const refs = wanted.flatMap((item) => ("ref" in item ? [item.ref] : []));
  const fetched = await Promise.all(refs.map((ref) => fetchSource(ref, dir)));
  const problems = fetched.flatMap((source) => ("error" in source ? [`${source.ref.name}: ${source.error}`] : source.packs.length ? [] : [`${source.ref.name}: ${source.ref.repo} at ${source.ref.ref} holds no packs`]));
  if (problems.length) throw new FlagError(`${problems.map(withoutStop).join("; ")}. Hedge changed nothing`);
  return {
    wanted: refs,
    fetched: fetched.filter((source): source is AvailableSource => !("error" in source)),
    added: refs.filter((ref) => !current.some((saved) => saved.name === ref.name)).map((ref) => ref.name),
  };
}

async function wantedRef(flag: SourceFlag, current: SourceRef[], dir: string): Promise<{ ref: SourceRef } | { error: string }> {
  if (flag.ref !== undefined) return { ref: { name: flag.name, repo: flag.repo, ref: flag.ref } };
  const saved = current.find((ref) => ref.name === flag.name && ref.repo === flag.repo);
  if (saved) return { ref: saved };
  const found = await defaultBranch(flag.repo, dir);
  return "error" in found ? { error: `${flag.name}: ${found.error}` } : { ref: { name: flag.name, repo: flag.repo, ref: found.branch } };
}

/** The profile's sources with each wanted one in place of the source of the same name, or added after them. */
export function withWanted(sources: SourceRef[], wanted: SourceRef[]): SourceRef[] {
  return [...sources.map((source) => wanted.find((ref) => ref.name === source.name) ?? source), ...wanted.filter((ref) => !sources.some((source) => source.name === ref.name))];
}

/** The sources as the profile file lists them, before Hedge moves a retired default ref to the current one. */
export async function savedSources(profileDir: string): Promise<SourceRef[]> {
  const file = (await Bun.file(profileFile(profileDir)).json()) as { sources?: SourceRef[] };
  return file.sources ?? [];
}

/** The sources with each staged one in place of the source of the same name. */
export function withStaged(sources: FetchedSource[], staged: AvailableSource[]): FetchedSource[] {
  return [...sources.filter((source) => !staged.some((item) => item.ref.name === source.ref.name)), ...staged];
}

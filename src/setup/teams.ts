import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SourceRef } from "../pack/types.ts";
import { defaultSources, engineRepo } from "./defaults.ts";
import { FlagError } from "./flags.ts";

export type TeamEntry = { org: string; source: SourceRef; pending?: true };

const teamsPath = (home: string) => join(home, ".config", "hedge", "teams.json");

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function isEntry(value: unknown): value is TeamEntry {
  if (typeof value !== "object" || value === null) return false;
  const { org, source, pending } = value as Record<string, unknown>;
  if (!isText(org) || typeof source !== "object" || source === null || (pending !== undefined && pending !== true)) return false;
  const { name, repo, ref } = source as Record<string, unknown>;
  return isText(name) && isText(repo) && isText(ref);
}

export async function readTeams(home: string): Promise<TeamEntry[]> {
  const path = teamsPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${path} cannot be read (${(error as Error).message}). Fix it or delete it, then run hedge setup again.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not JSON (${(error as Error).message}). Fix it or delete it, then run hedge setup again.`);
  }
  if (!Array.isArray(parsed) || !parsed.every(isEntry)) throw new Error(`${path} must be a list of { "org", "source": { "name", "repo", "ref" } }. Fix it or delete it, then run hedge setup again.`);
  return parsed;
}

export async function saveTeams(home: string, teams: TeamEntry[]) {
  const path = teamsPath(home);
  await mkdir(dirname(path), { recursive: true });
  const staged = `${path}.${process.pid}.tmp`;
  await writeFile(staged, `${JSON.stringify(teams, null, 2)}\n`);
  await rename(staged, path);
}

const ownerName = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const repoName = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function teamFromFlag(value: string): TeamEntry {
  const [owner = "", repo = "", ...rest] = value.split("/");
  const refuse = (why: string): never => {
    throw new FlagError(`--team ${value}: ${why}`);
  };
  if (rest.length || !ownerName.test(owner) || !repoName.test(repo) || /^\.+$/.test(repo)) refuse("name a GitHub repo as <owner>/<repo>");
  const name = owner.toLowerCase();
  const taken = [{ name: "engine", repo: engineRepo }, ...defaultSources].find((source) => same(source.repo, value) || source.name === name);
  if (taken) refuse(`Hedge's own source ${taken.repo} takes that ${same(taken.repo, value) ? "repo" : "name"}`);
  return { org: owner, source: { name, repo: value, ref: "main" }, pending: true };
}

export const takenBy = (value: string, name: string, repo: string) => new FlagError(`--team ${value}: the source name ${name} is taken by ${repo}. Remove that source first, or use it.`);

export function withTeam(teams: TeamEntry[], value: string, saved: SourceRef[]): TeamEntry[] {
  const wanted = teamFromFlag(value);
  const held = [...teams.map((team) => team.source), ...saved].filter((source) => source.name === wanted.source.name);
  const other = held.find((source) => !same(source.repo, value));
  if (other) throw takenBy(value, wanted.source.name, other.repo);
  if (teams.some((team) => team.source.name === wanted.source.name)) return teams;
  return [...teams, held.length ? { org: wanted.org, source: held[0]! } : wanted];
}

export const sameSource = (a: SourceRef, b: SourceRef) => a.name === b.name && same(a.repo, b.repo);

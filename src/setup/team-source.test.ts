import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { sourceCache } from "./setup.ts";
import { profilePath } from "./profile.ts";
import { fakeMachine, githubRepo, hedgeSetup, pushedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const teamRef: SourceRef = { name: "acme", repo: "acme-corp/hedge-pack", ref: "main" };
const passed = ["--source", "acme=acme-corp/hedge-pack@main"];
const quiet = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"];
const makeItFirst = "hedge setup: Make your profile first with `hedge setup`, then run this command again.";
const ticked = "  ✓ The acme source brings the Acme pack, so it is ticked";

function teamSource(fetched: SourceRef[] = [], manifest: Record<string, unknown> = { name: "acme" }): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  const name = String(manifest.name);
  mkdirSync(join(dir, "packs", name), { recursive: true });
  writeFileSync(join(dir, "packs", name, "pack.json"), JSON.stringify({ schema: 1, summary: "Team rules.", ...manifest }));
  return async (ref) => (fetched.push(ref), { ref, dir, packs: await loadPacks(dir) });
}

function forgetMachine(home: string) {
  rmSync(join(home, ".config/hedge"), { recursive: true });
  rmSync(profilePath(home), { recursive: true });
}

describe("hedge setup --source on a machine with no profile", () => {
  test("stops before the install step, the GitHub sign-in or any fetch, and writes nothing on the machine or on GitHub", async () => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const box = fakeMachine(home, { github: 1 });
    const result = await hedgeSetup(home, [...quiet, ...passed], [], box, teamSource(fetched));
    expect([result.code, result.output.trim()]).toEqual([2, makeItFirst]);
    expect([box.calls, box.starts, box.runs, fetched]).toEqual([[], [], [], []]);
    expect([existsSync(join(home, ".config/hedge/machine.json")), existsSync(sourceCache(home)), existsSync(join(home, "github-remotes"))]).toEqual([false, false, false]);
  });

  test("on a new machine stops too while the profile is only in the account; a plain hedge setup takes it, and then the source goes in", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    forgetMachine(home);
    expect((await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).output.trim()).toBe(makeItFirst);
    const plain = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip"]);
    expect([plain.code, plain.output]).toEqual([0, expect.stringContaining("  ✓ Reusing your repo nora/nora-hedge")]);
    expect((await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
  });

  test("keeps a machine's earlier progress as it was", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--plan", "claude"], [], fakeMachine(home))).code).toBe(130);
    const before = readFileSync(join(home, ".config/hedge/machine.json"), "utf8");
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource())).code).toBe(2);
    expect(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).toBe(before);
  });
});

describe("hedge setup --source with a profile", () => {
  test("after a plain hedge setup, fetches the source, ticks its pack, and saves both in the profile", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(result.output).toContain(ticked);
    const saved = await pushedAnswers(home);
    expect([saved.sources.filter((ref: SourceRef) => ref.name === "acme"), saved.packs.includes("acme")]).toEqual([[teamRef], true]);
  });

  test("another ref replaces the source of that name, and its pack is listed once", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    expect((await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched.at(-1)).toEqual({ ...teamRef, ref: "v2" });
    const saved = await pushedAnswers(home);
    expect([saved.sources.filter((ref: SourceRef) => ref.name === "acme"), saved.packs.filter((name: string) => name === "acme")]).toEqual([[{ ...teamRef, ref: "v2" }], ["acme"]]);
  });

  test("a later run without --source takes --set and --workflows for the pack the source brought", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    const region = { key: "acme.region", question: "Which region?", type: "choice", default: "us", ask: "setup", choices: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }] };
    const fetch = teamSource([], { name: "acme", settings: [region], workflows: [{ id: "acme-reviews", name: "Reviews", sentence: "Pull requests get a team review.", default: true }] });
    expect((await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), fetch)).code).toBe(0);
    const result = await hedgeSetup(home, ["--non-interactive", "--set", "acme.region=eu", "--workflows", "acme-reviews=off"], [], fakeMachine(home), fetch);
    expect(result.code).toBe(0);
    expect((await pushedAnswers(home)).workflows?.["acme-reviews"]).toBe(false);
    expect((await pushedAnswers(home)).settings?.["acme.region"]).toBe("eu");
  });

  test.each([
    ["as passed", (repo: string) => repo],
    ["in capitals", (repo: string) => repo.toUpperCase()],
    ["in mixed case", (repo: string) => repo.replace("acme-corp", "Acme-Corp")],
  ])("stops on a source that cannot be fetched, pushes nothing, and names the source, never its repository, when Git prints it %s", async (_, cased) => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    const head = await spawnGit(githubRepo(home, "nora/nora-hedge"), "rev-parse", "main");
    const token = ["ghp", "z".repeat(30)].join("_");
    const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: `fatal: repository 'https://hedge:${token}@github.com/${cased(ref.repo)}.git/' not found` });
    const result = await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), unreachable);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("could not fetch the acme source: fatal: repository 'https://github.com/<acme source>.git/' not found. Check that this GitHub account can read the repository of --source acme, then run hedge setup again, or leave out --source acme.")]);
    expect(result.output.toLowerCase()).not.toContain("acme-corp/hedge-pack");
    expect(result.output).not.toContain(token);
    expect(await spawnGit(githubRepo(home, "nora/nora-hedge"), "rev-parse", "main")).toBe(head);
  });

  test("takes a checkout that stands in for the fetch as a failed fetch, and pushes nothing", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    const head = await spawnGit(githubRepo(home, "nora/nora-hedge"), "rev-parse", "main");
    const fresh = teamSource();
    const kept = async (ref: SourceRef): Promise<FetchedSource> => ({ ...(await fresh(ref)), stale: "could not reach GitHub; using main instead" });
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), kept);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("could not fetch the acme source: could not reach GitHub; using main instead.")]);
    expect(await spawnGit(githubRepo(home, "nora/nora-hedge"), "rev-parse", "main")).toBe(head);
  });

  test("keeps the source's repository and any password out of setup's log, its failure, and its timings", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    const token = ["ghp", "q".repeat(30)].join("_");
    const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: `fatal: repository 'https://hedge:${token}@github.com/${ref.repo}.git/' not found` });
    expect((await hedgeSetup(home, ["--non-interactive", "--source", "acme=acme-corp/secret-pack@main"], [], fakeMachine(home), unreachable)).code).toBe(1);
    expect((await hedgeSetup(home, ["--source", `acme=https://hedge:${token}@github.com/acme-corp/secret-pack@main`])).code).toBe(2);
    expect((await hedgeSetup(home, [`--source=acme=https://hedge:${token}@github.com/acme-corp/secret-pack@main`])).code).toBe(2);
    const logs = join(home, ".local/state/hedge/logs");
    const written = readdirSync(logs).map((file) => readFileSync(join(logs, file), "utf8")).join("\n");
    expect(written).toContain("could not fetch the acme source");
    expect(written).toContain("--source acme=<repository>");
    expect(written).toContain("--source=<repository>");
    expect(written).not.toContain("secret-pack");
    expect(written).not.toContain(token);
  });
});

describe("hedge setup --source parse", () => {
  const secret = ["ghp", "s".repeat(30)].join("_");
  test.each([
    ["acme", "hedge setup: --source takes name=owner/repo@ref"],
    ["=acme-corp/hedge-pack@main", "hedge setup: --source takes name=owner/repo@ref"],
    ["acme=@main", "hedge setup: --source takes name=owner/repo@ref"],
    ["acme=acme-corp/hedge-pack@", "hedge setup: --source takes name=owner/repo@ref"],
    ["acme=acme-corp/hedge-pack", "hedge setup: --source takes name=owner/repo@ref"],
    ["-acme=acme-corp/hedge-pack@main", "hedge setup: --source: name a source with lowercase words joined by dashes"],
    ["acme=-acme-corp/hedge-pack@main", "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    ["acme=acme-corp/hedge-pack@-main", "hedge setup: --source acme: name a branch, tag, or commit that does not start with - or ."],
    ["acme=acme-corp/hedge=pack@main", "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    ["acme=acme-corp/hedge@pack@main", "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    [`acme=https://hedge:${secret}@github.com/acme-corp/hedge-pack@main`, "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    [`https://hedge:${secret}@github.com/x=acme-corp/hedge-pack@main`, "hedge setup: --source: name a source with lowercase words joined by dashes"],
    ["acme=git@github.com:acme-corp/hedge-pack@main", "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    ["acme=acme-corp/hedge pack@main", "hedge setup: --source acme: name the GitHub repo as owner/repo"],
    [" acme=acme-corp/hedge-pack@main", "hedge setup: --source: name a source with lowercase words joined by dashes"],
    ["acme=acme-corp/hedge-pack@ma in", "hedge setup: --source acme: name a branch, tag, or commit that does not start with - or ."],
    ["engine=acme-corp/hedge-pack@main", "hedge setup: --source engine: Hedge keeps this name for its own source. Name the source another way."],
  ])("refuses %s before any fetch, and prints no secret", async (value, message) => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--source", value], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.trim()]).toEqual([2, message]);
    expect(result.output).not.toContain(secret);
    expect(fetched).toEqual([]);
  });

  test("names only the option of an unsupported --source= spelling, never its value", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [`--source=acme=https://hedge:${secret}@github.com/acme-corp/hedge-pack@main`]);
    expect([result.code, result.output.trim()]).toEqual([2, "hedge setup: unknown option --source"]);
  });

  test("takes one --source per run, with no --set or --workflows, and refuses a missing value", async () => {
    const home = temp.make("home-");
    const oneAtATime = "hedge setup: --source: pass one source per run";
    const alone = "hedge setup: --source takes no --set or --workflows. Add the source first, then run hedge setup with them.";
    expect((await hedgeSetup(home, [...passed, "--source", "acme=acme-corp/other@main"])).output.trim()).toBe(oneAtATime);
    expect((await hedgeSetup(home, [...passed, "--source", "beta=acme-corp/other@main"])).output.trim()).toBe(oneAtATime);
    expect((await hedgeSetup(home, [...passed, "--set", "acme.region=eu"])).output.trim()).toBe(alone);
    expect((await hedgeSetup(home, ["--workflows", "acme-reviews=off", ...passed])).output.trim()).toBe(alone);
    expect((await hedgeSetup(home, ["--source", "--plan", "claude"])).output.trim()).toBe("hedge setup: --source needs a value");
  });
});

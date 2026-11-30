import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers, savedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const teamRef: SourceRef = { name: "acme", repo: "acme-corp/hedge-pack", ref: "main" };
const passed = ["--source", "acme=acme-corp/hedge-pack@main"];
const quiet = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"];
const ignored = "  · Ignored --source acme: your profile already lists its sources. To add this source, put it under sources and its pack under packs in your profile's hedge.json, push that, then run hedge apply.";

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
  test("fetches the source after the GitHub sign-in, offers and ticks its pack, and saves the source in the new profile", async () => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", ""], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(result.output).toContain("  ✓ The acme source brings the Acme pack, so it is ticked");
    expect(result.output).toContain("  1) Everyday  Quality gates, Orchestration, Communication, Memory, Acme (default)");
    expect(savedAnswers(home).packs).toContain("acme");
    expect(savedAnswers(home).sources).toContainEqual(teamRef);
  });

  test("stops when a source cannot be fetched after the sign-in, and saves and pushes nothing", async () => {
    const home = temp.make("home-");
    const token = ["ghp", "z".repeat(30)].join("_");
    const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: `fatal: could not read from https://hedge:${token}@github.com/${ref.repo}.git` });
    const both = [...passed, "--source", "beta=acme-corp/beta-pack@main"];
    const fetchedFirst = teamSource();
    const result = await hedgeSetup(home, [...quiet, ...both], [], fakeMachine(home), async (ref) => (ref.name === "acme" ? fetchedFirst(ref) : unreachable(ref)));
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("could not fetch the beta source: fatal: could not read from https://github.com/<beta source>.git. Check that this GitHub account can read the repository of --source beta, then run hedge setup again, or leave out --source beta.")]);
    expect(result.output).not.toContain(token);
    expect(JSON.stringify(machineFile(home).setup)).not.toContain("acme-corp");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("takes a checkout that stands in for the fetch as a failed fetch, and saves nothing", async () => {
    const home = temp.make("home-");
    const fresh = teamSource();
    const kept = async (ref: SourceRef): Promise<FetchedSource> => ({ ...(await fresh(ref)), stale: "could not reach GitHub; using main instead" });
    const result = await hedgeSetup(home, [...quiet, "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), kept);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("could not fetch the acme source: could not reach GitHub; using main instead.")]);
    expect(JSON.stringify(machineFile(home).setup)).not.toContain("acme-corp");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("saves no --set answer of a run whose source cannot be fetched", async () => {
    const home = temp.make("home-");
    const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "offline" });
    const result = await hedgeSetup(home, [...quiet, "--set", "pull-requests.freeReviews=5", ...passed], [], fakeMachine(home), unreachable);
    expect(result.code).toBe(1);
    expect(machineFile(home).setup.draft?.settings?.["pull-requests.freeReviews"]).toBeUndefined();
  });

  test("keeps the source's repository and any password out of setup's log, its failure, and its timings", async () => {
    const home = temp.make("home-");
    const token = ["ghp", "q".repeat(30)].join("_");
    const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: `fatal: repository 'https://hedge:${token}@github.com/${ref.repo}.git/' not found` });
    expect((await hedgeSetup(home, [...quiet, "--source", "acme=acme-corp/secret-pack@main"], [], fakeMachine(home), unreachable)).code).toBe(1);
    expect((await hedgeSetup(home, ["--source", `acme=https://hedge:${token}@github.com/acme-corp/secret-pack@main`])).code).toBe(2);
    const logs = join(home, ".local/state/hedge/logs");
    const written = readdirSync(logs).map((file) => readFileSync(join(logs, file), "utf8")).join("\n");
    expect(written).toContain("could not fetch the acme source");
    expect(written).toContain("--source acme=<repository>");
    expect(written).not.toContain("secret-pack");
    expect(written).not.toContain(token);
  });

  test("a new --source on a rerun after the GitHub sign-in, with no profile yet, is fetched and saved", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--plan", "claude"], [], fakeMachine(home))).code).toBe(130);
    expect(machineFile(home).setup.done).toContain("github");
    const fetched: SourceRef[] = [];
    const rerun = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", ""], fakeMachine(home), teamSource(fetched));
    expect(rerun.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(rerun.output).toContain("  ✓ The acme source brings the Acme pack, so it is ticked");
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
  });

  test("a rerun of the same command after a stop behind the saved profile ignores the flag with the one line", async () => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const stopped = await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource(fetched), 0, "linux", () => {
      throw new Error("apply stopped");
    });
    expect(stopped.code).toBe(1);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
    const before = fetched.length;
    const rerun = await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource(fetched));
    expect([rerun.code, rerun.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(fetched.slice(before)).toEqual([teamRef]);
  });
});

describe("hedge setup --source with a profile", () => {
  test.each([
    ["the same source", "acme=acme-corp/hedge-pack@main"],
    ["another ref", "acme=acme-corp/hedge-pack@v2"],
    ["another repository", "acme=elsewhere/fork@dev"],
  ])("on this machine ignores %s with one line, fetches nothing from the flag, and leaves the profile's sources as they are", async (_, value) => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const before = (await pushedAnswers(home)).sources;
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--source", value], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.split("\n").filter((line) => line.includes("--source") || line.startsWith("hedge"))]).toEqual([0, [ignored]]);
    expect(fetched.filter((ref) => `${ref.name}=${ref.repo}@${ref.ref}` === value && value !== "acme=acme-corp/hedge-pack@main")).toEqual([]);
    expect((await pushedAnswers(home)).sources).toEqual(before);
  });

  test("only in the account ignores the flag with one line on a new machine, fetches nothing, and leaves the profile's sources as they are", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    forgetMachine(home);
    const before = (await pushedAnswers(home)).sources;
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=elsewhere/fork@dev"], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(fetched).toEqual([]);
    expect((await pushedAnswers(home)).sources).toEqual(before);
  });

  test("only in the org of the --source owner ignores the flag with one line on a new machine, and fetches nothing", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource([], { name: "acme", profileOrg: "acme-corp" }))).code).toBe(0);
    forgetMachine(home);
    const before = (await pushedAnswers(home, "acme-corp/nora-hedge")).sources;
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched, { name: "acme", profileOrg: "acme-corp" }));
    expect([result.code, result.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(fetched.filter((ref) => ref.ref === "v2")).toEqual([]);
    expect((await pushedAnswers(home, "acme-corp/nora-hedge")).sources).toEqual(before);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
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

  test("refuses a name given twice and a missing value", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...passed, "--source", "acme=acme-corp/other@main"])).output.trim()).toBe("hedge setup: --source acme: given twice");
    expect((await hedgeSetup(home, ["--source", "--plan", "claude"])).output.trim()).toBe("hedge setup: --source needs a value");
  });
});

describe("hedge setup --source when the profile step finds a profile the lookup missed", () => {
  const foundLate = (repo: string) => `hedge: ${repo} is your profile, but setup found it only after it fetched --source. It saved nothing there. Run hedge setup again: it uses ${repo} and ignores --source.`;

  async function stopsThenUses(home: string, repo: string, fetch: (ref: SourceRef) => Promise<FetchedSource>, head: string) {
    const args = [...quiet, "--source", "acme=acme-corp/hedge-pack@v2"];
    const stopped = await hedgeSetup(home, args, [], fakeMachine(home), fetch);
    expect([stopped.code, stopped.output]).toEqual([1, expect.stringContaining(foundLate(repo))]);
    expect(await spawnGit(githubRepo(home, repo), "rev-parse", "main")).toBe(head);
    expect(JSON.stringify(machineFile(home).setup.draft.sources ?? [])).not.toContain("acme-corp");
    const sources = (await pushedAnswers(home, repo)).sources;
    const rerun = await hedgeSetup(home, args, [], fakeMachine(home), teamSource([], { name: "acme", profileOrg: "other-org" }));
    expect([rerun.code, rerun.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(rerun.output).toContain(`  ✓ Reusing your repo ${repo}`);
    expect((await pushedAnswers(home, repo)).sources).toEqual(sources);
  }

  test("in the pack's profile org, another org than the source owner's", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", profileOrg: "other-org" };
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    forgetMachine(home);
    await stopsThenUses(home, "other-org/nora-hedge", teamSource([], manifest), await spawnGit(githubRepo(home, "other-org/nora-hedge"), "rev-parse", "main"));
  });

  test("made by another machine while this one fetched the source", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    forgetMachine(home);
    const aside = join(temp.make("aside-"), "repo.git");
    renameSync(githubRepo(home, "nora/nora-hedge"), aside);
    const fresh = teamSource();
    const racing = async (ref: SourceRef) => (existsSync(aside) && renameSync(aside, githubRepo(home, "nora/nora-hedge")), fresh(ref));
    await stopsThenUses(home, "nora/nora-hedge", racing, await spawnGit(aside, "rev-parse", "main"));
  });

  test("a legacy profile name in the source owner's org is found before any fetch", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", profileOrg: "acme-corp" };
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    forgetMachine(home);
    renameSync(githubRepo(home, "acme-corp/nora-hedge"), githubRepo(home, "acme-corp/fleet-profile-nora"));
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, [...quiet, "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched, manifest));
    expect([result.code, result.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(fetched.filter((ref) => ref.ref === "v2")).toEqual([]);
    expect(result.output).toContain("  ✓ Reusing your repo acme-corp/fleet-profile-nora");
  });

  test("your own account's profile wins over a profile name in the source owner's org", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, quiet)).code).toBe(0);
    forgetMachine(home);
    await spawnGit(home, "clone", "-q", "--bare", githubRepo(home, "nora/nora-hedge"), githubRepo(home, "acme-corp/nora-hedge"));
    const result = await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource());
    expect([result.code, result.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    expect(result.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
  });
});

describe("hedge setup --source after a stop, when a profile appears before the rerun", () => {
  const region = { key: "acme.region", question: "Which region?", type: "choice", default: "us", ask: "setup", choices: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }] };

  test("the rerun that finds another machine's profile puts nothing of the flag's source into it", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...passed, "--plan", "claude"], [], fakeMachine(home), teamSource())).code).toBe(130);
    expect(JSON.stringify(machineFile(home).setup.draft.sources)).toContain("acme-corp");
    const other = temp.make("home-");
    expect((await hedgeSetup(other, quiet)).code).toBe(0);
    cpSync(githubRepo(other, "nora/nora-hedge"), githubRepo(home, "nora/nora-hedge"), { recursive: true });
    const before = await pushedAnswers(home);
    const rerun = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", "", ""], fakeMachine(home), teamSource());
    expect([rerun.code, rerun.output.split("\n").filter((line) => line.includes("--source"))]).toEqual([0, [ignored]]);
    const after = await pushedAnswers(home);
    expect(after.sources).toEqual(before.sources);
    expect(after.packs).toEqual(before.packs);
  });

  test("the stop on a profile found late drops the dropped pack's settings too, so a plain rerun leaves the profile's settings as they are", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", profileOrg: "other-org", settings: [region] };
    expect((await hedgeSetup(home, [...quiet, ...passed], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    forgetMachine(home);
    const before = await pushedAnswers(home, "other-org/nora-hedge");
    const stopped = await hedgeSetup(home, [...quiet, "--set", "acme.region=eu", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource([], manifest));
    expect(stopped.code).toBe(1);
    const draft = machineFile(home).setup.draft;
    expect([draft.settings?.["acme.region"], (draft.packs ?? []).includes("acme")]).toEqual([undefined, false]);
    expect((await hedgeSetup(home, ["--non-interactive", "--devbox", "skip"], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    expect((await pushedAnswers(home, "other-org/nora-hedge")).settings?.["acme.region"]).toBe(before.settings?.["acme.region"]);
  });
});

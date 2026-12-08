import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { serveSource, type ServeOptions } from "../testing/served-source.ts";
import { appendApproval, appendRevoke, approvalLedgerPath, hubMirrorPath, type ApprovalInput, type LedgerOptions } from "./approval-ledger.ts";
import { gatedSource, pinnedTeamBranch, trustClassOf, vouchFor, type ExemptSources, type SourceGate } from "./source-gate.ts";
import { fetchDestination, normalizeRepoKey } from "./source-policy.ts";
import { materializeVerifiedSource, treeDigest, verifiedSourceDir } from "./source-stage.ts";
import { sourceCache } from "./sources.ts";
import type { AvailableSource, FetchedSource, SourceRef } from "./types.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoKey = "github:example/tools";
const defaultSha = "f".repeat(40);
const exempt: ExemptSources = {
  defaults: [{ name: "skills", repo: "example/skills", ref: defaultSha }],
  teams: [{ name: "team", repo: "Example/Team", ref: "main" }],
  profile: { repoKey: "github:me/profile", destination: "github:me/profile", branch: "main" },
};
const toolsPack = { "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team." }), "packs/tools/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot a note.\n---\nJot it.\n" };

const approval = (commitSha: string, overrides: Partial<ApprovalInput> = {}): ApprovalInput => ({
  repoKey,
  commitSha,
  auditDigest: `sha256:${"c".repeat(64)}`,
  capability: "content-only",
  verdict: "safe",
  approvedBy: "t3-card",
  threadId: "thread-1",
  messageId: "message-1",
  ...overrides,
});
const ledger: LedgerOptions = { sleep: async () => {} };

function setup(files: Record<string, string> = toolsPack, options: ServeOptions = {}) {
  const home = temp.make("home-");
  const served = serveSource(temp.make("served-"), files, options);
  const sha = (Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: served.work }).stdout.toString().trim());
  const gate: SourceGate = { home, exempt, fetch: true, env: served.env, tempRoot: temp.make("quarantine-") };
  const ref: SourceRef = { name: "tools", repo: served.url, ref: sha };
  return { home, served, sha, gate, ref, cache: sourceCache(home) };
}

const loaded = (source: FetchedSource): AvailableSource => {
  if ("error" in source) throw new Error(source.error);
  return source;
};

describe("trust classes", () => {
  test.each([
    ["the exact default commit", { name: "skills", repo: "https://github.com/Example/skills.git", ref: defaultSha.toUpperCase() }, "default"],
    ["another commit of a default repository", { name: "skills", repo: "example/skills", ref: "e".repeat(40) }, "third-party"],
    ["the profile's own branch", { name: "mine", repo: "git@github.com:me/profile.git", ref: "main" }, "profile"],
    ["the profile's branch, qualified", { name: "mine", repo: "me/profile", ref: "refs/heads/main" }, "profile"],
    ["another branch of the profile", { name: "mine", repo: "me/profile", ref: "next" }, "third-party"],
    ["a team branch", { name: "team", repo: "example/team", ref: "main" }, "team"],
    ["a team repository at a commit", { name: "team", repo: "example/team", ref: "a".repeat(40) }, "third-party"],
    ["a team repository under another name", { name: "other", repo: "example/team", ref: "main" }, "team"],
    ["any other repository", { name: "team", repo: "someone/team", ref: "main" }, "third-party"],
    ["a team key that Git reads as another host", { name: "team", repo: "github:example/team", ref: "main" }, "third-party"],
    ["a team repository with a trailing slash", { name: "team", repo: "example/team/", ref: "main" }, "third-party"],
    ["a team repository with spaces around it", { name: "team", repo: " example/team", ref: "main" }, "third-party"],
  ] as const)("%s", (_, ref, trustClass) => {
    expect(trustClassOf(ref, exempt)).toBe(trustClass);
  });

  test("a folder on this machine is the profile only under the exact path the profile was set up from", () => {
    const local: ExemptSources = { ...exempt, profile: { repoKey: "/srv/git/mine", destination: "/srv/git/mine", branch: "main" } };
    expect(trustClassOf({ name: "mine", repo: "/srv/git/mine", ref: "main" }, local)).toBe("profile");
    expect(trustClassOf({ name: "mine", repo: "/srv/git/mine.git", ref: "main" }, local)).toBe("third-party");
  });

  test("a repository on another host is the profile or a team only at the exact address Git fetches, never under a spelling main kept apart", () => {
    const hosted: ExemptSources = { ...exempt, teams: [{ name: "team", repo: "https://git.example/team/t", ref: "main" }, { name: "scp", repo: "git@git.example:team/s", ref: "main" }], profile: { repoKey: normalizeRepoKey("https://git.example/team/p"), destination: "https://git.example/team/p", branch: "main" } };
    expect(trustClassOf({ name: "mine", repo: "https://git.example/team/p", ref: "main" }, hosted)).toBe("profile");
    for (const repo of ["https://GIT.example/team/p", "https://git.example:443/team/p"]) expect(trustClassOf({ name: "mine", repo, ref: "main" }, hosted)).toBe("third-party");
    for (const repo of ["https://GIT.example/team/t", "https://git.example:443/team/t"]) expect(trustClassOf({ name: "team", repo, ref: "main" }, hosted)).toBe("third-party");
    expect(trustClassOf({ name: "scp", repo: "git@git.example:team/s", ref: "main" }, hosted)).toBe("team");
    expect(trustClassOf({ name: "scp", repo: "git@GIT.example:team/s", ref: "main" }, hosted)).toBe("third-party");
    expect(trustClassOf({ name: "mine", repo: "https://git.example/team/p.git", ref: "main" }, hosted)).toBe("third-party");
    expect(trustClassOf({ name: "team", repo: "https://git.example/team/t", ref: "main" }, hosted)).toBe("team");
    expect(trustClassOf({ name: "team", repo: "https://git.example/team/t.git", ref: "main" }, hosted)).toBe("third-party");
    expect(pinnedTeamBranch({ name: "team", repo: "https://git.example/team/t.git", ref: "a".repeat(40) }, hosted)).toBeUndefined();
    expect(trustClassOf({ name: "mine", repo: "https://git.example/team/p", ref: "main" }, { ...hosted, profile: { repoKey: "https://git.example/team/p", branch: "main" } })).toBe("third-party");
  });
});

describe("a third-party source", () => {
  test("is held, not fetched, until someone approves its commit", async () => {
    const { gate, ref, cache, sha } = setup();
    const held = await gatedSource(ref, cache, gate);
    expect(held).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("nobody approved") });
    expect(existsSync(verifiedSourceDir(cache, repoKey, sha))).toBe(false);
  });

  test("is held when it follows a branch", async () => {
    const { gate, ref, cache } = setup();
    expect(await gatedSource({ ...ref, ref: "main" }, cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("needs a full commit SHA") });
  });

  test("says why it is held on one line, whatever its ref holds", async () => {
    const { gate, ref, cache } = setup();
    for (const odd of ["main\n  private-name", "main\u2028private-name", "main\r\n\u2029private-name"]) {
      expect(await gatedSource({ ...ref, ref: odd }, cache, gate)).toEqual({ ref: { ...ref, ref: odd }, gated: { repoKey }, error: `Hedge holds tools: ${ref.repo} is not one of your default, team, or profile sources, so it needs a full commit SHA, not main private-name. Pin it to a commit, then approve it` });
    }
  });

  test("loads from its verified copy once approved, and keeps loading offline", async () => {
    const { home, gate, ref, cache, sha, served } = setup();
    await appendApproval(home, approval(sha), 0, ledger);
    const first = loaded(await gatedSource(ref, cache, gate));
    expect(first.dir).toBe(verifiedSourceDir(cache, repoKey, sha));
    expect(first.packs.map((pack) => pack.manifest.name)).toEqual(["tools"]);
    expect(first.origin).toEqual({ trustClass: "third-party", repoKey, commitSha: sha });
    rmSync(served.work, { recursive: true });
    const offline = loaded(await gatedSource(ref, cache, { ...gate, fetch: false }));
    expect(offline.dir).toBe(first.dir);
  });

  test("is held when its verified copy changed, and Hedge never loads the changed files", async () => {
    const { home, gate, ref, cache, sha } = setup();
    await appendApproval(home, approval(sha), 0, ledger);
    const first = loaded(await gatedSource(ref, cache, gate));
    writeFileSync(join(first.dir, "packs/tools/pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "Changed after approval." }));
    expect(await gatedSource(ref, cache, { ...gate, fetch: false })).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("differs from the commit") });
    expect(await gatedSource(ref, cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("Hedge loads none of it and leaves the copy for you to inspect") });
    expect(existsSync(first.dir)).toBe(true);
    rmSync(first.dir, { recursive: true });
    rmSync(`${first.dir}.manifest.json`);
    expect(loaded(await gatedSource(ref, cache, gate)).dir).toBe(first.dir);
  });

  test("loads a bound approval only from a copy that holds exactly its files, and holds an older whole copy or a commit whose files differ", async () => {
    const skill = "---\nname: jot\ndescription: Jot a note.\n---\nJot it.\n";
    const files = { "skills/jot/SKILL.md": skill, "README.md": "# Tools\n", "setup.md": "Run this.\n" };
    const entry = (path: string) => ({ path, mode: "100644" as const, bytes: new TextEncoder().encode(files[path as keyof typeof files]) });
    const scoped = [entry("skills/jot/SKILL.md")];
    const vouch = (box: ReturnType<typeof setup>) => vouchFor(box.cache, box.gate, [])({ trustClass: "third-party", repoKey, commitSha: box.sha });

    const fresh = setup(files);
    await appendApproval(fresh.home, approval(fresh.sha, { treeDigest: treeDigest(scoped) }), 0, ledger);
    const dir = loaded(await gatedSource(fresh.ref, fresh.cache, fresh.gate)).dir;
    expect(readdirSync(dir)).toEqual(["skills"]);
    expect(loaded(await gatedSource(fresh.ref, fresh.cache, { ...fresh.gate, fetch: false })).dir).toBe(dir);
    expect(await vouch(fresh)).toEqual({ ok: true, dir });

    const older = setup(files);
    await materializeVerifiedSource(older.home, older.cache, repoKey, older.sha, Object.keys(files).map(entry));
    await appendApproval(older.home, approval(older.sha, { treeDigest: treeDigest(scoped) }), 0, ledger);
    expect(await gatedSource(older.ref, older.cache, older.gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("holds other files than the ones that were approved") });
    expect(await vouch(older)).toMatchObject({ ok: false, reason: expect.stringContaining("holds other files than the ones that were approved") });
    expect(readdirSync(verifiedSourceDir(older.cache, repoKey, older.sha)).sort()).toEqual(["README.md", "setup.md", "skills"]);

    const other = setup(files);
    await appendApproval(other.home, approval(other.sha, { treeDigest: treeDigest([...scoped, entry("README.md")]) }), 0, ledger);
    expect(await gatedSource(other.ref, other.cache, other.gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("differ from the ones that were approved") });
    expect(existsSync(verifiedSourceDir(other.cache, repoKey, other.sha))).toBe(false);
  });

  test("judges a copy under an approval without files by all its files, so an older copy with a root script keeps loading", async () => {
    const skill = "---\nname: jot\ndescription: Jot a note.\n---\nJot it.\n";
    const box = setup({ "skills/jot/SKILL.md": skill, "scripts/run.sh": "echo run\n" }, { executable: ["scripts/run.sh"] });
    const whole = [{ path: "skills/jot/SKILL.md", mode: "100644" as const, bytes: new TextEncoder().encode(skill) }, { path: "scripts/run.sh", mode: "100755" as const, bytes: new TextEncoder().encode("echo run\n") }];
    await materializeVerifiedSource(box.home, box.cache, repoKey, box.sha, whole);
    await appendApproval(box.home, approval(box.sha, { capability: "executable" }), 0, ledger);
    const dir = loaded(await gatedSource(box.ref, box.cache, { ...box.gate, fetch: false })).dir;
    expect(await vouchFor(box.cache, box.gate, [])({ trustClass: "third-party", repoKey, commitSha: box.sha })).toEqual({ ok: true, dir });
  });

  test("is held once revoked", async () => {
    const { home, gate, ref, cache, sha } = setup();
    await appendApproval(home, approval(sha), 0, ledger);
    loaded(await gatedSource(ref, cache, gate));
    await appendRevoke(home, repoKey, ledger);
    expect(await gatedSource(ref, cache, gate)).toMatchObject({ gated: { repoKey } });
  });

  test("is held when its files ask for more than its approval, and no undo runs from the copy it fetched", async () => {
    const { home, gate, ref, cache, sha } = setup({ ...toolsPack, "packs/tools/commands/jot.ts": "console.log('jot');\n" });
    await appendApproval(home, approval(sha), 0, ledger);
    expect(await gatedSource(ref, cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("approved as content-only, but its files are executable") });
    expect(existsSync(verifiedSourceDir(cache, repoKey, sha))).toBe(true);
    expect(await vouchFor(cache, gate, [])({ trustClass: "third-party", repoKey, commitSha: sha })).toMatchObject({ ok: false, reason: expect.stringContaining("approved as content-only, but its files are executable") });
  });

  test("runs no pack.ts, even an approved one", async () => {
    const sentinel = join(temp.make("sentinel-"), "ran");
    const { home, gate, ref, cache, sha } = setup({ "packs/tools/pack.ts": `await Bun.write(${JSON.stringify(sentinel)}, "ran");\nexport default { schema: 1, name: "tools", summary: "Tools." };\n` });
    await appendApproval(home, approval(sha, { capability: "executable" }), 0, ledger);
    expect(await gatedSource(ref, cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("third-party packs use pack.json only") });
    expect(existsSync(sentinel)).toBe(false);
  });

  test("an approved commit that cannot be fetched is an outage, not a hold", async () => {
    const { home, gate, ref, cache, sha } = setup();
    await appendApproval(home, approval(sha), 0, ledger);
    const down = await gatedSource(ref, cache, { ...gate, env: { ...gate.env, GIT_SSH_COMMAND: "false" } });
    expect(down).toMatchObject({ error: expect.stringContaining("could not fetch") });
    expect(down).not.toHaveProperty("gated");
  });

  test("an approved commit with no verified copy is held without a fetch", async () => {
    const { home, gate, ref, cache, sha } = setup();
    await appendApproval(home, approval(sha), 0, ledger);
    expect(await gatedSource(ref, cache, { ...gate, fetch: false })).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("is missing") });
  });

  test("a corrupt approvals ledger holds the source", async () => {
    const { home, gate, ref, cache } = setup();
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/approved-sources.jsonl"), "not json\n");
    expect(await gatedSource(ref, cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("loads none of it") });
  });
});

describe("an exempt source", () => {
  async function profileRepo() {
    const repo = temp.make("profile-");
    await spawnGit(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, "packs", "mine"), { recursive: true });
    writeFileSync(join(repo, "packs", "mine", "pack.json"), JSON.stringify({ schema: 1, name: "mine", summary: "My rules." }));
    await spawnGit(repo, "add", ".");
    await spawnGit(repo, "commit", "-q", "-m", "v1");
    return { repo, commit: await spawnGit(repo, "rev-parse", "HEAD") };
  }

  test("fetches the qualified branch, records it, and names its commit", async () => {
    const { repo, commit } = await profileRepo();
    const home = temp.make("home-");
    const cache = sourceCache(home);
    const gate: SourceGate = { home, fetch: true, exempt: { ...exempt, profile: { repoKey: normalizeRepoKey(repo), destination: fetchDestination(repo), branch: "main" } } };
    const ref = { name: "mine", repo, ref: "main" };
    const source = loaded(await gatedSource(ref, cache, gate));
    expect(source.ref).toEqual(ref);
    expect(source.origin).toEqual({ trustClass: "profile", repoKey: normalizeRepoKey(repo), commitSha: commit });
    expect(JSON.parse(readFileSync(join(cache, "mine", ".git", "hedge-source.json"), "utf8"))).toMatchObject({ ref: "refs/heads/main", fetchedRef: "refs/heads/main", commit });
    expect(loaded(await gatedSource(ref, cache, { ...gate, fetch: false })).origin?.commitSha).toBe(commit);
  });

  test("vouches for a step of a loaded exempt repository, and for an approved third-party commit with its verified copy", async () => {
    const { home, gate, ref, cache, sha } = setup();
    const vouch = () => vouchFor(cache, gate, [{ trustClass: "team", repoKey: "github:example/team", commitSha: "a".repeat(40) }]);
    expect(await vouch()({ trustClass: "team", repoKey: "github:example/team", commitSha: "b".repeat(40) })).toEqual({ ok: true });
    expect(await vouch()({ trustClass: "profile", repoKey: "github:me/profile", commitSha: "" })).toMatchObject({ ok: false });
    expect(await vouch()({ trustClass: "third-party", repoKey, commitSha: sha })).toMatchObject({ ok: false, reason: expect.stringContaining("nobody approved") });
    await appendApproval(home, approval(sha), 0, ledger);
    expect(await vouch()({ trustClass: "third-party", repoKey, commitSha: sha })).toMatchObject({ ok: false, reason: expect.stringContaining("is missing") });
    loaded(await gatedSource(ref, cache, gate));
    expect(await vouch()({ trustClass: "third-party", repoKey, commitSha: sha })).toEqual({ ok: true, dir: verifiedSourceDir(cache, repoKey, sha) });
  });

  test("asks the hub once for all the sources an apply checks at the same time", async () => {
    const { gate, ref, cache, sha } = setup();
    const hubHome = temp.make("hub-");
    await appendApproval(hubHome, approval(sha), 0, ledger);
    const approved = readFileSync(join(hubHome, approvalLedgerPath), "utf8");
    let asked = 0;
    const once = { ...gate, hub: { host: "hub.example", run: async () => (asked++, { code: 0, stdout: approved, stderr: "" }) } };

    const loads = await Promise.all([gatedSource(ref, cache, once), gatedSource({ ...ref, name: "tools-again" }, cache, once)]);

    expect(loads.map((source) => "error" in source)).toEqual([false, false]);
    expect(asked).toBe(1);
  });

  test("asks the hub, not this machine's copy of its approvals, before it vouches for an undo while it can fetch", async () => {
    const { home, gate, ref, cache, sha } = setup();
    const hubHome = temp.make("hub-");
    await appendApproval(hubHome, approval(sha), 0, ledger);
    const approved = readFileSync(join(hubHome, approvalLedgerPath), "utf8");
    await appendRevoke(hubHome, repoKey, ledger);
    const revoked = readFileSync(join(hubHome, approvalLedgerPath), "utf8");
    loaded(await gatedSource(ref, cache, { ...gate, hub: { host: "hub.example", run: async () => ({ code: 0, stdout: approved, stderr: "" }) } }));
    const hub = { host: "hub.example", run: async () => ({ code: 0, stdout: revoked, stderr: "" }) };
    const origin = { trustClass: "third-party" as const, repoKey, commitSha: sha };

    expect(await vouchFor(cache, { ...gate, fetch: false, hub }, [])(origin)).toEqual({ ok: true, dir: verifiedSourceDir(cache, repoKey, sha) });
    expect(await vouchFor(cache, { ...gate, hub }, [])(origin)).toMatchObject({ ok: false, reason: expect.stringContaining("nobody approved") });
  });
});

describe("a team source pinned to a commit", () => {
  const teamPack = { "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", audience: "posthog" }) };
  const teams: ExemptSources = { ...exempt, teams: [{ name: "posthog", repo: "Example/Tools", ref: "main" }] };
  const saved = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT, PATH: process.env.PATH };
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function team() {
    const home = temp.make("home-");
    const served = serveSource(temp.make("served-"), teamPack);
    Object.assign(process.env, { GIT_SSH_COMMAND: served.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: served.env.GIT_SSH_VARIANT });
    const bare = join(dirname(served.work), "github.com", "git", "example/tools.git");
    git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    const commit = (message: string, target: string, files: Record<string, string> = {}) => {
      for (const [path, content] of Object.entries({ ...files, "note.md": `${message}\n` })) {
        mkdirSync(dirname(join(served.work, path)), { recursive: true });
        writeFileSync(join(served.work, path), content);
      }
      git(served.work, "add", "-A");
      git(served.work, "commit", "-q", "-m", message);
      git(served.work, "push", "-q", bare, `HEAD:${target}`);
      return git(served.work, "rev-parse", "HEAD");
    };
    const gate: SourceGate = { home, exempt: teams, fetch: true, env: served.env, tempRoot: temp.make("quarantine-") };
    const pinned = (sha: string): SourceRef => ({ name: "posthog", repo: served.url, ref: sha });
    return { served, gate, commit, pinned, cache: sourceCache(home), first: git(served.work, "rev-parse", "HEAD") };
  }

  test("loads as a team source when its commit is on the team's branch, also an older commit and offline", async () => {
    const { served, gate, commit, pinned, cache, first } = team();
    commit("second", "refs/heads/main");
    const source = loaded(await gatedSource(pinned(first), cache, gate));
    expect(source.origin).toEqual({ trustClass: "team", repoKey: "github:example/tools", commitSha: first });
    expect(source.packs.map((pack) => pack.manifest.audience)).toEqual(["posthog"]);
    rmSync(dirname(served.work), { recursive: true });
    expect(loaded(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).origin?.trustClass).toBe("team");
  });

  test("loads a commit in capitals as the same team commit", async () => {
    const { gate, pinned, cache, first } = team();
    expect(loaded(await gatedSource(pinned(first.toUpperCase()), cache, gate)).origin).toEqual({ trustClass: "team", repoKey: "github:example/tools", commitSha: first });
  });

  test.each([
    ["a commit the remote serves only as a fork's pull request", "refs/pull/1/head"],
    ["a commit on another branch", "refs/heads/next"],
  ])("holds %s as a third-party source", async (_, target) => {
    const { gate, commit, pinned, cache } = team();
    const outside = commit("outside", target);
    const held = await gatedSource(pinned(outside), cache, gate);
    expect(held).toMatchObject({ gated: { repoKey: "github:example/tools" }, error: expect.stringMatching(new RegExp(`^Hedge holds posthog: ${outside.slice(0, 12)} is not on main of .*Pin a commit on main$`)) });
  });

  test("holds an approved commit with a verified copy that is not on the team's branch, and loads nothing of it offline or in an outage", async () => {
    const { gate, commit, pinned, cache } = team();
    const outside = commit("outside", "refs/heads/next", toolsPack);
    await appendApproval(gate.home, approval(outside), 0, ledger);
    expect(loaded(await gatedSource(pinned(outside), cache, { ...gate, exempt })).origin?.trustClass).toBe("third-party");
    expect(await gatedSource(pinned(outside), cache, gate)).toMatchObject({ gated: { repoKey }, error: expect.stringContaining("is not on main of") });
    expect(await gatedSource(pinned(outside), cache, { ...gate, fetch: false })).toEqual({ ref: pinned(outside), error: expect.stringContaining("run hedge apply") });
    process.env.GIT_SSH_COMMAND = "false";
    expect(await gatedSource(pinned(outside), cache, gate)).toEqual({ ref: pinned(outside), error: expect.stringContaining("so Hedge cannot check that") });
  });

  test.each(["merge-base", "cat-file"])("loads nothing and holds nothing when git %s fails for another reason than its answer", async (failing) => {
    const { gate, pinned, cache, first } = team();
    loaded(await gatedSource(pinned(first), cache, gate));
    const bin = temp.make("bin-");
    writeFileSync(join(bin, "git"), `#!/bin/sh\nfor arg; do [ "$arg" = ${failing} ] && { echo "fatal: ${failing} broke" >&2; exit 128; }; done\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const unchecked = { ref: pinned(first), error: expect.stringContaining(`could not check ${first.slice(0, 12)} against its history of main`) };
    expect(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).toEqual(unchecked);
    expect(await gatedSource(pinned(first), cache, gate)).toEqual(unchecked);
  });

  test("holds nothing when its saved branch history misses a commit between the pin and the tip, even with a revoke on record", async () => {
    const { gate, commit, pinned, cache, first } = team();
    const middle = commit("middle", "refs/heads/main");
    commit("last", "refs/heads/main");
    loaded(await gatedSource(pinned(first), cache, gate));
    const histories = join(cache, ".branches");
    for (const history of readdirSync(histories).filter((name) => !name.endsWith(".lock"))) rmSync(join(histories, history, "objects", middle.slice(0, 2), middle.slice(2)));
    const unreadable = { ref: pinned(first), error: expect.stringMatching(/could not (read|check \w+ against) its history of main/) };
    expect(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).toEqual({ ref: pinned(first), error: expect.any(String) });
    await appendRevoke(gate.home, repoKey, ledger);
    expect(await gatedSource(pinned(first), cache, gate)).toEqual(unreadable);
  });

  test("holds a short commit SHA of a team repository as a third-party source", async () => {
    const { gate, pinned, cache, first } = team();
    expect(await gatedSource(pinned(first.slice(0, 12)), cache, gate)).toMatchObject({ gated: { repoKey: "github:example/tools" }, error: expect.stringContaining("needs a full commit SHA") });
  });

  test("holds its commit once the team's branch is forced away from it, and offline loads nothing and holds nothing", async () => {
    const { served, gate, pinned, cache, first } = team();
    loaded(await gatedSource(pinned(first), cache, gate));
    git(served.work, "checkout", "-q", "--orphan", "rewritten");
    writeFileSync(join(served.work, "note.md"), "rewritten\n");
    git(served.work, "add", "-A");
    git(served.work, "commit", "-q", "-m", "rewritten");
    git(served.work, "push", "-q", "--force", join(dirname(served.work), "github.com", "git", "example/tools.git"), "HEAD:refs/heads/main");
    const held = { gated: { repoKey: "github:example/tools" }, error: expect.stringContaining(`${first.slice(0, 12)} is not on main of`) };
    expect(await gatedSource(pinned(first), cache, gate)).toMatchObject(held);
    expect(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).toEqual({ ref: pinned(first), error: expect.stringContaining("run hedge apply") });
  });

  test("offline loads nothing and holds nothing for a newer commit on the team's branch that it has not fetched", async () => {
    const { gate, commit, pinned, cache, first } = team();
    loaded(await gatedSource(pinned(first), cache, gate));
    const newer = commit("newer", "refs/heads/main");
    expect(await gatedSource(pinned(newer), cache, { ...gate, fetch: false })).toEqual({ ref: pinned(newer), error: expect.stringContaining("run hedge apply") });
    expect(loaded(await gatedSource(pinned(newer), cache, gate)).origin?.trustClass).toBe("team");
  });

  test.each([
    ["deleted", (bare: string) => git(bare, "update-ref", "-d", "refs/heads/main")],
    ["renamed to a name that ends in its own", (bare: string) => (git(bare, "update-ref", "refs/heads/archive/refs/heads/main", "refs/heads/main"), git(bare, "update-ref", "-d", "refs/heads/main"))],
  ])("loads nothing online once the team's branch is %s", async (_, change) => {
    const { served, gate, pinned, cache, first } = team();
    loaded(await gatedSource(pinned(first), cache, gate));
    change(join(dirname(served.work), "github.com", "git", "example/tools.git"));
    expect(await gatedSource(pinned(first), cache, gate)).toEqual({ ref: pinned(first), error: expect.stringContaining("could not fetch main of git@github.com:example/tools.git") });
  });

  test("loads nothing and holds nothing while it cannot fetch the team's branch, even with a revoke on record, and offline keeps the branch it saw last", async () => {
    const { gate, pinned, cache, first } = team();
    const working = process.env.GIT_SSH_COMMAND;
    const unchecked = { ref: pinned(first), error: expect.stringContaining("so Hedge cannot check that") };
    expect(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).toEqual({ ref: pinned(first), error: expect.stringContaining("run hedge apply") });
    process.env.GIT_SSH_COMMAND = "false";
    expect(await gatedSource(pinned(first), cache, gate)).toEqual(unchecked);
    process.env.GIT_SSH_COMMAND = working;
    loaded(await gatedSource(pinned(first), cache, gate));
    await appendRevoke(gate.home, repoKey, ledger);
    process.env.GIT_SSH_COMMAND = "false";
    expect(await gatedSource(pinned(first), cache, gate)).toEqual(unchecked);
    expect(loaded(await gatedSource(pinned(first), cache, { ...gate, fetch: false })).origin?.trustClass).toBe("team");
  });
});

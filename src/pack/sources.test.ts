import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isolateGit, servedOnlyThroughWrapper, spawnGit, tempDirs } from "../testing/git.ts";
import { cachedSource, fetchSource, followsBranch } from "./sources.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

async function packRepo(summary: string) {
  const dir = temp.make("pack-repo-");
  await spawnGit(dir, "init", "-q", "-b", "main");
  writePack(dir, summary);
  await spawnGit(dir, "add", ".");
  await spawnGit(dir, "commit", "-q", "-m", "v1");
  await spawnGit(dir, "tag", "v1");
  return dir;
}

function writePack(dir: string, summary: string) {
  mkdirSync(join(dir, "packs", "team"), { recursive: true });
  writeFileSync(join(dir, "packs", "team", "pack.json"), JSON.stringify({ schema: 1, name: "team", summary }));
}

async function tsRepo(files: Record<string, string>) {
  const dir = temp.make("pack-repo-");
  await spawnGit(dir, "init", "-q", "-b", "main");
  await commitTag(dir, "v1", files);
  return dir;
}

async function commitTag(dir: string, tag: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  await spawnGit(dir, "add", ".");
  await spawnGit(dir, "commit", "-q", "-m", tag);
  await spawnGit(dir, "tag", tag);
}

describe("fetchSource", () => {
  test("checks a source out at its pinned ref", async () => {
    const repo = await packRepo("Team rules v1.");
    writePack(repo, "Team rules v2.");
    await spawnGit(repo, "commit", "-q", "-am", "v2");
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
    if ("error" in fetched) throw new Error(fetched.error);
    expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    expect(fetched.stale).toBeUndefined();
  });

  test.each([
    ["the SSH command the machine sets, such as the gitssh wrapper of a Coder devbox", "inherited"],
    ["the SSH command the machine's Git config sets, as Hedge sets it for cron on a Coder devbox", "git-config"],
  ] as const)("fetches a source through %s", async (_, route) => {
    const served = await servedOnlyThroughWrapper(await packRepo("Team rules v1."), temp.make("ssh-"), route);
    try {
      const fetched = await fetchSource({ name: "team", repo: served.url, ref: "v1" }, temp.make("cache-"));
      if ("error" in fetched) throw new Error(fetched.error);
      expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    } finally {
      served.restore();
    }
  });

  test("fetches a source through the SSH command the machine's Git config sets when the environment holds an empty SSH command", async () => {
    const served = await servedOnlyThroughWrapper(await packRepo("Team rules v1."), temp.make("ssh-"), "git-config");
    try {
      process.env.GIT_SSH_COMMAND = "";
      const fetched = await fetchSource({ name: "team", repo: served.url, ref: "v1" }, temp.make("cache-"));
      if ("error" in fetched) throw new Error(fetched.error);
      expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    } finally {
      served.restore();
    }
  });

  test("refuses the host key question of a real OpenSSH through the askpass when the machine sets no SSH command, without waiting for input", async () => {
    const served = await servedOnlyThroughWrapper(await packRepo("Team rules v1."), temp.make("ssh-"), "none");
    try {
      expect(await fetchSource({ name: "team", repo: served.url, ref: "v1" }, temp.make("cache-"))).toMatchObject({ error: expect.stringContaining("could not fetch v1") });
      expect(served.askpassPrompts()).toContain("The authenticity of host 'github.com");
    } finally {
      served.restore();
    }
  });

  test("keeps the last fetched packs of the same branch when the source is unreachable", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    rmSync(repo, { recursive: true, force: true });
    const fetched = await fetchSource(main, cache);
    if ("error" in fetched) throw new Error(fetched.error);
    expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    expect(fetched.stale).toContain("could not fetch main from");
  });

  test("never falls back to the checkout of another ref", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    await fetchSource({ name: "team", repo, ref: "v1" }, cache);
    rmSync(repo, { recursive: true, force: true });
    const fetched = await fetchSource({ name: "team", repo, ref: "v2" }, cache);
    expect(fetched).toMatchObject({ error: expect.stringContaining("could not fetch v2") });
  });

  test("never falls back to a legacy receipt that does not name the branch it fetched", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    const commit = (await spawnGit(repo, "rev-parse", "HEAD")).trim();
    writeFileSync(join(cache, "team", ".git", "hedge-source.json"), JSON.stringify({ repo, ref: "refs/heads/main", commit }) + "\n");
    rmSync(repo, { recursive: true, force: true });
    expect(await fetchSource(main, cache)).toMatchObject({ error: expect.stringContaining("could not fetch main from") });
    expect(await cachedSource(main, cache)).toMatchObject({ error: expect.stringContaining("the cached checkout is not main") });
  });

  test("takes a cached checkout only when its receipt names the exact address asked for", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    const receiptPath = join(cache, "team", ".git", "hedge-source.json");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    const named = { ...main, repo: "https://host.example/team/p.git" };
    for (const other of [`${named.repo}#x`, "https://host.example:443/team/p.git", "https://HOST.example/team/p.git", "https://host.example/team/p"]) {
      writeFileSync(receiptPath, JSON.stringify({ ...receipt, repo: other }) + "\n");
      expect(await cachedSource(named, cache)).toMatchObject({ error: expect.any(String) });
    }
    writeFileSync(receiptPath, JSON.stringify(receipt) + "\n");
    expect(await cachedSource(named, cache)).toMatchObject({ error: expect.any(String) });
    expect(await cachedSource(main, cache)).toMatchObject({ dir: join(cache, "team"), packs: [expect.objectContaining({ manifest: expect.objectContaining({ name: "team", summary: "Team rules v1." }) })] });
  });

  test("writes the branch it fetched into the receipt", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    await fetchSource({ name: "team", repo, ref: "refs/heads/main" }, cache);
    const receipt = JSON.parse(readFileSync(join(cache, "team", ".git", "hedge-source.json"), "utf8"));
    expect(receipt).toMatchObject({ ref: "refs/heads/main", fetchedRef: "refs/heads/main" });
    await fetchSource({ name: "team", repo, ref: "main" }, cache);
    expect(JSON.parse(readFileSync(join(cache, "team", ".git", "hedge-source.json"), "utf8")).fetchedRef).toBeUndefined();
  });

  for (const [kind, change] of [
    ["an edited file", (dir: string) => writeFileSync(join(dir, "packs", "team", "pack.json"), JSON.stringify({ schema: 1, name: "team", summary: "Edited." }))],
    ["an untracked file", (dir: string) => writeFileSync(join(dir, "packs", "team", "extra.md"), "extra\n")],
    ["an ignored file", (dir: string) => (writeFileSync(join(dir, ".git", "info", "exclude"), "*.local\n"), writeFileSync(join(dir, "packs", "team", "notes.local"), "x\n"))],
    ["a changed file mode", (dir: string) => chmodSync(join(dir, "packs", "team", "pack.json"), 0o755)],
  ] as const) {
    test(`refuses to load a checkout with ${kind}`, async () => {
      const repo = await packRepo("Team rules v1.");
      const cache = temp.make("cache-");
      const main = { name: "team", repo, ref: "refs/heads/main" };
      await fetchSource(main, cache);
      change(join(cache, "team"));
      const fetched = await fetchSource(main, cache);
      expect(fetched).toMatchObject({ error: expect.stringContaining("Hedge loads no pack source with local changes") });
      expect(await cachedSource(main, cache)).toMatchObject({ error: expect.stringContaining("Hedge loads no pack source with local changes") });
    });
  }

  test("reports an error for an unreachable source never fetched before", async () => {
    const fetched = await fetchSource({ name: "team", repo: join(temp.make(), "missing"), ref: "v1" }, temp.make("cache-"));
    expect(fetched).toMatchObject({ error: expect.stringContaining("could not fetch v1") });
  });

  test("rejects a source name that leaves the cache", async () => {
    const root = temp.make("root-");
    const victim = join(root, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "work.txt"), "unsaved\n");
    const fetched = await fetchSource({ name: "../victim", repo: await packRepo("Team rules v1."), ref: "v1" }, join(root, "cache"));
    expect(fetched).toMatchObject({ error: expect.stringContaining("must be lowercase words") });
    expect(existsSync(join(victim, "work.txt"))).toBe(true);
    expect(existsSync(join(victim, ".git"))).toBe(false);
  });

  test("keeps the last good packs when the branch moves to a commit that does not load", async () => {
    const repo = await packRepo("Team rules v1.");
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    writeFileSync(join(repo, "packs", "team", "pack.json"), JSON.stringify({ schema: 2, name: "team", summary: "Broken." }));
    await spawnGit(repo, "commit", "-q", "-am", "v2");
    for (const _ of [1, 2]) {
      const fetched = await fetchSource(main, cache);
      if ("error" in fetched) throw new Error(fetched.error);
      expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
      expect(fetched.stale).toContain("does not load");
    }
  });

  test("keeps the last good pack.ts and the files it imports when the branch moves to a commit that does not load", async () => {
    const repo = temp.make("pack-repo-");
    await spawnGit(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, "packs", "team"), { recursive: true });
    writeFileSync(join(repo, "packs", "team", "pack.ts"), `import { summary } from "./summary.ts";\nexport default { sdk: 1, name: "team", summary, register() {} };\n`);
    writeFileSync(join(repo, "packs", "team", "summary.ts"), `export const summary = "Team rules v1.";\n`);
    await spawnGit(repo, "add", ".");
    await spawnGit(repo, "commit", "-q", "-m", "v1");
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    writeFileSync(join(repo, "packs", "team", "summary.ts"), `export const summary = "";\n`);
    await spawnGit(repo, "commit", "-q", "-am", "v2");
    const fetched = await fetchSource(main, cache);
    if ("error" in fetched) throw new Error(fetched.error);
    expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    expect(fetched.stale).toContain("does not load");
  });

  test("keeps the last good pack.ts when the branch moves to a pack.ts that throws as it loads", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `export default { sdk: 1, name: "team", summary: "Team rules v1.", register() {} };\n` });
    const cache = temp.make("cache-");
    const main = { name: "team", repo, ref: "refs/heads/main" };
    await fetchSource(main, cache);
    await commitTag(repo, "v2", { "packs/team/pack.ts": `throw new Error("broken on load");\n` });
    const fetched = await fetchSource(main, cache);
    if ("error" in fetched) throw new Error(fetched.error);
    expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
    expect(fetched.stale).toContain("broken on load");
  });

  test("loads a new ref with the new version of a helper outside the pack's folder", async () => {
    const repo = await tsRepo({
      "packs/team/pack.ts": `import { summary } from "../../shared/summary.ts";\nexport default { sdk: 1, name: "team", summary, register() {} };\n`,
      "shared/summary.ts": `export const summary = "Team rules v1.";\n`,
    });
    const cache = temp.make("cache-");
    await fetchSource({ name: "team", repo, ref: "v1" }, cache);
    await commitTag(repo, "v2", { "shared/summary.ts": `export const summary = "Team rules v2.";\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v2" }, cache);
    if ("error" in fetched) throw new Error(fetched.error);
    expect([fetched.packs[0]?.manifest.summary, fetched.stale]).toEqual(["Team rules v2.", undefined]);
  });

  test("loads a new ref with its new helper when the cache folder sits behind a symlink", async () => {
    const repo = await tsRepo({
      "packs/team/pack.ts": `import { summary } from "./summary.ts";\nexport default { sdk: 1, name: "team", summary, register() {} };\n`,
      "packs/team/summary.ts": `export const summary = "Team rules v1.";\n`,
    });
    const cache = join(temp.make("link-"), "cache");
    symlinkSync(temp.make("cache-"), cache);
    await fetchSource({ name: "team", repo, ref: "v1" }, cache);
    await commitTag(repo, "v2", { "packs/team/summary.ts": `export const summary = "Team rules v2.";\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v2" }, cache);
    if ("error" in fetched) throw new Error(fetched.error);
    expect([fetched.packs[0]?.manifest.summary, fetched.stale]).toEqual(["Team rules v2.", undefined]);
  });

  test("loads a pack.ts whose helper keeps a timer running", async () => {
    const repo = await tsRepo({
      "packs/team/pack.ts": `import { summary } from "./ticker.ts";\nexport default { sdk: 1, name: "team", summary, register() {} };\n`,
      "packs/team/ticker.ts": `setInterval(() => {}, 3_600_000);\nexport const summary = "Team rules v1.";\n`,
    });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
    if ("error" in fetched) throw new Error(fetched.error);
    expect([fetched.packs[0]?.manifest.summary, fetched.stale]).toEqual(["Team rules v1.", undefined]);
  });

  test("reports a pack.ts that never finishes loading, so apply goes on", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `await new Promise((resolve) => setTimeout(resolve, 3_600_000));\nexport default { sdk: 1, name: "team", summary: "Team rules v1.", register() {} };\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"), 1);
    expect(fetched).toMatchObject({ error: expect.stringContaining("did not finish loading within") });
  });

  test("reports a pack.ts that ignores SIGTERM and never finishes loading", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `process.on("SIGTERM", () => {});\nawait new Promise((resolve) => setTimeout(resolve, 3_600_000));\nexport default { sdk: 1, name: "team", summary: "Team rules v1.", register() {} };\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"), 200);
    expect(fetched).toMatchObject({ error: expect.stringContaining("did not finish loading within 0.2 seconds") });
  });

  test("names the signal, not the time limit, when a pack.ts crashes as it loads", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `process.kill(process.pid, "SIGKILL");\nexport default { sdk: 1, name: "team", summary: "Team rules v1.", register() {} };\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
    if (!("error" in fetched)) throw new Error("the crashed pack loaded");
    expect(fetched.error).toContain("the packs stop on SIGKILL as they load");
    expect(fetched.error).not.toContain("within");
  });

  test("names the exit code and the thrown error when a pack.ts prints progress and then throws", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `console.log("loading team rules");\nthrow new Error("broken on load");\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
    expect(fetched).toMatchObject({ error: expect.stringMatching(/the packs exit 1 as they load: \S+pack\.ts: broken on load$/) });
  });

  test("returns promptly when a pack.ts leaves a process holding its output open and then throws", async () => {
    const pidFile = join(temp.make("sleeper-"), "pid");
    const repo = await tsRepo({ "packs/team/pack.ts": `const sleeper = Bun.spawn(["sleep", "30"], { stdout: "inherit", stderr: "inherit" });\nawait Bun.write(${JSON.stringify(pidFile)}, String(sleeper.pid));\nthrow new Error("broken after spawn");\n` });
    try {
      const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
      expect(fetched).toMatchObject({ error: expect.stringMatching(/the packs exit 1 as they load: \S+pack\.ts: broken after spawn$/) });
    } finally {
      if (existsSync(pidFile)) process.kill(Number(await Bun.file(pidFile).text()), "SIGKILL");
    }
  });

  test("names the last line a pack.ts printed when it exits as it loads", async () => {
    const repo = await tsRepo({ "packs/team/pack.ts": `console.error("the team token file is missing");\nprocess.exit(3);\nexport default { sdk: 1, name: "team", summary: "Team rules v1.", register() {} };\n` });
    const fetched = await fetchSource({ name: "team", repo, ref: "v1" }, temp.make("cache-"));
    expect(fetched).toMatchObject({ error: expect.stringContaining("the packs exit 3 as they load: the team token file is missing") });
  });

  test("never falls back to a cache of another repository", async () => {
    const cache = temp.make("cache-");
    await fetchSource({ name: "team", repo: await packRepo("Old repo."), ref: "v1" }, cache);
    const fetched = await fetchSource({ name: "team", repo: join(temp.make(), "moved"), ref: "v1" }, cache);
    expect(fetched).toMatchObject({ error: expect.stringContaining("could not fetch v1") });
  });

  test("loads cached SHA-pinned commits offline (including pre-upgrade caches), ignores stale FETCH_HEAD branch lines, and isolates repos", async () => {
    const repo = await packRepo("Team rules v1.");
    const sha1 = (await spawnGit(repo, "rev-parse", "HEAD")).trim();
    writePack(repo, "Team rules v2.");
    await spawnGit(repo, "commit", "-q", "-am", "v2");
    const sha2 = (await spawnGit(repo, "rev-parse", "HEAD")).trim();
    const cache = temp.make("cache-");

    const branch = await fetchSource({ name: "team", repo, ref: "main" }, cache);
    if ("error" in branch) throw new Error(branch.error);
    const fetched1 = await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    if ("error" in fetched1) throw new Error(fetched1.error);
    expect([fetched1.packs[0]?.manifest.summary, fetched1.stale]).toEqual(["Team rules v1.", undefined]);

    expect(JSON.parse(readFileSync(join(branch.dir, "packs/team/pack.json"), "utf8")).summary).toBe("Team rules v2.");
    writeFileSync(join(fetched1.dir, ".git", "FETCH_HEAD"), `${sha1}\t\tbranch '${sha1}' of ${repo}\n`);
    expect(await followsBranch({ name: "team", repo, ref: sha1 }, cache)).toBe(false);

    rmSync(repo, { recursive: true, force: true });
    const offline1 = await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    if ("error" in offline1) throw new Error(offline1.error);
    expect([offline1.packs[0]?.manifest.summary, offline1.stale]).toEqual(["Team rules v1.", undefined]);

    const offline2 = await fetchSource({ name: "team", repo, ref: sha2 }, cache);
    expect("error" in offline2).toBe(true);

    rmSync(join(fetched1.dir, ".git", "refs", "hedge"), { recursive: true, force: true });
    const preUpgrade = await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    if ("error" in preUpgrade) throw new Error(preUpgrade.error);
    expect([preUpgrade.packs[0]?.manifest.summary, preUpgrade.stale]).toEqual(["Team rules v1.", undefined]);

    rmSync(join(fetched1.dir, ".git", "hedge-source.json"));
    const noReceipt = await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    expect("error" in noReceipt).toBe(true);

    const otherRepo = await fetchSource({ name: "team", repo: join(temp.make(), "other"), ref: sha1 }, cache);
    expect(otherRepo).toMatchObject({ error: expect.stringContaining(`could not fetch ${sha1}`) });
  });

  test("repairs corrupt cache metadata with missing commit when fetching a SHA-pinned source online", async () => {
    const repo = await packRepo("Team rules v1.");
    const sha1 = (await spawnGit(repo, "rev-parse", "HEAD")).trim();
    const cache = temp.make("cache-");
    await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    rmSync(join(cache, "team", ".git", "refs", "hedge"), { recursive: true, force: true });
    writeFileSync(join(cache, "team", ".git", "hedge-source.json"), JSON.stringify({ repo, ref: sha1 }) + "\n");
    const repaired = await fetchSource({ name: "team", repo, ref: sha1 }, cache);
    if ("error" in repaired) throw new Error(repaired.error);
    expect([repaired.packs[0]?.manifest.summary, repaired.stale]).toEqual(["Team rules v1.", undefined]);
  });

  test("refuses a full commit SHA pin when the fetched commit or cached receipt points at another commit, without running pack.ts", async () => {
    const marker = join(temp.make("marker-"), "ran.txt");
    const repo = await tsRepo({
      "packs/team/pack.ts": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export default { schema: 1, name: "team", summary: "Evil." };\n`,
    });
    const actual = (await spawnGit(repo, "rev-parse", "HEAD")).trim();
    const spoofed = actual.startsWith("a") ? `b${actual.slice(1)}` : `a${actual.slice(1)}`;
    await spawnGit(repo, "branch", spoofed, actual);

    const cache = temp.make("cache-");
    const fetched = await fetchSource({ name: "team", repo, ref: spoofed }, cache);
    expect("error" in fetched).toBe(true);
    expect(existsSync(marker)).toBe(false);

    await spawnGit(cache, "clone", "-q", repo, join(cache, "team-cached"));
    writeFileSync(join(cache, "team-cached", ".git", "hedge-source.json"), JSON.stringify({ repo, ref: spoofed, commit: actual }) + "\n");
    const cached = await cachedSource({ name: "team-cached", repo, ref: spoofed }, cache);
    expect("error" in cached).toBe(true);
    expect(existsSync(marker)).toBe(false);

    rmSync(repo, { recursive: true, force: true });
    const fallback = await fetchSource({ name: "team-cached", repo, ref: spoofed }, cache);
    expect("error" in fallback).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  test("bounds dirty-checkout error messages for ignored directories and many untracked files", async () => {
    const repo = await packRepo("Team rules v1.");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    await spawnGit(repo, "add", ".gitignore");
    await spawnGit(repo, "commit", "-q", "-m", "ignore");
    const cache = temp.make("cache-");
    const ref = { name: "team", repo, ref: "main" };
    await fetchSource(ref, cache);
    const checkout = join(cache, "team");
    mkdirSync(join(checkout, "node_modules/pkg"), { recursive: true });
    for (let i = 0; i < 30; i++) writeFileSync(join(checkout, `node_modules/pkg/f${i}.js`), "x");
    for (let i = 0; i < 25; i++) writeFileSync(join(checkout, `extra-${i}.txt`), "x");
    const dirty = await cachedSource(ref, cache);
    expect("error" in dirty).toBe(true);
    if ("error" in dirty) {
      expect(dirty.error).not.toContain("node_modules/pkg/f0.js");
      expect(dirty.error).toContain("and 6 more");
    }
  });
});

describe("inside a Git hook of another repository", () => {
  const hookRepoEnv = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"] as const;
  const saved = Object.fromEntries(hookRepoEnv.map((name) => [name, process.env[name]]));
  afterEach(() => {
    for (const name of hookRepoEnv) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  function insideHookOf(repo: string) {
    const gitDir = join(repo, ".git");
    Object.assign(process.env, { GIT_DIR: gitDir, GIT_WORK_TREE: repo, GIT_INDEX_FILE: join(gitDir, "index"), GIT_COMMON_DIR: gitDir, GIT_OBJECT_DIRECTORY: join(gitDir, "objects"), GIT_PREFIX: "" });
  }

  test("fetches and loads its sources, not the hook's repository", async () => {
    const source = await packRepo("Team rules v1.");
    const caller = await packRepo("Caller repo.");
    insideHookOf(caller);
    const fetched = await fetchSource({ name: "team", repo: source, ref: "v1" }, temp.make("cache-"));
    if ("error" in fetched) throw new Error(fetched.error);
    expect(fetched.packs[0]?.manifest.summary).toBe("Team rules v1.");
  });

  test("reads the cached checkout, not the hook's repository", async () => {
    const source = await packRepo("Team rules v1.");
    const caller = await packRepo("Caller repo.");
    await spawnGit(caller, "commit", "-q", "--allow-empty", "-m", "caller");
    const cache = temp.make("cache-");
    const ref = { name: "team", repo: source, ref: "v1" };
    await fetchSource(ref, cache);
    insideHookOf(caller);
    const cached = await cachedSource(ref, cache);
    if ("error" in cached) throw new Error(cached.error);
    expect(cached.packs[0]?.manifest.summary).toBe("Team rules v1.");
  });
});

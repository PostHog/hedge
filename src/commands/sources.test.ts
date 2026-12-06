import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { fetchSource, sourceCache } from "../pack/sources.ts";
import type { KnownMachine, ProfileFile } from "../pack/types.ts";
import { loadProfile } from "../profile/profile.ts";
import { resolve } from "../reconciler/resolve.ts";
import type { Machine } from "../setup/commands.ts";
import { defaultSources } from "../setup/defaults.ts";
import { FlagError, parseSetupFlags } from "../setup/flags.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { engineSource } from "../testing/packs.ts";
import type { ChangeContext } from "./change.ts";
import { packsCommand } from "./packs.ts";
import { parseSourceFlag, takeSourceFlags, withStaging } from "./sources.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const engineRoot = join(import.meta.dir, "../..");

type Packs = Record<string, Record<string, unknown>>;

/** A bare repository with one tagged commit per version, main at the last one. */
async function teamRemote(versions: Array<[tag: string, packs: Packs]>) {
  const root = temp.make("team-");
  const remote = join(root, "team.git");
  await spawnGit(root, "init", "-q", "--bare", "-b", "main", remote);
  const work = join(root, "work");
  await spawnGit(root, "clone", "-q", remote, work);
  for (const [tag, packs] of versions) {
    rmSync(join(work, "packs"), { recursive: true, force: true });
    for (const [name, fields] of Object.entries(packs)) {
      mkdirSync(join(work, "packs", name), { recursive: true });
      writeFileSync(join(work, "packs", name, "pack.json"), JSON.stringify({ schema: 1, name, summary: `${name}.`, ...fields }));
    }
    await spawnGit(work, "add", "-A");
    await spawnGit(work, "commit", "-q", "--allow-empty", "-m", tag);
    await spawnGit(work, "tag", tag);
  }
  await spawnGit(work, "push", "-q", "origin", "main", "--tags");
  return remote;
}

async function machineWithProfile({ sources = [], ...fields }: Partial<ProfileFile> = {}) {
  const home = temp.make("home-");
  const remote = join(home, "remote.git");
  const dir = join(home, "profile");
  await spawnGit(home, "init", "-q", "--bare", "-b", "main", remote);
  await spawnGit(home, "clone", "-q", remote, dir);
  const profile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [...defaultSources, ...sources], packs: ["pull-requests"], plan: "both", settings: {}, workflows: {}, ...fields };
  writeFileSync(join(dir, "hedge.json"), JSON.stringify(profile, null, 2) + "\n");
  await spawnGit(dir, "add", "hedge.json");
  await spawnGit(dir, "commit", "-q", "-m", "Start");
  await spawnGit(dir, "push", "-q", "-u", "origin", "main");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: dir }));
  for (const ref of sources) expect("error" in (await fetchSource(ref, sourceCache(home)))).toBe(false);
  const elsewhere = async (change: (file: ProfileFile) => ProfileFile) => {
    const other = temp.make("other-");
    await spawnGit(other, "clone", "-q", remote, ".");
    writeFileSync(join(other, "hedge.json"), JSON.stringify(change(JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"))), null, 2) + "\n");
    await spawnGit(other, "commit", "-q", "-am", "Elsewhere");
    await spawnGit(other, "push", "-q");
  };
  const pushed = async (): Promise<ProfileFile> => JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json"));
  const checkout = (name: string) => spawnGit(join(sourceCache(home), name), "rev-parse", "HEAD");
  return { home, dir, elsewhere, pushed, checkout };
}

async function hedge(home: string, ...args: string[]) {
  const lines: string[] = [];
  const applied: string[] = [];
  const code = await main(["packs", ...args], { home, engineRoot, platform: "linux", print: (line) => lines.push(line), apply: async (dir) => (applied.push(dir), 0) });
  return { code, output: lines.join("\n"), applied };
}

const sorted = (list: string[] | undefined) => [...(list ?? [])].sort();

describe("hedge packs --source", () => {
  test("adds a source at its default branch, turns on its packs, and fetches nothing into the shared source cache", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {}, "acme-deploy": {} }]]);
    const { home, pushed } = await machineWithProfile();
    const result = await hedge(home, "--source", `acme=${remote}`);
    expect(result.output).toContain("✓ acme at main has acme-");
    expect(result.output).toContain("✓ Saved your packs and pack sources in your profile and pushed it.");
    expect(result.code).toBe(0);
    const saved = await pushed();
    expect(saved.sources).toEqual([...defaultSources, { name: "acme", repo: remote, ref: "main" }]);
    expect(sorted(saved.packs)).toEqual(["acme-deploy", "acme-review", "pull-requests"]);
    expect(result.applied).toHaveLength(1);
    expect(existsSync(join(sourceCache(home), "acme"))).toBe(false);
  });

  test("keeps every other source as the profile file lists it, a retired default ref too", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home, elsewhere, pushed } = await machineWithProfile();
    const retired = "997eb88e03cb322941f387ab577207335d77c414";
    await elsewhere((file) => ({ ...file, sources: file.sources.map((source) => (source.name === "agent-skills" ? { ...source, ref: retired } : source)) }));
    const before = (await pushed()).sources;
    expect(before[0]).toEqual({ name: "agent-skills", repo: "Silthus/agent-skills", ref: retired });
    const result = await hedge(home, "--source", `acme=${remote}`);
    expect(result.code).toBe(0);
    expect((await pushed()).sources).toEqual([...before, { name: "acme", repo: remote, ref: "main" }]);
  });

  test("keeps a pack of the new source off with --remove, and turns it on later with --add", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {}, "acme-deploy": {} }]]);
    const { home, pushed } = await machineWithProfile();
    const removed = await hedge(home, "--source", `acme=${remote}@v1`, "--remove", "acme-deploy");
    expect(removed.code).toBe(0);
    expect(sorted((await pushed()).packs)).toEqual(["acme-review", "pull-requests"]);

    const again = await hedge(home, "--source", `acme=${remote}`);
    expect(again.code).toBe(0);
    expect((await pushed()).sources).toEqual([...defaultSources, { name: "acme", repo: remote, ref: "v1" }]);
    expect(sorted((await pushed()).packs)).toEqual(["acme-review", "pull-requests"]);

    const added = await hedge(home, "--source", `acme=${remote}`, "--add", "acme-deploy");
    expect(added.output).toStartWith("✓ acme at v1 has acme-deploy, acme-review\n");
    expect(added.code).toBe(0);
    expect(sorted((await pushed()).packs)).toEqual(["acme-deploy", "acme-review", "pull-requests"]);
  });

  test("refuses a ticked pack whose required pack is off or removed, names it, and saves nothing", async () => {
    const remote = await teamRemote([["v1", { "acme-base": {}, "acme-review": { requires: ["acme-base"] }, "acme-chat": { requires: ["communication"] } }]]);
    const { home, pushed } = await machineWithProfile();
    const before = await pushed();

    const removed = await hedge(home, "--source", `acme=${remote}`, "--add", "communication", "--remove", "acme-base");
    expect(removed.code).toBe(2);
    expect(removed.output).toBe("hedge packs: Acme-review needs Acme-base. Add acme-base, or remove acme-review.");

    const off = await hedge(home, "--source", `acme=${remote}`);
    expect(off.code).toBe(2);
    expect(off.output).toBe("hedge packs: Acme-chat needs Communication. Add communication, or remove acme-chat.");
    expect(await pushed()).toEqual(before);

    const added = await hedge(home, "--source", `acme=${remote}`, "--add", "communication");
    expect(added.code).toBe(0);
    expect(sorted((await pushed()).packs)).toEqual(["acme-base", "acme-chat", "acme-review", "communication", "pull-requests"]);
  });

  test("names every setting without a default that a new pack needs, and saves once --set gives them", async () => {
    const settings = [
      { key: "acme-review.team", question: "Which team reviews?", type: "string" },
      { key: "acme-review.size", question: "How many reviewers?", type: "number", default: 2 },
      { key: "acme-review.note", question: "A note?", type: "string", optional: true },
      { key: "acme-review.channel", question: "Which channel?", type: "string" },
    ];
    const remote = await teamRemote([["v1", { "acme-review": { settings } }]]);
    const { home, pushed } = await machineWithProfile();
    const before = await pushed();

    const refused = await hedge(home, "--source", `acme=${remote}`);
    expect(refused.code).toBe(2);
    expect(refused.output).toEndWith(
      "hedge packs: these settings have no default and no value: acme-review.team (Which team reviews?), acme-review.channel (Which channel?). Hedge changed nothing. Run the same command again with --set acme-review.team=<value> --set acme-review.channel=<value>",
    );
    const one = await hedge(home, "--source", `acme=${remote}`, "--set", "acme-review.team=web");
    expect(one.output).toEndWith("hedge packs: this setting has no default and no value: acme-review.channel (Which channel?). Hedge changed nothing. Run the same command again with --set acme-review.channel=<value>");
    expect(await pushed()).toEqual(before);

    const saved = await hedge(home, "--source", `acme=${remote}`, "--set", "acme-review.team=web", "--set", "acme-review.channel=reviews");
    expect(saved.code).toBe(0);
    expect((await pushed()).settings).toEqual({ "acme-review.team": "web", "acme-review.channel": "reviews" });
  });

  test("takes no --chat or --non-interactive, since it asks nothing", async () => {
    const { home } = await machineWithProfile();
    for (const flag of ["--chat", "--non-interactive"]) {
      const result = await hedge(home, "--source", "acme=acme/packs", flag);
      expect(result.code).toBe(2);
      expect(result.output).toStartWith("hedge packs: hedge packs asks nothing, so it takes no --chat or --non-interactive.");
    }
  });

  test("checks a new ref by its own packs: a setting it newly needs stops the move, and the shared checkout stays", async () => {
    const remote = await teamRemote([
      ["v1", { "acme-review": {} }],
      ["v2", { "acme-review": { settings: [{ key: "acme-review.team", question: "Which team reviews?", type: "string" }] } }],
    ]);
    const { home, pushed, checkout } = await machineWithProfile({ sources: [{ name: "acme", repo: remote, ref: "v1" }], packs: ["pull-requests", "acme-review"] });
    const before = await pushed();
    const live = await checkout("acme");

    const refused = await hedge(home, "--source", `acme=${remote}@v2`);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("no default and no value: acme-review.team (Which team reviews?)");
    expect(await pushed()).toEqual(before);
    expect(await checkout("acme")).toBe(live);

    const moved = await hedge(home, "--source", `acme=${remote}@v2`, "--set", "acme-review.team=web");
    expect(moved.code).toBe(0);
    expect(await pushed()).toMatchObject({ sources: [...defaultSources, { name: "acme", repo: remote, ref: "v2" }], packs: ["pull-requests", "acme-review"], settings: { "acme-review.team": "web" } });
    expect(await checkout("acme")).toBe(live);
  });

  test("refuses a new ref that drops a pack the profile has on, and keeps the other packs of a moved source off", async () => {
    const remote = await teamRemote([
      ["v1", { "acme-review": {} }],
      ["v2", { "acme-other": {} }],
    ]);
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "acme", repo: remote, ref: "v1" }], packs: ["pull-requests", "acme-review"] });
    const refused = await hedge(home, "--source", `acme=${remote}@v2`);
    expect(refused.code).toBe(2);
    expect(refused.output).toBe("✓ acme at v2 has acme-other\nhedge packs: acme-review not found; unreachable sources: agent-skills, mattpocock-skills. Remove it with --remove, or pick a ref that has it. Hedge changed nothing");

    const moved = await hedge(home, "--source", `acme=${remote}@v2`, "--remove", "acme-review");
    expect(moved.code).toBe(0);
    expect((await pushed()).packs).toEqual(["pull-requests"]);
  });

  test("a second source that fails to fetch or clashes leaves the profile and the shared checkout as they were", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {} }], ["v2", { "acme-review": {}, "acme-deploy": {} }]]);
    const clash = await teamRemote([["v1", { "pull-requests": {} }]]);
    const { home, pushed, checkout } = await machineWithProfile({ sources: [{ name: "acme", repo: remote, ref: "v1" }], packs: ["pull-requests", "acme-review"] });
    const before = await pushed();
    const live = await checkout("acme");
    const good = readFileSync(join(sourceCache(home), "acme/.git/hedge-source.json"), "utf8");

    const missing = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `broken=${join(remote, "..", "missing.git")}@main`);
    expect(missing.code).toBe(2);
    expect(missing.output).toStartWith("hedge packs: broken: could not fetch main from ");
    expect(missing.output).toEndWith(". Hedge changed nothing");
    expect(missing.output).not.toContain("..");

    const clashed = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `dup=${clash}`);
    expect(clashed.code).toBe(2);
    expect(clashed.output).toBe("hedge packs: pack pull-requests is in both engine and dup. Hedge changed nothing");

    const unnamed = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `later=${join(remote, "..", "missing.git")}`);
    expect(unnamed.code).toBe(2);
    expect(unnamed.output).toStartWith("hedge packs: later: could not reach ");

    const empty = await teamRemote([["v1", {}]]);
    const nothing = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `empty=${empty}@v1`);
    expect(nothing.code).toBe(2);
    expect(nothing.output).toBe(`hedge packs: empty: ${empty} at v1 holds no packs. Hedge changed nothing`);

    expect(await pushed()).toEqual(before);
    expect(await checkout("acme")).toBe(live);
    expect(readFileSync(join(sourceCache(home), "acme/.git/hedge-source.json"), "utf8")).toBe(good);
    expect(existsSync(join(sourceCache(home), "broken"))).toBe(false);
  });

  test("refuses empty --workflows items instead of listing the packs", async () => {
    const { home } = await machineWithProfile();
    for (const value of ["", ",pr-care=on", "pr-care=on,", "pr-care=on,,draft-prs=off", " "]) {
      const result = await hedge(home, "--workflows", value);
      expect(result.code).toBe(2);
      expect(result.output).toBe("hedge packs: --workflows takes id=on or id=off, separated by commas, with no empty item");
    }
    expect(parseSetupFlags(["--workflows", "pr-care=on,draft-prs=off"]).workflows).toEqual({ "pr-care": true, "draft-prs": false });
  });

  test("stops when another machine changed the sources, or a setting the new packs read, while it ran", async () => {
    const settings = [{ key: "acme-review.team", question: "Which team reviews?", type: "string" }];
    const remote = await teamRemote([["v1", { "acme-review": { settings } }]]);
    const run = async (change: (file: ProfileFile) => ProfileFile) => {
      const { dir, elsewhere, pushed } = await machineWithProfile({ settings: { "acme-review.team": "web" } });
      const profile = await loadProfile(dir);
      const engine = await engineSource();
      const known: KnownMachine = { schema: 1, role: "linux", os: "linux", profileDir: dir };
      const sources = [engine, ...defaultSources.map((ref) => ({ ref, error: "never fetched; run hedge apply" }))];
      const context: ChangeContext = {
        profileDir: dir,
        profile,
        plan: resolve(profile, known, sources),
        preview: (answers, from = sources) => resolve({ ...profile, ...answers }, known, from),
        sources,
        packs: engine.packs,
        machine: {} as Machine,
        print: () => {},
        apply: async () => 0,
      };
      await elsewhere(change);
      const after = await pushed();
      const error = await packsCommand(["--source", `acme=${remote}`], context).then(() => undefined, (error: unknown) => error);
      expect(await pushed()).toEqual(after);
      return (error as Error | undefined)?.message;
    };
    expect(await run((file) => ({ ...file, sources: [{ name: "other", repo: "example/other", ref: "main" }] }))).toEndWith("another machine changed sources in your profile while this command ran. Run the command again, so it starts from that change.");
    expect(await run((file) => ({ ...file, settings: {} }))).toEndWith("another machine changed acme-review.team in your profile while this command ran. Run the command again, so it starts from that change.");
  });
});

describe("--source", () => {
  test("reads the name, the repo in each form, and the ref after the last @", () => {
    expect(parseSourceFlag("acme=acme/packs")).toEqual({ name: "acme", repo: "acme/packs" });
    expect(parseSourceFlag("acme=acme/packs@feature/x")).toEqual({ name: "acme", repo: "acme/packs", ref: "feature/x" });
    expect(parseSourceFlag("acme=https://github.com/acme/packs.git@v2")).toEqual({ name: "acme", repo: "https://github.com/acme/packs.git", ref: "v2" });
    expect(parseSourceFlag("acme=git@github.com:acme/packs.git")).toEqual({ name: "acme", repo: "git@github.com:acme/packs.git" });
    expect(parseSourceFlag("acme=git@github.com:acme/packs.git@v2")).toEqual({ name: "acme", repo: "git@github.com:acme/packs.git", ref: "v2" });
    expect(parseSourceFlag("acme=ssh://git@example.com:2222/acme/packs.git@main")).toEqual({ name: "acme", repo: "ssh://git@example.com:2222/acme/packs.git", ref: "main" });
    expect(parseSourceFlag("team-2=/srv/git/packs.git")).toEqual({ name: "team-2", repo: "/srv/git/packs.git" });
    expect(parseSourceFlag("acme=file:///srv/git/packs.git@0123456789abcdef0123456789abcdef01234567")).toEqual({ name: "acme", repo: "file:///srv/git/packs.git", ref: "0123456789abcdef0123456789abcdef01234567" });
  });

  test("refuses a token in the URL without repeating it", () => {
    for (const text of ["acme=https://ghp_secret@github.com/acme/packs.git", "acme=https://user:ghp_secret@github.com/acme/packs@v1", "acme=ssh://git:ghp_secret@example.com/acme/packs.git"]) {
      const error = (() => {
        try {
          parseSourceFlag(text);
        } catch (error) {
          return error as Error;
        }
      })();
      expect(error).toBeInstanceOf(FlagError);
      expect(error!.message).toBe("--source acme: put no user name or token in the repo URL. Git asks your credential helper for them");
    }
  });

  test("refuses other transports, odd names, the engine name and odd refs", () => {
    const refusals: Array<[string, string]> = [
      ["acme=http://github.com/acme/packs", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=ext::sh -c touch% /tmp/x", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=git://github.com/acme/packs", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=-upload-pack=x/y", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=../acme/packs", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=ssh://-oProxyCommand=x/acme", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=git@host:-x", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
      ["acme=acme/packs@-x", "--source acme: put a branch, tag or commit after @"],
      ["acme=acme/packs@", "--source acme: put a branch, tag or commit after @"],
      ["acme=acme/packs@a..b", "--source acme: put a branch, tag or commit after @"],
      ["Acme=acme/packs", "--source: name the source with lowercase letters, digits and dashes, such as --source team=owner/repo"],
      ["../x=acme/packs", "--source: name the source with lowercase letters, digits and dashes, such as --source team=owner/repo"],
      ["engine=acme/packs", "--source engine: engine names the Hedge engine itself. Give the source another name"],
      ["acme/packs", "--source takes <name>=<repo>[@ref], such as --source team=owner/repo"],
      ["acme=", "--source takes <name>=<repo>[@ref], such as --source team=owner/repo"],
    ];
    for (const [text, message] of refusals) expect(() => parseSourceFlag(text)).toThrow(message);
  });

  test("takes each --source out of the arguments once per name", () => {
    expect(takeSourceFlags(["--add", "x", "--source", "a=o/r", "--source", "b=o/s@v1"])).toEqual({ sources: [{ name: "a", repo: "o/r" }, { name: "b", repo: "o/s", ref: "v1" }], rest: ["--add", "x"] });
    expect(() => takeSourceFlags(["--source", "a=o/r", "--source", "a=o/s"])).toThrow("--source a: name each source once");
    expect(() => takeSourceFlags(["--source"])).toThrow("--source needs a value");
    expect(() => takeSourceFlags(["--source", "--add"])).toThrow("--source needs a value");
  });

  test("removes the staging folder after the work, also when it fails", async () => {
    let kept = "";
    await withStaging(async (dir) => void writeFileSync(join((kept = dir), "file"), "x"));
    expect(existsSync(kept)).toBe(false);
    await expect(withStaging(async (dir) => {
      kept = dir;
      throw new Error("failed");
    })).rejects.toThrow("failed");
    expect(existsSync(kept)).toBe(false);
  });
});

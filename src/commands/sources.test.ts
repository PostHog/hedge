import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { fetchSource, sameRepo, sourceCache } from "../pack/sources.ts";
import type { ProfileFile, SourceRef } from "../pack/types.ts";
import { defaultSources } from "../setup/defaults.ts";
import { FlagError } from "../setup/flags.ts";
import { fakeMachine, githubRepo } from "../setup/testing.ts";
import { cachedCheckout, isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { parseSourceFlag } from "./sources.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const engineRoot = join(import.meta.dir, "../..");

type Packs = Record<string, Record<string, unknown> | string>;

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
      if (typeof fields === "string") writeFileSync(join(work, "packs", name, "pack.ts"), fields);
      else writeFileSync(join(work, "packs", name, "pack.json"), JSON.stringify({ schema: 1, name, summary: `${name}.`, ...fields }));
    }
    await spawnGit(work, "add", "-A");
    await spawnGit(work, "commit", "-q", "--allow-empty", "-m", tag);
    await spawnGit(work, "tag", tag);
  }
  await spawnGit(work, "push", "-q", "origin", "main", "--tags");
  return remote;
}

async function advance(remote: string, packs: Packs, { replace = false, tag }: { replace?: boolean; tag?: string } = {}) {
  const work = temp.make("advance-");
  await spawnGit(work, "clone", "-q", remote, ".");
  if (replace) rmSync(join(work, "packs"), { recursive: true, force: true });
  for (const [name, fields] of Object.entries(packs)) {
    mkdirSync(join(work, "packs", name), { recursive: true });
    writeFileSync(join(work, "packs", name, "pack.json"), JSON.stringify({ schema: 1, name, summary: `${name}.`, ...(typeof fields === "string" ? {} : fields) }));
  }
  await spawnGit(work, "add", "-A");
  await spawnGit(work, "commit", "-q", "--allow-empty", "-m", "Advance");
  await spawnGit(work, "push", "-q", "origin", "main");
  if (tag) await spawnGit(work, "push", "-q", "-f", "origin", `HEAD:refs/tags/${tag}`);
}

async function machineWithProfile({ sources = [], unfetched = [], ...fields }: Partial<ProfileFile> & { unfetched?: SourceRef[] } = {}) {
  const home = temp.make("home-");
  const remote = join(home, "remote.git");
  const dir = join(home, "profile");
  await spawnGit(home, "init", "-q", "--bare", "-b", "main", remote);
  await spawnGit(home, "clone", "-q", remote, dir);
  const profile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [...defaultSources, ...sources, ...unfetched], packs: ["pull-requests"], plan: "both", settings: {}, workflows: {}, ...fields };
  writeFileSync(join(dir, "hedge.json"), JSON.stringify(profile, null, 2) + "\n");
  await spawnGit(dir, "add", "hedge.json");
  await spawnGit(dir, "commit", "-q", "-m", "Start");
  await spawnGit(dir, "push", "-q", "-u", "origin", "main");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: dir }));
  for (const ref of defaultSources) await cachedCheckout(join(sourceCache(home), ref.name), ref);
  for (const ref of sources) expect("error" in (await fetchSource(ref, sourceCache(home)))).toBe(false);
  const changed = async (change: (file: ProfileFile) => ProfileFile) => JSON.stringify(change(await pushed()), null, 2) + "\n";
  const elsewhere = async (change: (file: ProfileFile) => ProfileFile) => {
    const other = temp.make("other-");
    await spawnGit(other, "clone", "-q", remote, ".");
    writeFileSync(join(other, "hedge.json"), await changed(change));
    await spawnGit(other, "commit", "-q", "-am", "Elsewhere");
    await spawnGit(other, "push", "-q");
  };
  const pushed = async (): Promise<ProfileFile> => JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json"));
  const checkout = (name: string) => spawnGit(join(sourceCache(home), name), "rev-parse", "HEAD");
  const pushWhileLoading = async (change: (file: ProfileFile) => ProfileFile) => {
    const other = temp.make("loading-");
    writeFileSync(join(other, "hedge.json"), await changed(change));
    const script = [`git clone -q ${remote} ${join(other, "clone")}`, `cp ${join(other, "hedge.json")} ${join(other, "clone", "hedge.json")}`, `git -C ${join(other, "clone")} commit -q -am Elsewhere`, `git -C ${join(other, "clone")} push -q`].join(" && ");
    return `import { existsSync, writeFileSync } from "node:fs";\nif (!existsSync(${JSON.stringify(join(other, "done"))})) {\n  writeFileSync(${JSON.stringify(join(other, "done"))}, "");\n  Bun.spawnSync(["sh", "-c", ${JSON.stringify(script)}]);\n}\nexport default { sdk: 1, name: "acme-hook", summary: "Pushes while it loads.", register() {} };\n`;
  };
  return { home, dir, elsewhere, pushed, checkout, pushWhileLoading };
}

async function hedge(home: string, ...args: string[]) {
  return hedgeOn(home, undefined, ...args);
}

async function hedgeOn(home: string, machine: ReturnType<typeof fakeMachine>["machine"] | undefined, ...args: string[]) {
  const lines: string[] = [];
  const applied: string[] = [];
  const code = await main(["packs", ...args], { home, engineRoot, platform: "linux", print: (line) => lines.push(line), apply: async (dir) => (applied.push(dir), 0), ...(machine ? { setup: { machine } } : {}) });
  return { code, output: lines.join("\n"), applied };
}

const retired = "997eb88e03cb322941f387ab577207335d77c414";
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
      { key: "acme-review.team_id", question: "Which team reviews?", type: "string" },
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
      "hedge packs: these settings have no default and no value: acme-review.team_id (Which team reviews?), acme-review.channel (Which channel?). Hedge changed nothing. Run the same command again with --set acme-review.team_id=<value> --set acme-review.channel=<value>",
    );
    const one = await hedge(home, "--source", `acme=${remote}`, "--set", "acme-review.team_id=web");
    expect(one.output).toEndWith("hedge packs: this setting has no default and no value: acme-review.channel (Which channel?). Hedge changed nothing. Run the same command again with --set acme-review.channel=<value>");
    expect(await pushed()).toEqual(before);

    const saved = await hedge(home, "--source", `acme=${remote}`, "--set", "acme-review.team_id=web", "--set", "acme-review.channel=reviews");
    expect(saved.code).toBe(0);
    expect((await pushed()).settings).toEqual({ "acme-review.team_id": "web", "acme-review.channel": "reviews" });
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
    expect(refused.output).toBe("✓ acme at v2 has acme-other\nhedge packs: acme-review not found in any source. Remove it with --remove, or pick a ref that has it. Hedge changed nothing");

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

    const missing = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `broken=${join(remote, "..", "missing.git")}@main`);
    expect(missing.code).toBe(2);
    expect(missing.output).toStartWith("hedge packs: broken: could not fetch main from ");
    expect(missing.output).toEndWith(". Hedge changed nothing");
    expect(missing.output).not.toContain("..");

    const clashed = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `dup=${clash}`);
    expect(clashed.code).toBe(2);
    expect(clashed.output).toBe("hedge packs: pack pull-requests is in both engine and dup. Hedge changed nothing");
    const recovery = { aliases: [{ name: "recovery", workflows: [] }] };
    const twice = await hedge(home, "--source", `dup=${await teamRemote([["v1", { hub: recovery }]])}`);
    expect(twice.output).toBe("hedge packs: pack hub is in both engine and dup. Hedge changed nothing");
    const taken = await hedge(home, "--source", `dup=${await teamRemote([["v1", { "acme-hub": recovery }]])}`);
    expect(taken.output).toBe("hedge packs: packs hub and acme-hub both take the old name recovery. Hedge changed nothing");

    const unnamed = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `later=${join(remote, "..", "missing.git")}`);
    expect(unnamed.code).toBe(2);
    expect(unnamed.output).toStartWith("hedge packs: later: could not reach ");

    const empty = await teamRemote([["v1", {}]]);
    const nothing = await hedge(home, "--source", `acme=${remote}@v2`, "--source", `empty=${empty}@v1`);
    expect(nothing.code).toBe(2);
    expect(nothing.output).toBe(`hedge packs: empty: ${empty} at v1 holds no packs. Hedge changed nothing`);

    expect(await pushed()).toEqual(before);
    expect(await checkout("acme")).toBe(live);
    expect(existsSync(join(sourceCache(home), "broken"))).toBe(false);
    const listed = await hedge(home);
    expect(listed.output).toContain("  ✓ acme-review  acme-review.");
    expect(listed.output).not.toContain("acme-deploy");
  });

  test("refuses empty --workflows items instead of listing the packs", async () => {
    const { home, pushed } = await machineWithProfile();
    for (const value of ["", ",pr-care=on", "pr-care=on,", "pr-care=on,,draft-prs=off", " "]) {
      const result = await hedge(home, "--workflows", value);
      expect(result.code).toBe(2);
      expect(result.output).toBe("hedge packs: --workflows takes id=on or id=off, separated by commas, with no empty item");
    }
    const saved = await hedge(home, "--workflows", "pr-care=on,draft-prs=off");
    expect(saved.code).toBe(0);
    expect((await pushed()).workflows).toEqual({ "draft-prs": false });
  });

  const withAgentSkills = (ref: string) => (file: ProfileFile) => ({ ...file, sources: file.sources.map((source) => (source.name === "agent-skills" ? { ...source, ref } : source)) });
  const whileLoading = async (change: (file: ProfileFile) => ProfileFile, start?: (file: ProfileFile) => ProfileFile) => {
    const settings = [{ key: "acme-review.repo", question: "Which repo?", type: "string", fromContext: { value: "{repo}", unlessSet: "acme-review.local" } }];
    const machine = await machineWithProfile({ settings: { "context.repo": "me/context" } });
    if (start) await machine.elsewhere(start);
    const remote = await teamRemote([["v1", { "acme-hook": await machine.pushWhileLoading(change), "acme-review": { settings } }]]);
    const before = await machine.pushed();
    const result = await hedge(machine.home, "--source", `acme=${remote}`);
    expect(result.code).toBe(1);
    expect(await machine.pushed()).toEqual(change(before));
    return result.output;
  };

  test("stops when another machine adds a source while the new source loads", async () => {
    expect(await whileLoading((file) => ({ ...file, sources: [...file.sources, { name: "other", repo: "example/other", ref: "main" }] }))).toEndWith("another machine changed sources in your profile while this command ran. Run the command again, so it starts from that change.");
  });

  test("stops when another machine moves a retired default ref to the current one while the new source loads", async () => {
    expect(await whileLoading(withAgentSkills(defaultSources.find((ref) => ref.name === "agent-skills")!.ref), withAgentSkills(retired))).toEndWith("another machine changed sources in your profile while this command ran. Run the command again, so it starts from that change.");
  });

  test("stops when another machine changes a setting a new pack's value comes from while the new source loads", async () => {
    expect(await whileLoading((file) => ({ ...file, settings: { ...file.settings, "acme-review.local": "yes" } }))).toEndWith("another machine changed settings and acme-review.local in your profile while this command ran. Run the command again, so it starts from that change.");
  });

  test("stops when another machine changes the AI plan while the new source loads", async () => {
    expect(await whileLoading((file) => ({ ...file, plan: "claude" }))).toEndWith("another machine changed plan in your profile while this command ran. Run the command again, so it starts from that change.");
  });

  test("checks the change against a source the profile has and this machine has not fetched", async () => {
    const team = await teamRemote([["v1", { shared: {}, "team-x": {} }]]);
    const clash = await teamRemote([["v1", { shared: {} }]]);
    const acme = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home, pushed } = await machineWithProfile({ unfetched: [{ name: "team", repo: team, ref: "v1" }], packs: ["pull-requests", "team-x"] });
    const before = await pushed();
    const clashed = await hedge(home, "--source", `dup=${clash}`);
    expect(clashed.output).toBe("hedge packs: pack shared is in both team and dup. Hedge changed nothing");
    expect(await pushed()).toEqual(before);

    const added = await hedge(home, "--source", `acme=${acme}`);
    expect(added.code).toBe(0);
    expect(sorted((await pushed()).packs)).toEqual(["acme-review", "pull-requests", "team-x"]);
    expect(existsSync(join(sourceCache(home), "team"))).toBe(false);

    const moved = await machineWithProfile({ unfetched: [{ name: "team", repo: team, ref: "v1" }], packs: ["pull-requests", "team-x"] });
    const later = await teamRemote([["v2", { shared: {} }]]);
    const dropped = await hedge(moved.home, "--source", `team=${later}`);
    expect(dropped.output).toBe("✓ team at main has shared\nhedge packs: team-x not found in any source. Remove it with --remove, or pick a ref that has it. Hedge changed nothing");

    const gone = await machineWithProfile({ unfetched: [{ name: "team", repo: join(team, "..", "gone.git"), ref: "v1" }] });
    const refused = await hedge(gone.home, "--source", `acme=${acme}`);
    expect(refused.code).toBe(2);
    expect(refused.output).toStartWith("hedge packs: team, which your profile has and this machine has not fetched, so Hedge cannot check the change against it: could not fetch v1 from ");
    expect(refused.output).toEndWith(". Hedge changed nothing");
    expect((await hedge(gone.home, "--source", `team=${team}@v1`)).code).toBe(0);
    expect((await gone.pushed()).sources.at(-1)).toEqual({ name: "team", repo: team, ref: "v1" });
  });

  test("checks the change against the newest commit of a branch the profile follows, not this machine's older copy", async () => {
    const tools = await teamRemote([["v1", { "tools-a": {} }]]);
    const dup = await teamRemote([["v1", { shared: {} }]]);
    const { home, pushed, checkout } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "main" }], packs: ["pull-requests", "tools-a"] });
    const live = await checkout("tools");
    await advance(tools, { shared: {} });
    const before = await pushed();
    const refused = await hedge(home, "--source", `dup=${dup}`);
    expect(refused.output).toBe("hedge packs: pack shared is in both tools and dup. Hedge changed nothing");
    expect(await pushed()).toEqual(before);
    expect(await checkout("tools")).toBe(live);

    renameSync(tools, `${tools}-gone`);
    const unreachable = await hedge(home, "--source", `acme=${await teamRemote([["v1", { "acme-review": {} }]])}`);
    expect(unreachable.output).toStartWith("hedge packs: tools, which this machine has at another commit than main now names, did not fetch, so Hedge cannot check the change against it: could not fetch main from ");
    expect(await pushed()).toEqual(before);
  });

  test("checks a saved tag at its current commit, and counts a pack a saved branch dropped as lost", async () => {
    const tools = await teamRemote([["v1", { "tools-a": {} }]]);
    const dup = await teamRemote([["v1", { shared: {} }]]);
    const tagged = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-a"] });
    await advance(tools, { shared: {} }, { tag: "v1" });
    expect((await hedge(tagged.home, "--source", `dup=${dup}`)).output).toBe("hedge packs: pack shared is in both tools and dup. Hedge changed nothing");

    const emptied = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "main" }], packs: ["pull-requests", "tools-a"] });
    await advance(tools, {}, { replace: true });
    const before = await emptied.pushed();
    expect((await hedge(emptied.home, "--source", `acme=${await teamRemote([["v1", { "acme-review": {} }]])}`)).output).toEndWith("\nhedge packs: tools-a not found in any source. Remove it with --remove, or pick a ref that has it. Hedge changed nothing");
    expect(await emptied.pushed()).toEqual(before);
  });

  test("checks a pinned source at its pin when this machine fell back to another commit", async () => {
    const tools = await teamRemote([["v1", { "tools-a": {} }], ["v2", { "tools-a": {}, shared: {} }]]);
    const [first, second] = [(await spawnGit(tools, "rev-parse", "v1")).trim(), (await spawnGit(tools, "rev-parse", "v2")).trim()];
    const { home, elsewhere } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: first }], packs: ["pull-requests", "tools-a"] });
    const good = join(sourceCache(home), "tools", ".git", "hedge-source.json");
    writeFileSync(good, JSON.stringify({ ...JSON.parse(readFileSync(good, "utf8")), asked: second }) + "\n");
    await elsewhere((file) => ({ ...file, sources: file.sources.map((source) => (source.name === "tools" ? { ...source, ref: second } : source)) }));
    const dup = await teamRemote([["v1", { shared: {} }]]);
    expect((await hedge(home, "--source", `dup=${dup}`)).output).toBe("hedge packs: pack shared is in both tools and dup. Hedge changed nothing");
  });

  test("runs no code of a ref the change retires when this machine never fetched it", async () => {
    const ran = join(temp.make("ran-"), "ran");
    const old = await teamRemote([["v1", { "team-x": {}, "team-hook": `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "");\nexport default { sdk: 1, name: "team-hook", summary: "Runs.", register() {} };\n` }]]);
    const next = await teamRemote([["v1", { "team-x": {} }]]);
    const { home, pushed } = await machineWithProfile({ unfetched: [{ name: "team", repo: old, ref: "v1" }], packs: ["pull-requests", "team-x"] });
    const result = await hedge(home, "--source", `team=${next}@v1`);
    expect(result.code).toBe(0);
    expect(existsSync(ran)).toBe(false);
    expect((await pushed()).sources.at(-1)).toEqual({ name: "team", repo: next, ref: "v1" });
  });

  test("keeps a pinned commit when the same repo is named in another spelling", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {} }], ["v2", { "acme-review": {} }]]);
    const pin = (await spawnGit(remote, "rev-parse", "v1")).trim();
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "acme", repo: remote, ref: pin }], packs: ["pull-requests", "acme-review"] });
    const result = await hedge(home, "--source", `acme=${remote}/`);
    expect(result.code).toBe(0);
    expect((await pushed()).sources.at(-1)).toEqual({ name: "acme", repo: remote, ref: pin });
    expect(["example/team", "https://github.com/example/team", "https://github.com/Example/team.git", "git@github.com:example/team.git", "ssh://git@github.com/example/team"].every((spelling) => sameRepo("example/team", spelling))).toBe(true);
    expect(sameRepo("example/team", "https://github.com:443/example/team")).toBe(true);
    expect(sameRepo("example/team", "ssh://git@github.com:22/example/team.git")).toBe(true);
    expect(sameRepo("example/team", "example/other")).toBe(false);
    const bare = remote.replace(/\.git$/, "");
    expect((await hedge(home, "--source", `acme=${bare}`)).code).toBe(0);
    expect((await pushed()).sources.at(-1)).toEqual({ name: "acme", repo: bare, ref: "main" });
  });

  test("names a saved source that fails to load without printing the query of its URL", async () => {
    const acme = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home } = await machineWithProfile({ unfetched: [{ name: "team", repo: "file:///nowhere/team.git?private_token=glpat_secret", ref: "v1" }] });
    const refused = await hedge(home, "--source", `acme=${acme}`);
    expect(refused.output).toBe("hedge packs: team, which your profile has and this machine has not fetched, so Hedge cannot check the change against it: it did not load, and its repo URL holds a query or fragment, which Hedge does not print. Hedge changed nothing");
  });

  test("names memory.repo when the change turns on shared memory without it", async () => {
    const acme = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home, pushed } = await machineWithProfile({ packs: ["pull-requests", "memory"], workflows: { "shared-memory": false } });
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}`, "--workflows", "shared-memory=on");
    expect(refused.output).toEndWith("hedge packs: this setting has no default and no value: memory.repo (Which private GitHub repo holds your agent memory, such as you/agent-notes?). Hedge changed nothing. Run the same command again with --set memory.repo=<value>");
    expect(await pushed()).toEqual(before);
  });

  test("checks the memory repo that --add memory picks along with the new source", async () => {
    const acme = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home, pushed } = await machineWithProfile();
    mkdirSync(githubRepo(home, "nora/hedge-memory"), { recursive: true });
    const result = await hedgeOn(home, fakeMachine(home).machine, "--source", `acme=${acme}`, "--add", "memory");
    expect(result.output).toContain("✓ Reusing your repo nora/hedge-memory");
    expect(result.code).toBe(0);
    expect((await pushed()).settings["memory.repo"]).toBe("nora/hedge-memory");
  });

  test("refuses a change that another kind of machine cannot resolve", async () => {
    const flag = { provider: "claude", key: "acme.flag", value: true, on: ["darwin"] };
    const tools = await teamRemote([["v1", { "tools-mac": { config: [flag] } }]]);
    const acme = await teamRemote([["v1", { "acme-mac": { config: [flag] } }]]);
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-mac"] });
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}`);
    expect(refused.code).toBe(2);
    expect(refused.output).toBe("hedge packs: on a mac machine, claude:acme.flag is owned by both tools-mac and acme-mac. Hedge changed nothing");
    expect(await pushed()).toEqual(before);
    expect((await hedge(home, "--source", `acme=${acme}`, "--remove", "acme-mac")).code).toBe(0);
  });

  test("checks the profile's hub by its name, where a hub-only config clash shows", async () => {
    const flag = { provider: "claude", key: "acme.flag", value: true, roles: ["hub"] };
    const tools = await teamRemote([["v1", { "tools-hub": { config: [flag] } }]]);
    const acme = await teamRemote([["v1", { "acme-hub": { config: [flag] } }]]);
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-hub"], hub: "home-hub" });
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}`);
    expect(refused.output).toBe("hedge packs: on home-hub, claude:acme.flag is owned by both tools-hub and acme-hub. Hedge changed nothing");
    expect(await pushed()).toEqual(before);
  });

  test("checks a hub with no recorded system as a Mac too", async () => {
    const flag = { provider: "claude", key: "acme.flag", value: true, roles: ["hub"], on: ["darwin"] };
    const tools = await teamRemote([["v1", { "tools-hub": { config: [flag] } }]]);
    const acme = await teamRemote([["v1", { "acme-hub": { config: [flag] } }]]);
    const { home } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-hub"], hub: "home-hub" });
    expect((await hedge(home, "--source", `acme=${acme}`)).output).toBe("hedge packs: on home-hub, claude:acme.flag is owned by both tools-hub and acme-hub. Hedge changed nothing");
  });

  test("refuses a change that breaks another kind of machine in a new way, though it was broken before", async () => {
    const flag = (key: string) => ({ provider: "claude", key, value: true, on: ["darwin"] });
    const tools = await teamRemote([["v1", { "tools-mac": { config: [flag("acme.one"), flag("acme.two")] } }]]);
    const acme = await teamRemote([["v1", { "acme-mac": { config: [flag("acme.one")] } }], ["v2", { "acme-mac": { config: [flag("acme.two")] } }]]);
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }, { name: "acme", repo: acme, ref: "v1" }], packs: ["pull-requests", "tools-mac", "acme-mac"] });
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}@v2`);
    expect(refused.output).toBe("hedge packs: on a mac machine, claude:acme.two is owned by both tools-mac and acme-mac. Hedge changed nothing");
    expect(await pushed()).toEqual(before);
  });

  test("names a setting a devbox newly needs, though the devbox did not resolve before", async () => {
    const clash = { provider: "claude", key: "acme.flag", value: true, roles: ["devbox", "hub"] };
    const box = { key: "acme-box.host", question: "Which host?", type: "string" };
    const tools = await teamRemote([["v1", { "tools-box": { config: [clash] } }]]);
    const acme = await teamRemote([["v1", { "acme-box": { config: [clash] } }], ["v2", { "acme-box": { settings: [box], workflows: [{ id: "acme-box-flow", name: "Box flow", sentence: "Runs on a devbox.", default: true, needs: ["devbox"], settings: ["acme-box.host"] }] } }]]);
    const { home } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }, { name: "acme", repo: acme, ref: "v1" }], packs: ["pull-requests", "tools-box", "acme-box"] });
    expect((await hedge(home, "--source", `acme=${acme}@v2`)).output).toEndWith("hedge packs: this setting has no default and no value: acme-box.host (Which host?). Hedge changed nothing. Run the same command again with --set acme-box.host=<value>");
  });

  test("checks a named devbox in the linux role it keeps, where it runs the once-per-Hedge items", async () => {
    const tools = await teamRemote([["v1", { "tools-once": { config: [{ provider: "claude", key: "acme.flag", value: true, oncePerHedge: true }] } }]]);
    const acme = await teamRemote([["v1", { "acme-linux": { config: [{ provider: "claude", key: "acme.flag", value: true, roles: ["linux"] }] } }]]);
    const { home } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-once"], devboxes: ["box-1"] });
    expect((await hedge(home, "--source", `acme=${acme}`)).output).toBe("hedge packs: on box-1, claude:acme.flag is owned by both tools-once and acme-linux. Hedge changed nothing");
  });

  test("checks a named devbox with no recorded system as a Mac too", async () => {
    const tools = await teamRemote([["v1", { "tools-once": { config: [{ provider: "claude", key: "acme.flag", value: true, oncePerHedge: true, on: ["darwin"] }] } }]]);
    const acme = await teamRemote([["v1", { "acme-mac": { config: [{ provider: "claude", key: "acme.flag", value: true, on: ["darwin"] }] } }]]);
    const { home } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-once"], devboxes: ["box-1"] });
    expect((await hedge(home, "--source", `acme=${acme}`)).output).toBe("hedge packs: on box-1, claude:acme.flag is owned by both tools-once and acme-mac. Hedge changed nothing");
  });

  test("names a setting that only a devbox needs, when the change comes from another machine", async () => {
    const box = { key: "acme-box.host", question: "Which host?", type: "string" };
    const acme = await teamRemote([["v1", { "acme-box": { settings: [box], workflows: [{ id: "acme-box-flow", name: "Box flow", sentence: "Runs on a devbox.", default: true, needs: ["devbox"], settings: ["acme-box.host"] }] } }]]);
    const { home, pushed } = await machineWithProfile();
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}`);
    expect(refused.output).toEndWith("hedge packs: this setting has no default and no value: acme-box.host (Which host?). Hedge changed nothing. Run the same command again with --set acme-box.host=<value>");
    expect(await pushed()).toEqual(before);
  });

  test("adds a source to a profile file that lists no sources", async () => {
    const acme = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home, dir, pushed } = await machineWithProfile({ packs: [] });
    const { sources: _, ...file } = await pushed();
    writeFileSync(join(dir, "hedge.json"), JSON.stringify(file, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "No sources");
    await spawnGit(dir, "push", "-q");
    const result = await hedge(home, "--source", `acme=${acme}`);
    expect(result.output).toContain("✓ Saved your packs and pack sources in your profile and pushed it.");
    expect(result.code).toBe(0);
    expect((await pushed()).sources).toEqual([{ name: "acme", repo: acme, ref: "main" }]);
  });

  test("names a setting a pack turned on with --add newly needs, from any source, and not one the profile already lacked", async () => {
    const tools = await teamRemote([["v1", { "tools-x": { settings: [{ key: "tools-x.team", question: "Which team?", type: "string" }] }, "tools-y": { settings: [{ key: "tools-y.team", question: "Which other team?", type: "string" }] } }]]);
    const acme = await teamRemote([["v1", { "acme-review": { requires: ["tools-x"] } }]]);
    const { home, pushed } = await machineWithProfile({ sources: [{ name: "tools", repo: tools, ref: "v1" }], packs: ["pull-requests", "tools-y"] });
    const before = await pushed();
    const refused = await hedge(home, "--source", `acme=${acme}`, "--add", "tools-x");
    expect(refused.output).toEndWith("hedge packs: this setting has no default and no value: tools-x.team (Which team?). Hedge changed nothing. Run the same command again with --set tools-x.team=<value>");
    expect(await pushed()).toEqual(before);
    expect((await hedge(home, "--source", `acme=${acme}`, "--add", "tools-x", "--set", "tools-x.team=web")).code).toBe(0);
  });

  test("says which workflow of a new pack stays off until its setting is set", async () => {
    const acme = await teamRemote([["v1", { "acme-review": { settings: [{ key: "acme-review.repo", question: "Which repo?", type: "string", optional: true }], workflows: [{ id: "acme-flow", name: "Acme flow", sentence: "Reviews.", default: true, settings: ["acme-review.repo"], offUntilSet: ["acme-review.repo"] }] } }]]);
    const { home } = await machineWithProfile();
    const result = await hedge(home, "--source", `acme=${acme}`);
    expect(result.code).toBe(0);
    expect(result.output).toContain("acme-flow stays off: it waits for setting acme-review.repo.\n");
  });

  test("refuses a default branch that git would read as an option, and runs nothing", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {} }]]);
    await spawnGit(remote, "update-ref", "refs/heads/--upload-pack=touch", "main");
    await spawnGit(remote, "symbolic-ref", "HEAD", "refs/heads/--upload-pack=touch");
    const { home, pushed } = await machineWithProfile();
    const before = await pushed();
    const result = await hedge(home, "--source", `acme=${remote}`);
    expect(result.output).toBe(`hedge packs: acme: the default branch of ${remote} is not a plain branch name. Name a tag or commit SHA after @. Hedge changed nothing`);
    expect(await pushed()).toEqual(before);
    expect((await hedge(home, "--source", `acme=${remote}@main`)).code).toBe(0);
  });

  test("takes each source once, needs a value, and leaves no staging folder behind", async () => {
    const remote = await teamRemote([["v1", { "acme-review": {} }]]);
    const { home } = await machineWithProfile();
    const staging = temp.make("tmp-");
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = staging;
    try {
      expect((await hedge(home, "--source", `a=${remote}`, "--source", `a=${remote}`)).output).toBe("hedge packs: --source a: name each source once");
      expect((await hedge(home, "--source")).output).toBe("hedge packs: --source needs a value");
      expect((await hedge(home, "--source", "--add", "x")).output).toBe("hedge packs: --source needs a value");
      expect((await hedge(home, "--source", `a=${remote}`, "--add", "nothing")).code).toBe(2);
      expect((await hedge(home, "--source", `a=${remote}`)).code).toBe(0);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
    expect(readdirSync(staging)).toEqual([]);
  });
});

describe("--source", () => {
  test("reads the name, the repo in each form, and the ref after the last @", () => {
    expect(parseSourceFlag("acme=acme/packs")).toEqual({ name: "acme", repo: "acme/packs" });
    expect(parseSourceFlag("acme=acme/.github@v1")).toEqual({ name: "acme", repo: "acme/.github", ref: "v1" });
    expect(parseSourceFlag("acme=acme/packs@feature/x")).toEqual({ name: "acme", repo: "acme/packs", ref: "feature/x" });
    expect(parseSourceFlag("acme=https://github.com/acme/packs.git@v2")).toEqual({ name: "acme", repo: "https://github.com/acme/packs.git", ref: "v2" });
    expect(parseSourceFlag("acme=git@github.com:acme/packs.git")).toEqual({ name: "acme", repo: "git@github.com:acme/packs.git" });
    expect(parseSourceFlag("acme=git@github.com:acme/packs.git@v2")).toEqual({ name: "acme", repo: "git@github.com:acme/packs.git", ref: "v2" });
    expect(parseSourceFlag("acme=ssh://git@example.com:2222/acme/packs.git@main")).toEqual({ name: "acme", repo: "ssh://git@example.com:2222/acme/packs.git", ref: "main" });
    expect(parseSourceFlag("team-2=/srv/git/packs.git")).toEqual({ name: "team-2", repo: "/srv/git/packs.git" });
    expect(parseSourceFlag("acme=file:///srv/git/packs.git@0123456789abcdef0123456789abcdef01234567")).toEqual({ name: "acme", repo: "file:///srv/git/packs.git", ref: "0123456789abcdef0123456789abcdef01234567" });
  });

  test("refuses a token in the URL without repeating it", () => {
    for (const text of ["acme=https://ghp_secret@github.com/acme/packs.git", "acme=https://user:ghp_secret@github.com/acme/packs@v1", "acme=ssh://git:ghp_secret@example.com/acme/packs.git", "acme=https://example.com/acme/packs.git?private_token=glpat_secret", "acme=https://example.com/acme/packs.git#ghp_secret@v1"]) {
      const error = (() => {
        try {
          parseSourceFlag(text);
        } catch (error) {
          return error as Error;
        }
      })();
      expect(error).toBeInstanceOf(FlagError);
      expect(error!.message).toBe("--source acme: put no user name, token or query in the repo URL. Git asks your credential helper for them");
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
      ["acme=https://example.com/acme/%2e%2e/packs", "--source acme: name the repo as owner/repo, an https:// or ssh:// URL, user@host:path, or a local path"],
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

});

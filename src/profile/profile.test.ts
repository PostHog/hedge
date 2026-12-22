import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProfileFile } from "../pack/types.ts";
import { defaultSources } from "../setup/defaults.ts";
import { gitEnv, isolateGit, spawnGit, template, tempDirs } from "../testing/git.ts";
import { isMacMember, linuxMembers, loadMachine, loadProfile, macNodeHub, picksTurnOn, ProfileError, pushFailed, saveAnswers, saveMachine, thisMachine } from "./profile.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const profile: ProfileFile = {
  schema: 1,
  engine: { repo: "PostHog/hedge", ref: "v0.1.0", channel: "release" },
  sources: [],
  packs: ["orchestration"],
  plan: "both",
  settings: {},
  workflows: {},
};

const profileRepos = new Map<string, (target: string) => Promise<string>>();

function profileRepo(file: unknown = profile) {
  const text = JSON.stringify(file, null, 2) + "\n";
  const built = profileRepos.get(text) ?? template(async (dir) => {
    await spawnGit(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "hedge.json"), text);
    await spawnGit(dir, "add", ".");
    await spawnGit(dir, "commit", "-q", "-m", "Start");
  });
  profileRepos.set(text, built);
  return built(temp.make("profile-"));
}

describe("profile", () => {
  test("a machine takes the kind of the system it runs on, whatever its saved role says, and a saved hub stays the hub", () => {
    expect(thisMachine({ schema: 1, role: "linux", name: "laptop" }, "darwin", {})).toEqual({ schema: 1, role: "mac", os: "darwin", name: "laptop" });
    expect(thisMachine({ schema: 1, role: "mac", name: "box" }, "linux", {})).toEqual({ schema: 1, role: "linux", os: "linux", name: "box" });
    expect(thisMachine({ schema: 1, role: "devbox", os: "darwin", name: "box" }, "linux", {})).toEqual({ schema: 1, role: "devbox", os: "linux", name: "box" });
    expect(thisMachine({ schema: 1, role: "hub", name: "laptop" }, "darwin", {})).toEqual({ schema: 1, role: "hub", os: "darwin", name: "laptop" });
  });

  test("loads the systems a profile records for its hubs, and refuses one that is not an SSH name mapped to darwin or linux", async () => {
    expect((await loadProfile(await profileRepo({ ...profile, hub: "my-mac", systems: { "my-mac": "darwin", "old-hub": "linux" } }))).systems).toEqual({ "my-mac": "darwin", "old-hub": "linux" });
    for (const systems of [["darwin"], { "my-mac": "windows" }, { "two words": "linux" }, { "my-mac": 1 }]) await expect(loadProfile(await profileRepo({ ...profile, systems }))).rejects.toThrow("systems must map SSH names to darwin or linux");
  });

  test("records each member's system, and reads a member from before the record as Linux", async () => {
    const recorded = await loadProfile(await profileRepo({ ...profile, hub: "hub-1", devboxes: ["laptop", "node-1", "hub-1"], systems: { laptop: "darwin", "hub-1": "linux" } }));
    expect(recorded.systems).toEqual({ laptop: "darwin", "hub-1": "linux" });
    expect(linuxMembers(recorded)).toEqual(["node-1", "hub-1"]);
    expect(macNodeHub(recorded, "laptop")).toBe("hub-1");
    expect([macNodeHub(recorded, "node-1"), macNodeHub(recorded, "hub-1"), macNodeHub(recorded, undefined)]).toEqual([undefined, undefined, undefined]);
    const legacy = await loadProfile(await profileRepo({ ...profile, hub: "hub-1", devboxes: ["laptop", "constructor"] }));
    expect(legacy.systems).toBeUndefined();
    expect(linuxMembers(legacy)).toEqual(["laptop", "constructor"]);
    expect(macNodeHub(legacy, "laptop")).toBeUndefined();
    expect(isMacMember({ hub: "my-mac", devboxes: ["my-mac"], systems: { "my-mac": "darwin" } }, "my-mac")).toBe(false);
    expect(macNodeHub({ devboxes: ["laptop"], systems: { laptop: "darwin" } }, "laptop")).toBeUndefined();
  });

  test("rejects a schema it does not know", async () => {
    const dir = await profileRepo({ ...profile, schema: 3 });
    expect(loadProfile(dir)).rejects.toThrow(new ProfileError(`${join(dir, "hedge.json")}: unknown schema 3`));
  });

  test("loads about-me.md when it exists", async () => {
    const dir = await profileRepo();
    writeFileSync(join(dir, "about-me.md"), "I like small PRs.\n");
    expect((await loadProfile(dir)).aboutMe).toBe("I like small PRs.\n");
  });

  test("keeps answers it was not given", async () => {
    const dir = await profileRepo({ ...profile, settings: { "orchestration.tracker": "me/hedge-profile" } });
    await saveAnswers(dir, { plan: "claude" });
    const saved = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
    expect(saved).toMatchObject({ plan: "claude", settings: { "orchestration.tracker": "me/hedge-profile" } });
  });
});

describe("a source pinned by an older engine default", () => {
  const retired = [
    { name: "agent-skills", repo: "Silthus/agent-skills", ref: "997eb88e03cb322941f387ab577207335d77c414" },
    { name: "agent-skills", repo: "Silthus/agent-skills", ref: "6595e9ffecd03afdede25947d8d09361026cda92" },
    { name: "agent-skills", repo: "Silthus/agent-skills", ref: "f699760221f6f7dc17495590283977aefda2ecbc" },
    { name: "agent-skills", repo: "Silthus/agent-skills", ref: "1b7330a7f1efb3809d54f4940a687fa45185c684" },
    { name: "agent-skills", repo: "Silthus/agent-skills", ref: "d5c4315a1dcd81e79dffb59eb9168c7fd97a5ed6" },
  ];
  const current = defaultSources.find((source) => source.name === "agent-skills")!;

  test("follows the current default pin", async () => {
    for (const source of retired) {
      const dir = await profileRepo({ ...profile, sources: [source] });
      expect((await loadProfile(dir)).sources).toEqual([current]);
    }
  });

  test("moves a profile on an earlier default pin to the current default pin", async () => {
    for (const ref of ["9713b08d301b842be2d212e4f5eca304bcb5ef65", "0ac25c4d831d4c4fa7ea1787fd9d255a8f7bde1a", "23523e177e06d451584a28a2aeec097b26d1bc34", "48da841bccb84998bdba544b962792ffbf1848b5", "40a75848c12ecabed44f3e918241c17c5be476dc", "1412a75a2162931c08aff66e9c6b807c1d62fe7f", "0e872bd2f2955242639b9ae0a2502673df4902bc", "6fb60439c8edffd24948d146727e0189f7dcff15", "1dc9c8e74c382cee7ecabb2187ddde93a794d4c7", "55a57966df0edd78b4d96c44a0d9486c13a69947", "a1cd105a1d2fd78dd3d6c40138697e5477537c06", "012fa877079248614f9dfdfdeee8fe7557577fda", "f6e69dea6f4415e38bec8f3352f0a472f50c4b23", "1adad8aafc32ea21a5bc90b033c9f96cf22ab3f9"]) {
      const previous = { name: "agent-skills", repo: "Silthus/agent-skills", ref };
      const dir = await profileRepo({ ...profile, sources: [previous] });
      expect((await loadProfile(dir)).sources).toEqual([{ ...previous, ref: "40b98c30004b1add73fc72532c59c14757954421" }]);
    }
  });

  test("moves a retired default pin whose repository is spelled in another case", async () => {
    const previous = { name: "agent-skills", repo: "silthus/agent-skills", ref: "1412a75a2162931c08aff66e9c6b807c1d62fe7f" };
    const dir = await profileRepo({ ...profile, sources: [previous] });
    expect((await loadProfile(dir)).sources).toEqual([{ ...previous, ref: current.ref }]);
  });

  test("keeps a pin the person chose, and a source of the same name from another repo", async () => {
    const chosen = { ...retired[0]!, ref: "main" };
    const pinned = { ...chosen, ref: "36d188367fe62b98b6f8de17e8d6eb442a5a3e01" };
    const fork = { ...retired[0]!, repo: "someone/agent-skills" };
    expect((await loadProfile(await profileRepo({ ...profile, sources: [chosen] }))).sources).toEqual([chosen]);
    expect((await loadProfile(await profileRepo({ ...profile, sources: [pinned] }))).sources).toEqual([pinned]);
    expect((await loadProfile(await profileRepo({ ...profile, sources: [fork] }))).sources).toEqual([fork]);
  });
});

describe("a pick that turns its main workflow on", () => {
  const older = { ...profile, packs: ["slack", "guards", "memory", "incident-io"], workflows: { "shell-guards": true } };

  test("leaves that workflow off in an older profile that never set it, writes that once at the next save, and then keeps the person's choice", async () => {
    const dir = await profileRepo(older);
    const kept = { "shell-guards": true, "slack-thread": false, "page-owner": false, "context-library": false, "package-age": false };
    expect(await loadProfile(dir)).toMatchObject({ workflows: kept, migrations: [picksTurnOn] });
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"))).toEqual(older);
    await saveAnswers(dir, { plan: "claude" });
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"))).toMatchObject({ plan: "claude", workflows: kept, migrations: [picksTurnOn] });
    await saveAnswers(dir, { workflows: { ...kept, "slack-thread": true } });
    expect((await loadProfile(dir)).workflows).toEqual({ ...kept, "slack-thread": true });
  });

  test("leaves a workflow the profile already set, and a pack it does not list, as they are", async () => {
    const dir = await profileRepo({ ...profile, packs: ["slack"], workflows: { "slack-thread": true } });
    expect((await loadProfile(dir)).workflows).toEqual({ "slack-thread": true });
  });

  test("turns a workflow that moved to another pack off once, when the profile does not list the pack it came from", async () => {
    const moved = { ...profile, packs: ["pull-requests", "hub", "memory"], workflows: { "quality-loop": true, "pr-digest": true, "provider-recovery": true, "context-library": true } };
    expect((await loadProfile(await profileRepo(moved))).workflows).toEqual({ "quality-loop": false, "pr-digest": false, "provider-recovery": false, "context-library": false });
    const listed = { ...moved, packs: ["pull-requests", "orchestration", "hub", "recovery", "memory", "context-library"] };
    expect((await loadProfile(await profileRepo(listed))).workflows).toEqual(listed.workflows);
  });

  test("keeps every choice when the base engine saves the profile in between, which drops off values and keeps the migration mark", async () => {
    const dir = temp.make("profile-");
    await spawnGit(dir, "init", "-q", "-b", "main");
    await saveAnswers(dir, { ...profile, packs: ["slack", "guards"] });
    await saveAnswers(dir, { workflows: { ...(await loadProfile(dir)).workflows, "shell-guards": false } });
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
    const baseSave = { ...file, packs: [...file.packs, "incident-io"], workflows: Object.fromEntries(Object.entries(file.workflows).filter(([, on]) => on)) };
    writeFileSync(join(dir, "hedge.json"), JSON.stringify(baseSave, null, 2) + "\n");
    expect((await loadProfile(dir)).workflows).toEqual({ "slack-thread": true, "shell-guards": false, "package-age": true, "page-owner": false });
    await saveAnswers(dir, { workflows: { ...(await loadProfile(dir)).workflows, "page-owner": true } });
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")).workflows).toEqual({ "slack-thread": true, "shell-guards": false, "package-age": true, "page-owner": true });
  });

  test("leaves a damaged profile for the check to refuse", async () => {
    expect(loadProfile(await profileRepo({ ...profile, packs: ["guards"], workflows: [] }))).rejects.toThrow("workflows must map ids to true or false");
    expect(loadProfile(await profileRepo({ ...profile, packs: ["guards"], migrations: "picks-turn-on" }))).rejects.toThrow("migrations must list names");
  });


  test("turns the workflow on in a profile that a new setup starts", async () => {
    const dir = temp.make("profile-");
    await spawnGit(dir, "init", "-q", "-b", "main");
    await saveAnswers(dir, { ...profile, packs: ["slack", "guards"] });
    expect(await loadProfile(dir)).toMatchObject({ packs: ["slack", "guards"], workflows: { "slack-thread": true, "shell-guards": true, "package-age": true }, migrations: [picksTurnOn] });
  });

  test("turns the workflow on in a profile whose first save names packs and no workflows", async () => {
    const dir = temp.make("profile-");
    await spawnGit(dir, "init", "-q", "-b", "main");
    await saveAnswers(dir, { schema: 1, engine: profile.engine, sources: [], packs: ["slack", "guards"], plan: "both", settings: {} });
    expect(await loadProfile(dir)).toMatchObject({ packs: ["slack", "guards"], workflows: { "slack-thread": true, "shell-guards": true, "package-age": true }, migrations: [picksTurnOn] });
  });
});

describe("saving answers", () => {
  test("commits only hedge.json and leaves other staged files staged", async () => {
    const dir = await profileRepo();
    writeFileSync(join(dir, "notes.txt"), "private\n");
    await spawnGit(dir, "add", "notes.txt");
    await saveAnswers(dir, { plan: "claude" });
    expect(await spawnGit(dir, "show", "--name-only", "--format=", "HEAD")).toBe("hedge.json");
    expect(await spawnGit(dir, "diff", "--cached", "--name-only")).toBe("notes.txt");
  });

  test("merges settings key by key", async () => {
    const dir = await profileRepo({ ...profile, settings: { "team.one": 1, "team.two": 2 } });
    await saveAnswers(dir, { settings: { "team.one": 3 } });
    expect((await loadProfile(dir)).settings).toEqual({ "team.one": 3, "team.two": 2 });
  });

  test("refuses to rewrite a profile of an unknown schema", async () => {
    const dir = await profileRepo({ ...profile, schema: 9 });
    expect(saveAnswers(dir, { plan: "claude" })).rejects.toThrow("unknown schema 9");
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")).schema).toBe(9);
  });

  test("fails when Git cannot stage hedge.json", async () => {
    const dir = await profileRepo();
    await spawnGit(dir, "rm", "-q", "--cached", "hedge.json");
    writeFileSync(join(dir, ".gitignore"), "hedge.json\n");
    await spawnGit(dir, "add", ".gitignore");
    await spawnGit(dir, "commit", "-q", "-m", "Ignore");
    expect(saveAnswers(dir, { plan: "claude" })).rejects.toThrow("could not stage hedge.json");
  });

  test("pushes when asked, even when nothing changed", async () => {
    const remote = temp.make("remote-");
    await spawnGit(remote, "init", "-q", "--bare", "-b", "main");
    const dir = await profileRepo();
    await spawnGit(dir, "remote", "add", "origin", remote);
    await spawnGit(dir, "push", "-q", "-u", "origin", "main");
    await saveAnswers(dir, { plan: "claude" });
    await saveAnswers(dir, { plan: "claude" }, { push: true });
    expect(await spawnGit(remote, "rev-parse", "main")).toBe(await spawnGit(dir, "rev-parse", "HEAD"));
  });

  async function profileBehind() {
    const remote = temp.make("remote-");
    await spawnGit(remote, "init", "-q", "--bare", "-b", "main");
    const dir = await profileRepo();
    await spawnGit(dir, "remote", "add", "origin", remote);
    await spawnGit(dir, "push", "-q", "-u", "origin", "main");
    const other = temp.make("other-");
    await spawnGit(other, "clone", "-q", remote, ".");
    const elsewhere = async (change: (file: Record<string, unknown>) => Record<string, unknown>) => {
      const file = JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"));
      writeFileSync(join(other, "hedge.json"), JSON.stringify(change(file), null, 2) + "\n");
      await spawnGit(other, "commit", "-q", "-am", "Elsewhere");
      await spawnGit(other, "push", "-q");
    };
    return { dir, remote, other, elsewhere };
  }

  test("takes what another machine pushed before it saves, so a change here keeps the hub named on the hub", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    await elsewhere((file) => ({ ...file, hub: "coder.hedge-hub" }));
    await saveAnswers(dir, { packs: ["hub"] }, { push: true });
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json"))).toMatchObject({ hub: "coder.hedge-hub", packs: ["hub"] });
    expect(await spawnGit(remote, "rev-parse", "main")).toBe(await spawnGit(dir, "rev-parse", "HEAD"));
  });

  test("a change computed before another machine pushed the same answer refuses to replace it, and says to run the command again", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    const loaded = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, packs: [...(file.packs as string[]), "memory"] }));
    const error = await saveAnswers(dir, { packs: [...loaded.packs, "hub"] }, { push: true }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${dir}: another machine changed packs in your profile while this command ran. Run the command again, so it starts from that change.`);
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).packs).toEqual(["orchestration", "memory"]);
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a change decided on a key it does not save refuses when another machine changed that key, also after a pull here took that change before the save", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    const decided = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, hub: "node-1" }));
    await spawnGit(dir, "pull", "-q", "--rebase");
    const error = await saveAnswers(dir, { devboxes: [] }, { push: true, decidedOn: { profile: decided, keys: ["hub"] } }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${dir}: another machine changed hub in your profile while this command ran. Run the command again, so it starts from that change.`);
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json"))).not.toHaveProperty("devboxes");
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a change decided on the profile refuses when another machine changed a key it saves, also after a pull here took that change before the save", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    const listed = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, devboxes: ["node-2"] }));
    await spawnGit(dir, "pull", "-q", "--rebase");
    const error = await saveAnswers(dir, { devboxes: ["node-1"] }, { push: true, decidedOn: { profile: listed } }).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(`${dir}: another machine changed devboxes in your profile while this command ran. Run the command again, so it starts from that change.`);
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).devboxes).toEqual(["node-2"]);
  });

  test("a change decided on the profile saves when another machine only reordered a saved key, also after a pull here took that change", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    await elsewhere((file) => ({ ...file, workflows: { "first-flow": true, "second-flow": false } }));
    await spawnGit(dir, "pull", "-q", "--rebase");
    const decided = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, workflows: { "second-flow": false, "first-flow": true } }));
    await spawnGit(dir, "pull", "-q", "--rebase");
    await saveAnswers(dir, { workflows: { ...decided.workflows, "third-flow": true } }, { push: true, decidedOn: { profile: decided } });
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).workflows).toEqual({ "first-flow": true, "second-flow": false, "third-flow": true });
  });

  test("a change decided on the profile refuses a pulled profile file that holds null as one that does not load", async () => {
    const { dir, other } = await profileBehind();
    const decided = await loadProfile(dir);
    writeFileSync(join(other, "hedge.json"), "null\n");
    await spawnGit(other, "commit", "-q", "-am", "Empty the profile");
    await spawnGit(other, "push", "-q");
    const error = await saveAnswers(dir, { devboxes: ["node-1"] }, { push: true, decidedOn: { profile: decided } }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${join(dir, "hedge.json")}: unknown schema undefined`);
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a change decided on the profile refuses when another machine removed the profile, and writes nothing", async () => {
    const { dir, remote, other } = await profileBehind();
    const decided = await loadProfile(dir);
    await spawnGit(other, "rm", "-q", "hedge.json");
    await spawnGit(other, "commit", "-q", "-m", "Remove the profile");
    await spawnGit(other, "push", "-q");
    const error = await saveAnswers(dir, { settings: { "team.one": 1 } }, { push: true, decidedOn: { profile: decided } }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${dir}: another machine removed your profile while this command ran. Run the command again, so it starts from that change.`);
    expect(await spawnGit(remote, "ls-tree", "--name-only", "main")).toBe("");
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a change decided on one setting refuses when another machine changed that setting, and saves over a change to any other setting", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    const decided = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, settings: { "team.other": 1 } }));
    await saveAnswers(dir, { settings: { "team.one": 1 } }, { push: true, decidedOn: { profile: decided, settings: ["hub.alias"] } });
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).settings).toEqual({ "team.other": 1, "team.one": 1 });

    const raced = await profileBehind();
    const before = await loadProfile(raced.dir);
    await raced.elsewhere((file) => ({ ...file, settings: { "team.other": 1, "hub.alias": "node-1" } }));
    const error = await saveAnswers(raced.dir, { packs: ["hub"], settings: { "team.one": 2 } }, { push: true, decidedOn: { profile: before, settings: ["team.one", "hub.alias"] } }).catch((caught: Error) => caught);
    expect((error as Error).message).toBe(`${raced.dir}: another machine changed hub.alias in your profile while this command ran. Run the command again, so it starts from that change.`);
    expect(JSON.parse(await spawnGit(raced.remote, "show", "main:hedge.json"))).toMatchObject({ packs: ["orchestration"], settings: { "team.other": 1, "hub.alias": "node-1" } });
  });

  test("a change decided on the profile refuses a pulled profile that does not load, and writes nothing", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    const decided = await loadProfile(dir);
    await elsewhere((file) => ({ ...file, plan: "none" }));
    const error = await saveAnswers(dir, { devboxes: ["node-1"] }, { push: true, decidedOn: { profile: decided } }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain("plan must be claude, codex, or both");
    expect(await spawnGit(dir, "rev-parse", "HEAD")).toBe(await spawnGit(remote, "rev-parse", "main"));
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a save after another machine renamed fleet.json to hedge.json lands in hedge.json, keeps the systems it added, and leaves no fleet.json", async () => {
    const remote = temp.make("remote-");
    await spawnGit(remote, "init", "-q", "--bare", "-b", "main");
    const dir = temp.make("profile-");
    await spawnGit(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "fleet.json"), JSON.stringify({ ...profile, devboxes: ["node-1"], systems: { "node-1": "linux" } }, null, 2) + "\n");
    await spawnGit(dir, "add", ".");
    await spawnGit(dir, "commit", "-q", "-m", "Start");
    await spawnGit(dir, "remote", "add", "origin", remote);
    await spawnGit(dir, "push", "-q", "-u", "origin", "main");
    const loaded = await loadProfile(dir);
    const other = temp.make("other-");
    await spawnGit(other, "clone", "-q", remote, ".");
    await spawnGit(other, "mv", "fleet.json", "hedge.json");
    const renamed = JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"));
    writeFileSync(join(other, "hedge.json"), JSON.stringify({ ...renamed, systems: { ...renamed.systems, "mac-1": "darwin" } }, null, 2) + "\n");
    await spawnGit(other, "commit", "-q", "-am", "Rename fleet.json to hedge.json");
    await spawnGit(other, "push", "-q");

    await saveAnswers(dir, { devboxes: [...(loaded.devboxes ?? []), "node-2"] }, { push: true });

    expect(await spawnGit(remote, "ls-tree", "--name-only", "main")).toBe("hedge.json");
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json"))).toMatchObject({ devboxes: ["node-1", "node-2"], systems: { "node-1": "linux", "mac-1": "darwin" } });
    expect(existsSync(join(dir, "fleet.json"))).toBe(false);
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
  });

  test("a change that clashes with one another machine pushed says why and how to recover, and leaves the profile as it was", async () => {
    const { dir, elsewhere } = await profileBehind();
    await saveAnswers(dir, { plan: "codex" });
    await elsewhere((file) => ({ ...file, plan: "claude" }));
    const error = await saveAnswers(dir, { packs: ["hub"] }, { push: true }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${dir}: could not take the changes another machine pushed. ${dir} and its remote both have changes the other lacks. Run git -C ${dir} pull --rebase, then try again.`);
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")).plan).toBe("codex");
  });

  test("the signing command a refused push prints runs as printed in a profile whose path holds a space", async () => {
    const dir = join(temp.make("parent-"), "my profile");
    mkdirSync(dir);
    await spawnGit(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "hedge.json"), JSON.stringify(profile));
    await spawnGit(dir, "add", ".");
    await spawnGit(dir, "commit", "-q", "-m", "Start");
    const key = join(temp.make("key-"), "signing-key");
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]).exitCode).toBe(0);
    await spawnGit(dir, "config", "gpg.format", "ssh");
    await spawnGit(dir, "config", "user.signingKey", key);
    const refused = "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - Commits must have verified signatures.\n";
    const message = pushFailed(dir, refused, false).message;
    const command = /as one commit with (.+), and try again\.$/.exec(message)?.[1] ?? "";
    expect(Bun.spawnSync(["sh", "-c", command], { cwd: temp.make("elsewhere-"), env: gitEnv }).exitCode).toBe(0);
    writeFileSync(`${key}.allowed`, `test@example.com ${readFileSync(`${key}.pub`, "utf8")}`);
    await spawnGit(dir, "-c", `gpg.ssh.allowedSignersFile=${key}.allowed`, "verify-commit", "HEAD");
    expect(await spawnGit(dir, "log", "-1", "--format=%s")).toBe("Sign my Hedge profile");
    expect(message).toContain(`Run hedge apply --profile '${dir}' and fix`);
  });

  test("a profile with changes it has not committed takes nothing and saves nothing, and says to commit or discard them", async () => {
    const { dir, remote, elsewhere } = await profileBehind();
    await elsewhere((file) => ({ ...file, hub: "coder.hedge-hub" }));
    writeFileSync(join(dir, "about-me.md"), "Hi\n");
    await spawnGit(dir, "add", "about-me.md");
    const before = await spawnGit(dir, "rev-parse", "HEAD");
    const error = await saveAnswers(dir, { packs: ["hub"] }, { push: true }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toBe(`${dir}: could not take the changes another machine pushed, because ${dir} has changes that are not committed. Commit or discard them, then try again.`);
    expect(await spawnGit(dir, "rev-parse", "HEAD")).toBe(before);
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).packs).toEqual(["orchestration"]);
  });

  test("a profile whose Git stashes changes on its own before a pull still refuses them, and keeps hedge.json readable", async () => {
    const { dir, elsewhere } = await profileBehind();
    await spawnGit(dir, "config", "rebase.autoStash", "true");
    await elsewhere((file) => ({ ...file, plan: "claude" }));
    const edited = JSON.stringify({ ...profile, plan: "codex" }, null, 2) + "\n";
    writeFileSync(join(dir, "hedge.json"), edited);
    const error = await saveAnswers(dir, { packs: ["hub"] }, { push: true }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain(`because ${dir} has changes that are not committed.`);
    expect(readFileSync(join(dir, "hedge.json"), "utf8")).toBe(edited);
  });

  test("a failed push never shows the credentials in the remote's URL", async () => {
    const dir = await profileRepo();
    await spawnGit(dir, "remote", "add", "origin", "http://nora:hunter2@127.0.0.1:1/nora/hedge-profile.git?access_token=EXAMPLE_TOKEN");
    await spawnGit(dir, "config", "branch.main.remote", "origin");
    await spawnGit(dir, "config", "branch.main.merge", "refs/heads/main");
    const error = await saveAnswers(dir, { plan: "claude" }, { push: true }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain("http://127.0.0.1:1/nora/hedge-profile.git");
    expect((error as Error).message).not.toMatch(/hunter2|EXAMPLE_TOKEN|nora:/);
  });

  test("retries once with fetch and rebase when another machine pushes a memory commit before push", async () => {
    const { dir, remote } = await profileBehind();
    const other = temp.make("memory-race-");
    await spawnGit(other, "clone", "-q", remote, ".");
    const marker = join(other, ".raced");
    const hook = `#!/bin/sh\n[ -e '${marker}' ] && exit 0\ntouch '${marker}'\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX\ncd '${other}' && mkdir -p memory && printf 'note\\n' > memory/a.md && git add memory/a.md && git commit -q -m 'memory: node-1' && git push -q\n`;
    writeFileSync(join(dir, ".git/hooks/post-commit"), hook, { mode: 0o755 });

    await saveAnswers(dir, { settings: { "team.one": 1 } }, { push: true });

    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).settings).toEqual({ "team.one": 1 });
    expect(await spawnGit(remote, "show", "main:memory/a.md")).toBe("note");
    expect(await spawnGit(remote, "rev-parse", "main")).toBe(await spawnGit(dir, "rev-parse", "HEAD"));
  });

  test("aborts cleanly and reports a conflict when another machine changes the same hedge.json field before push", async () => {
    const { dir, remote } = await profileBehind();
    const other = temp.make("conflict-race-");
    await spawnGit(other, "clone", "-q", remote, ".");
    const marker = join(other, ".raced");
    const edited = JSON.stringify({ ...profile, plan: "codex" }, null, 2) + "\n";
    const file = join(other, "other-hedge.json");
    writeFileSync(file, edited);
    const hook = `#!/bin/sh\n[ -e '${marker}' ] && exit 0\ntouch '${marker}'\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX\ncd '${other}' && cp '${file}' hedge.json && git commit -q -am 'other plan' && git push -q\n`;
    writeFileSync(join(dir, ".git/hooks/post-commit"), hook, { mode: 0o755 });

    const error = await saveAnswers(dir, { plan: "claude" }, { push: true }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain(`${dir} and its remote both have changes the other lacks.`);
    expect(await spawnGit(dir, "status", "--porcelain")).toBe("");
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).plan).toBe("codex");
    expect(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")).plan).toBe("claude");
  });

  test("does not rebase over another machine's non-overlapping hedge.json change before push", async () => {
    const { dir, remote } = await profileBehind();
    const other = temp.make("other-key-race-");
    await spawnGit(other, "clone", "-q", remote, ".");
    const marker = join(other, ".raced");
    const edited = JSON.stringify({ ...profile, packs: ["orchestration", "memory"] }, null, 2) + "\n";
    const file = join(other, "other-hedge.json");
    writeFileSync(file, edited);
    const hook = `#!/bin/sh\n[ -e '${marker}' ] && exit 0\ntouch '${marker}'\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX\ncd '${other}' && cp '${file}' hedge.json && git commit -q -am 'other packs' && git push -q\n`;
    writeFileSync(join(dir, ".git/hooks/post-commit"), hook, { mode: 0o755 });

    const error = await saveAnswers(dir, { workflows: { maps: false } }, { push: true }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain(`${dir} and its remote both have changes the other lacks.`);
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json"))).toMatchObject({ packs: ["orchestration", "memory"], workflows: {} });
  });

  test("retries a raced push only once when the remote moves ahead again", async () => {
    const { dir, remote } = await profileBehind();
    const other = temp.make("double-race-");
    await spawnGit(other, "clone", "-q", remote, ".");
    const count = join(other, ".count");
    writeFileSync(count, "0");
    const hook = `#!/bin/sh\nn=$(cat '${count}')\n[ "$n" -ge 2 ] && exit 0\necho $((n + 1)) > '${count}'\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX\ncd '${other}' && git pull -q && mkdir -p memory && printf '%s\\n' "$n" > "memory/n$n.md" && git add memory && git commit -q -m "memory: $n" && git push -q\n`;
    writeFileSync(join(dir, ".git/hooks/pre-push"), hook, { mode: 0o755 });

    const error = await saveAnswers(dir, { settings: { "team.one": 1 } }, { push: true }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(ProfileError);
    expect((error as Error).message).toContain(`${dir} and its remote both have changes the other lacks.`);
    expect(await spawnGit(remote, "show", "main:memory/n0.md")).toBe("0");
    expect(await spawnGit(remote, "show", "main:memory/n1.md")).toBe("1");
    expect(JSON.parse(await spawnGit(remote, "show", "main:hedge.json")).settings).toEqual({});
  });

  test("rejects a profile with invalid fields", async () => {
    expect(loadProfile(await profileRepo({ ...profile, workflows: { maps: "false" } }))).rejects.toThrow("workflows must map ids to true or false");
    expect(loadProfile(await profileRepo({ schema: 1 }))).rejects.toThrow("engine needs a repo");
    expect(loadProfile(await profileRepo({ ...profile, overrides: { models: [{ role: "review", model: "x" }] } }))).rejects.toThrow("overrides.models must list rows");
    expect(loadProfile(await profileRepo({ ...profile, overrides: { config: [{ provider: "claude", key: "model", value: "x", plans: {} }] } }))).rejects.toThrow("overrides.config[0]: plans must list claude, codex, or both");
    expect(loadProfile(await profileRepo({ ...profile, overrides: { config: [{ provider: "nope", key: "model", value: "x" }] } }))).rejects.toThrow("overrides.config[0]: needs a provider and a key");
    expect(loadProfile(await profileRepo({ ...profile, overrides: { config: [{ provider: "claude", key: "model", value: "x", after: "ready" }] } }))).rejects.toThrow("overrides.config[0]: after names a pack's check, so only a pack's own config item can wait for one");
    expect(loadProfile(await profileRepo({ ...profile, overrides: { config: [{ provider: "t3", key: "providerInstances.muse", value: { driver: "muse", enabled: "yes" } }] } }))).rejects.toThrow("overrides.config[0]: a T3 provider instance needs a driver and enabled");
  });

  test("takes a model row of any T3 provider instance in its overrides", async () => {
    const neon = { role: "survey", work: "Read docs", provider: "antigravity", model: "gemini-4-neon", effort: "high" as const };
    expect((await loadProfile(await profileRepo({ ...profile, overrides: { models: [neon] } }))).overrides?.models).toEqual([neon]);
    for (const provider of ["-x", "claudeAgent"]) await expect(loadProfile(await profileRepo({ ...profile, overrides: { models: [{ ...neon, provider }] } }))).rejects.toThrow("overrides.models must list rows with a role, work, a provider that names a T3 provider instance (claude, not claudeAgent), a model, and an effort");
  });

  test("takes a T3 provider instance in its overrides", async () => {
    const muse = { provider: "t3" as const, key: "providerInstances.muse", value: { driver: "muse", enabled: true, config: { binaryPath: "~/.local/bin/muse" } } };
    expect((await loadProfile(await profileRepo({ ...profile, overrides: { config: [muse] } }))).overrides?.config).toEqual([muse]);
  });

  test("refuses an external source named engine", async () => {
    await expect(loadProfile(await profileRepo({ ...profile, sources: [{ name: "engine", repo: "example/fake", ref: "main" }] }))).rejects.toThrow('source name "engine" is reserved for Hedge itself');
  });
});

describe("machine file", () => {
  test("rejects an unknown role", async () => {
    const home = temp.make("home-");
    await saveMachine(home, { schema: 1, role: "linux" });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "toaster" }));
    expect(loadMachine(home)).rejects.toThrow("role must be mac, devbox, linux, or hub");
  });

  test("keeps the profile's repository, fetch address, and branch, and rejects a record without them", async () => {
    const home = temp.make("home-");
    const source = { repoKey: "https://git.example/team/p", destination: "https://git.example/team/p.git", branch: "main" };
    await saveMachine(home, { schema: 1, role: "linux", profileSource: source });
    expect((await loadMachine(home))?.profileSource).toEqual(source);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileSource: { repoKey: "github:me/profile" } }));
    expect(loadMachine(home)).rejects.toThrow("profileSource needs the repoKey and branch of your profile, and a fetch address when it names one");
  });

  test("reads an older record without a fetch address as it is", async () => {
    const home = temp.make("home-");
    await saveMachine(home, { schema: 1, role: "linux" });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileSource: { repoKey: "https://git.example/team/p", branch: "main" } }));
    expect((await loadMachine(home))?.profileSource).toEqual({ repoKey: "https://git.example/team/p", branch: "main" });
  });

  test("round-trips setup progress and draft answers", async () => {
    const home = temp.make("home-");
    expect(await loadMachine(home)).toBeUndefined();
    await saveMachine(home, { schema: 1, role: "mac", setup: { done: ["github", "packs"], draft: { packs: ["orchestration"], plan: "claude" } } });
    expect(await loadMachine(home)).toEqual({ schema: 1, role: "mac", setup: { done: ["github", "packs"], draft: { packs: ["orchestration"], plan: "claude" } } });
  });

  test("a new Mac is a mac and never a Coder devbox, even with Coder's variables set", () => {
    const coder = { CODER_AGENT_URL: "https://coder.example", CODER: "true" };
    expect(thisMachine(undefined, "darwin", {}, "laptop")).toEqual({ schema: 1, role: "mac", os: "darwin", name: "laptop" });
    expect(thisMachine(undefined, "darwin", coder, "laptop")).toEqual({ schema: 1, role: "mac", os: "darwin", name: "laptop" });
    expect(thisMachine({ schema: 1, role: "mac", name: "octo-mac", profileDir: "/Users/octo/hedge-profile" }, "darwin", coder, "laptop")).toEqual({ schema: 1, role: "mac", os: "darwin", name: "octo-mac", profileDir: "/Users/octo/hedge-profile" });
    expect(thisMachine(undefined, "linux", coder, "not a host")).toEqual({ schema: 1, role: "devbox", os: "linux", coder: true });
  });

  test("rejects a schema it does not know", async () => {
    const home = temp.make("home-");
    await saveMachine(home, { schema: 1, role: "linux" });
    const path = join(home, ".config/hedge/machine.json");
    writeFileSync(path, JSON.stringify({ schema: 9, role: "linux" }));
    expect(loadMachine(home)).rejects.toThrow(`${path}: unknown schema 9`);
  });
});

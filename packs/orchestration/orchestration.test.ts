import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { basename, join } from "node:path";
import { jobsAdapter, type HedgeTask, type T3Tasks } from "../../src/adapters/jobs/adapter.ts";
import type { AvailableSource } from "../../src/pack/types.ts";
import { profileFrom } from "../../src/profile/profile.ts";
import { apply } from "../../src/reconciler/apply.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, skillSources, engineSource, fileContent, mac, resolveEngine } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const loops = ["quality-loop", "signal-loop", "pr-digest"];
const oneLoop = { "orchestration.loops": [{ project: "my-repo", qualityArea: "src" }], "orchestration.digestProject": "my-repo", "orchestration.ledgerRepo": "me/ledger" };
const withPack = (fields = {}, machine = mac) =>
  resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["pull-requests", "orchestration"], ...fields }, machine);

describe("the Orchestration pack", () => {
  test("adds its rules after the Pull requests pack", () => {
    const result = withPack();
    const agents = fileContent(result, ".agents/AGENTS.md");
    expect(agents.indexOf("# Orchestration")).toBeGreaterThan(agents.indexOf("# Pull requests"));
    expect(agents.slice(agents.indexOf("# Orchestration"))).toMatchSnapshot();
  });

  test("writes the Waits guide", () => {
    expect(fileContent(withPack(), ".agents/guides/waits.md")).toContain("## Owning thread");
  });

  test("needs the Pull requests pack", () => {
    const result = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["orchestration"] });
    expect(result.packs.find((pack) => pack.name === "orchestration")).toMatchObject({ available: false, reason: "requires pull-requests" });
  });

  test("links the build entry skill, the wayfinder skills, and the wayfinder foundation from the pinned third-party source", () => {
    const links = withPack().files.filter((file) => "source" in file && file.target.startsWith(".claude/skills/")).map((file) => file.target.split("/").pop());
    expect(links).toEqual(expect.arrayContaining(["build", "orchestration-wayfinder", "impact", "lessons", "quality-loop", "signal-loop", "t3-kickoff", "usage-brief"]));
    expect(links).not.toContain("architecture");
    expect(links).toEqual(expect.arrayContaining(["wayfinder", "grilling", "research", "prototype", "domain-modeling", "setup-matt-pocock-skills", "codebase-design"]));
  });

  test("keeps maps, side threads, the question guard and the loop pause on, the loops of the Quality gates pack off, and asks nothing by default", () => {
    const result = withPack({}, devbox);
    const orchestration = result.workflows.filter((workflow) => workflow.pack === "orchestration");
    expect(orchestration.filter((workflow) => workflow.active).map((workflow) => workflow.id)).toEqual(["maps", "side-threads", "question-guard", "loop-pause"]);
    expect(result.workflows.filter((workflow) => loops.includes(workflow.id)).map((workflow) => [workflow.pack, workflow.reason])).toEqual(loops.map(() => ["pull-requests", "turned off"]));
    expect(result.jobs.filter((job) => job.pack === "orchestration")).toEqual([]);
    expect(result.unanswered).toEqual([]);
  });

  test("runs a turned-on loop only on an always-on devbox", () => {
    const onMac = withPack({ workflows: { "quality-loop": true } });
    expect(onMac.workflows.find((workflow) => workflow.id === "quality-loop")).toMatchObject({ active: false, reason: "needs always-on devbox" });
    expect(onMac.unanswered).toEqual([]);
    const macWithDevbox = withPack({ devboxes: ["box"], workflows: { "quality-loop": true }, settings: oneLoop });
    expect(macWithDevbox.workflows.find((workflow) => workflow.id === "quality-loop")).toMatchObject({ active: true });
    expect(macWithDevbox.jobs.map((job) => job.id)).not.toContain("quality-loop:my-repo");
    expect(withPack({ workflows: { "quality-loop": true }, settings: oneLoop }, devbox).jobs.map((job) => job.id)).toContain("quality-loop:my-repo");
  });

  test("runs each loop and the digest on one machine only: on the first node the profile lists, else on the hub", () => {
    const workflows = { "quality-loop": true, "signal-loop": true, "pr-digest": true };
    const jobsOn = (profile: { hub?: string; devboxes?: string[] }, name: string, role: "devbox" | "hub" | "linux" = "devbox") =>
      withPack({ workflows, settings: oneLoop, ...profile }, { ...devbox, role, name }).jobs.map((job) => job.id).filter((id) => id.split(":")[0]! in workflows).sort();
    const all = ["pr-digest", "quality-loop:my-repo", "signal-loop:my-repo"];
    const hedge = { hub: "hub-box", devboxes: ["hub-box", "node-1", "node-2"] };
    expect([jobsOn(hedge, "hub-box", "hub"), jobsOn(hedge, "node-1"), jobsOn(hedge, "node-2")]).toEqual([[], all, []]);
    expect([jobsOn({ devboxes: ["node-1", "node-2"] }, "node-1"), jobsOn({ devboxes: ["node-1", "node-2"] }, "node-2")]).toEqual([all, []]);
    expect([jobsOn({ hub: "hub-box", devboxes: ["hub-box"] }, "hub-box", "hub"), jobsOn({ hub: "hub-box", devboxes: ["hub-box"] }, "unlisted-box")]).toEqual([all, []]);
    expect(jobsOn({}, "box")).toEqual(all);
    expect([jobsOn(hedge, "node-1", "linux"), jobsOn({}, "box", "linux")]).toEqual([all, []]);
  });

  test("asks for the loop entries and the digest project, and starts no loop task without an entry", () => {
    const workflows = { "quality-loop": true, "signal-loop": true, "pr-digest": true };
    const unset = withPack({ workflows }, devbox);
    expect(unset.unanswered.map((setting) => setting.key)).toEqual(["orchestration.loops", "orchestration.digestProject", "orchestration.ledgerRepo"]);
    expect(unset.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["quality-loop", undefined], ["signal-loop", undefined], ["pr-digest", undefined]]);
    const empty = withPack({ workflows, settings: { "orchestration.loops": [], "orchestration.digestProject": "~/code/app", "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(empty.unanswered).toEqual([]);
    expect(empty.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["pr-digest", "~/code/app"]]);
  });

  test("gives each loop entry its own task in its own project, and names the entry at the end of the task's prompt", () => {
    const loops = [{ project: "~/code/web", qualityArea: "src/ui", criticalPaths: "src/auth", ledger: "~/ledgers/web" }, { project: "/srv/API Server/", qualityArea: "lib", signalSource: "Sentry" }];
    const result = withPack({ workflows: { "quality-loop": true, "signal-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const tasks = result.jobs.filter((job) => job.task);
    expect(tasks.map((job) => [job.id, job.task!.project, job.task!.modelRole])).toEqual([
      ["quality-loop:web", "~/code/web", "implementation"],
      ["quality-loop:API-Server", "/srv/API Server/", "implementation"],
      ["signal-loop:web", "~/code/web", "implementation"],
      ["signal-loop:API-Server", "/srv/API Server/", "implementation"],
    ]);
    expect(tasks.map((job) => job.task!.prompt.split("\n").at(-1))).toEqual([...loops, ...loops].map((entry) => `Your orchestration.loops entry: ${JSON.stringify(entry)}`));
    expect(fileContent(result, ".agents/guides/skill-settings.md")).toContain(`- \`orchestration.loops\`: 2 entries.`);
    expect(fileContent(result, ".agents/guides/skill-settings.md")).toContain(`  - \`${JSON.stringify(loops[1])}\``);
  });

  test("leaves out a loop entry whose folder name another entry already has, and says why", () => {
    const loops = [{ project: "~/code/app", qualityArea: "src" }, { project: "~/other/app", qualityArea: "lib" }];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:app"]);
    expect(result.dropped).toContainEqual({ pack: "pull-requests", item: "job quality-loop:app", reason: "two entries of orchestration.loops run in a folder named app; keep one entry per folder name", shown: true });
  });

  test("migrates today's single loop values into one entry with the same values, and keeps the PR digest in that project", () => {
    const old = { "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "src/api", "orchestration.criticalPaths": "src/payments", "orchestration.signalSource": "Sentry", "orchestration.ledgerRepo": "me/ledger" };
    const profile = profileFrom({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, packs: ["pull-requests", "orchestration"], plan: "both", workflows: { "quality-loop": true, "signal-loop": true, "pr-digest": true }, settings: old }, temp.make("profile-"));
    expect(profile.settings).toEqual({ "orchestration.loops": [{ project: "~/code/app", qualityArea: "src/api", criticalPaths: "src/payments", signalSource: "Sentry" }], "orchestration.digestProject": "~/code/app", "orchestration.ledgerRepo": "me/ledger" });
    const result = withPack({ workflows: profile.workflows, settings: profile.settings }, devbox);
    expect(result.unanswered).toEqual([]);
    expect(result.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["quality-loop:app", "~/code/app"], ["signal-loop:app", "~/code/app"], ["pr-digest", "~/code/app"]]);
  });

  test("leaves out a loop entry that misses a field a loop needs, and says why", () => {
    const loops = [{ project: "~/code/web" }, { project: "~/code/api", qualityArea: "lib" }];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api"]);
    expect(result.dropped).toContainEqual({ pack: "pull-requests", item: "job quality-loop:web", reason: "orchestration.loops entry 1 needs qualityArea: Which paths of the repo may the loops change, such as src/billing?", shown: true });
  });

  test("gives each entry a ledger of its own, keeps folder names that differ only in case or use other scripts apart, and says in the apply report which entry it leaves out", async () => {
    const loops = [{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/API", qualityArea: "src", ledger: "~/ledgers/API" }, { project: "~/code/東京", qualityArea: "src" }];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api", "quality-loop:API"]);
    const report = await apply(result, { home: temp.make("home-"), dryRun: true });
    expect(report.findings).toContainEqual({ id: "dropped:job quality-loop:東京", pack: "pull-requests", say: "Hedge leaves out the job quality-loop:東京: two entries of orchestration.loops share the ledger of orchestration.loopLedger; give each entry its own ledger." });
  });

  test("keeps a project set only for the PR digest out of the loops, so turning a loop on asks for its entry", () => {
    const profile = profileFrom({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, packs: ["pull-requests", "orchestration"], plan: "both", workflows: { "pr-digest": true }, settings: { "orchestration.loopProject": "~/code/app" } }, temp.make("profile-"));
    expect(profile.settings).toEqual({ "orchestration.digestProject": "~/code/app" });
    const result = withPack({ workflows: { "pr-digest": true, "quality-loop": true }, settings: profile.settings }, devbox);
    expect(result.unanswered.map((setting) => setting.key)).toEqual(["orchestration.loops", "orchestration.ledgerRepo"]);
    expect(result.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["quality-loop", undefined], ["pr-digest", "~/code/app"]]);
  });

  test("keeps an entries setting the profile already holds over the single values it still lists", () => {
    const loops = [{ project: "~/code/web", qualityArea: "src" }];
    const profile = profileFrom({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, packs: [], plan: "both", settings: { "orchestration.loops": loops, "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "lib" } }, temp.make("profile-"));
    expect(profile.settings).toEqual({ "orchestration.loops": loops, "orchestration.digestProject": "~/code/app" });
  });

  test("sends T3 one task per loop entry with a prompt that keeps every lane a draft and never waits on a question, and turns off the tasks of a removed entry", async () => {
    const [web, api] = [temp.make("web-"), temp.make("api-")];
    const settings = (projects: string[]) => ({ "orchestration.loops": projects.map((project) => ({ project, qualityArea: "src", ledger: project })), "orchestration.ledgerRepo": "me/ledger" });
    const apply = async (projects: string[], existing: HedgeTask[]) => {
      const result = withPack({ workflows: { "quality-loop": true, "signal-loop": true }, settings: settings(projects) }, devbox);
      const sent: HedgeTask[] = [];
      const off: string[] = [];
      const client: T3Tasks = { list: async () => existing, upsert: async (task) => void sent.push(task), setEnabled: async (id, enabled) => void (enabled || off.push(id)) };
      const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
      await adapter.apply({ ...result, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
      return { sent, off };
    };
    const both = await apply([web, api], []);
    const ids = (folder: string) => ["quality-loop", "signal-loop"].map((loop) => `hedge:${loop}:${basename(folder)}`);
    expect(both.sent.map((task) => [task.id, task.project]).sort()).toEqual([...ids(web).map((id) => [id, web]), ...ids(api).map((id) => [id, api])].sort());
    for (const { prompt } of both.sent) {
      expect(prompt).toContain("Every lane stops at a draft pull request: no lane runs stamp-pr or full-send, merges, or deploys");
      expect(prompt).toContain("Never ask a question");
      expect(prompt).toContain("NEEDS_HUMAN:");
    }
    const legacy = { ...both.sent[0]!, id: "hedge:quality-loop" };
    const onlyWeb = await apply([web], [...both.sent, legacy]);
    expect(onlyWeb.sent).toEqual([]);
    expect(onlyWeb.off.sort()).toEqual([...ids(api), "hedge:quality-loop"].sort());
  });

  test("keeps the task from before loop entries on until every task that replaces it is in T3, even while a source is unreachable", async () => {
    const [web, api] = [temp.make("web-"), temp.make("api-")];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": [web, api].map((project) => ({ project, qualityArea: "src", ledger: project })), "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const legacy: HedgeTask = { id: "hedge:quality-loop", title: "Hedge: quality-loop", prompt: "", enabled: true, schedule: { type: "fixed_time", timeOfDay: "02:00" }, project: web, modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access" };
    const apply = async (failing: string, unreachable: boolean) => {
      const off: string[] = [];
      const client: T3Tasks = { list: async () => [legacy], upsert: async (task) => { if (task.project === failing) throw new Error("T3 refused it"); }, setEnabled: async (id, enabled) => void (enabled || off.push(id)) };
      const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
      const packs = unreachable ? [...result.packs, { ...result.packs[0]!, name: "elsewhere", available: false, reason: "not found; unreachable source" }] : result.packs;
      await adapter.apply({ ...result, packs, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
      return off;
    };
    expect(await apply(api, false)).toEqual([]);
    expect(await apply("", true)).toEqual(["hedge:quality-loop"]);
  });

  test("tells a machine without loop entries how to find what orchestration.loops takes, and sends no loop task", async () => {
    const result = withPack({ workflows: { "quality-loop": true } }, devbox);
    const sent: HedgeTask[] = [];
    const client: T3Tasks = { list: async () => [], upsert: async (task) => void sent.push(task), setEnabled: async () => {} };
    const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
    const report = await adapter.apply({ ...result, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
    expect(sent).toEqual([]);
    expect(report.findings).toContainEqual({ id: "task:quality-loop", pack: "pull-requests", say: "The quality-loop task needs a project. Set it with hedge set orchestration.loops=<value>; hedge settings shows what it takes.", repair: "human" });
  });
});

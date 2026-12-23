import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { basename, join } from "node:path";
import { jobsAdapter, type HedgeTask, type T3Tasks } from "../../src/adapters/jobs/adapter.ts";
import { install } from "../../src/files/install.ts";
import type { AvailableSource } from "../../src/pack/types.ts";
import { withLoopEntries } from "../../src/profile/loop-entries.ts";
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

const leftOut = async (plan: Parameters<typeof apply>[0]) => (await apply(plan, { home: temp.make("home-"), dryRun: true })).findings.filter((finding) => finding.id.startsWith("dropped:")).map((finding) => finding.say);

describe("the Orchestration pack", () => {
  test("adds its rules after the Pull requests pack", () => {
    const result = withPack();
    const agents = fileContent(result, ".agents/AGENTS.md");
    expect(agents.indexOf("# Threads")).toBeGreaterThan(agents.indexOf("# Pull requests"));
    expect(agents.slice(agents.indexOf("# Threads"))).toMatchSnapshot();
  });

  test("directs the owning thread to the same handback procedure during a wait", () => {
    const guide = fileContent(withPack(), ".agents/guides/waits.md");
    expect(guide).toContain("## Owning thread");
    expect(guide).toContain("**Needs you**");
    expect(guide).toContain("**Hand back to me** in `~/.agents/guides/t3.md`");
  });

  test("asks owners to match each blocked PR to a wake before waiting", () => {
    const guide = fileContent(withPack(), ".agents/guides/waits.md");
    expect(guide).toContain("every page of `list_thread_pull_requests`");
    expect(guide).toContain("work you can now on each independent PR");
    expect(guide).toContain("the event that lets you take that step");
    expect(guide).toContain("a review request on the current head");
    expect(guide).toContain("A refused card leaves no pending question");
  });

  test("installs /out-of-office for each agent", async () => {
    const home = temp.make("home-");
    await install(home, withPack().files);
    for (const dir of [".agents", ".claude", ".gemini/config"]) {
      const skill = await Bun.file(join(home, dir, "skills/out-of-office/SKILL.md")).text();
      const header = skill.match(/^---\n([\s\S]+?)\n---/);
      expect(Bun.YAML.parse(header?.[1] ?? "")).toMatchObject({ name: "out-of-office", description: expect.stringMatching(/\S/) });
    }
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

  test("leaves out a loop entry whose folder name another entry already has, and says why in the apply report", async () => {
    const loops = [{ project: "~/code/app", qualityArea: "src", ledger: "~/ledgers/one" }, { project: "~/other/app", qualityArea: "lib", ledger: "~/ledgers/two" }, { project: "~/third/app", qualityArea: "lib", ledger: "~/ledgers/three" }];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.task!.project)).toEqual(["~/code/app"]);
    expect(await leftOut(result)).toEqual([2, 3].map((entry) => `Hedge leaves out the job quality-loop:app: orchestration.loops entry ${entry} runs in a folder named app, as an earlier entry does; keep one entry per folder name.`));
  });

  test("migrates today's single loop values into one entry with the same values, keeps the PR digest in that project, and keeps the old values in the skill settings for the old tasks", () => {
    const old = { "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "src/api", "orchestration.criticalPaths": "src/payments", "orchestration.signalSource": "Sentry", "orchestration.ledgerRepo": "me/ledger" };
    const profile = profileFrom({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, packs: ["pull-requests", "orchestration"], plan: "both", workflows: { "quality-loop": true, "signal-loop": true, "pr-digest": true }, settings: old }, temp.make("profile-"));
    expect(profile.settings).toEqual(old);
    const result = withPack({ workflows: profile.workflows, settings: profile.settings }, devbox);
    expect(result.unanswered).toEqual([]);
    expect(result.settings).toMatchObject({ "orchestration.loops": [{ project: "~/code/app", qualityArea: "src/api", criticalPaths: "src/payments", signalSource: "Sentry" }], "orchestration.digestProject": "~/code/app" });
    expect(Object.keys(result.settings).filter((key) => key in old && key !== "orchestration.ledgerRepo")).toEqual([]);
    expect(result.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["quality-loop:app", "~/code/app"], ["signal-loop:app", "~/code/app"], ["pr-digest", "~/code/app"]]);
    const guide = fileContent(result, ".agents/guides/skill-settings.md");
    for (const [key, value] of Object.entries(old).filter(([key]) => key !== "orchestration.ledgerRepo")) expect(guide).toContain(`- \`${key}\`: \`${value}\`.`);
    expect(fileContent(withPack({ workflows: profile.workflows, settings: oneLoop }, devbox), ".agents/guides/skill-settings.md")).not.toContain("orchestration.qualityArea");
  });

  test("leaves out a loop entry that misses a field a loop needs, and says why in the apply report", async () => {
    const loops = [{ project: "~/code/web" }, { project: "~/code/api", qualityArea: "lib" }];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.task!.project)).toEqual(["~/code/api"]);
    expect(await leftOut(result)).toEqual(["Hedge leaves out the job quality-loop:web: orchestration.loops entry 1 needs qualityArea: Which paths of the repo may the loops change, such as src/billing?."]);
  });

  test("gives each entry a ledger of its own, also when one names the ledger another reaches through orchestration.loopLedger or spells it with extra slashes or dots, names a task by the folder before a trailing dot, and keeps folder names that differ only in case or use other scripts apart", async () => {
    const run = (loops: Array<Record<string, string>>) => withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger", "orchestration.loopLedger": "~/ledger" } }, devbox);
    const spread = run([{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/API", qualityArea: "src", ledger: "~/ledgers/API" }, { project: "~/code/東京", qualityArea: "src", ledger: "~/ledgers/tokyo" }]);
    expect(spread.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api", "quality-loop:API", "quality-loop:東京"]);
    const blank = run([{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/web", qualityArea: "src", ledger: "  " }]);
    expect(blank.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api"]);
    const apart = run([{ project: "~/code/api", qualityArea: "src", ledger: "~/../ledger" }, { project: "~/code/web", qualityArea: "src", ledger: "ledger" }]);
    expect(apart.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api", "quality-loop:web"]);
    const shared = run([{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/web", qualityArea: "src", ledger: " ~/ledger " }]);
    expect(shared.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api"]);
    expect(await leftOut(shared)).toEqual(["Hedge leaves out the job quality-loop:web: two entries of orchestration.loops share the ledger ~/ledger; give each entry its own ledger."]);
    const relative = run([{ project: "~/code/api", qualityArea: "src", ledger: "ledger" }, { project: "~/code/web", qualityArea: "src", ledger: "./ledger" }]);
    expect(relative.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api"]);
    for (const spelling of ["~/ledger/.", "~//ledger/", "~/./ledger"]) {
      expect(run([{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/web", qualityArea: "src", ledger: spelling }]).jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:api"]);
    }
    const dotted = run([{ project: "~/code/app/.", qualityArea: "src" }, { project: "~/code/web//", qualityArea: "src", ledger: "~/ledgers/web" }]);
    expect(dotted.jobs.filter((job) => job.task).map((job) => job.id)).toEqual(["quality-loop:app", "quality-loop:web"]);
  });

  test("leaves a single loop value alone while an active pack still declares it, also for the digest project", () => {
    expect(withLoopEntries({ "orchestration.loopProject": "~/code/team", "orchestration.qualityArea": "src" }, ["orchestration.loopProject"])).toEqual({ "orchestration.loopProject": "~/code/team" });
  });

  test("keeps a project set only for the PR digest out of the loops, so turning a loop on asks for its entry", () => {
    const result = withPack({ workflows: { "pr-digest": true, "quality-loop": true }, settings: { "orchestration.loopProject": "~/code/app" } }, devbox);
    expect(result.settings["orchestration.loops"]).toBeUndefined();
    expect(result.unanswered.map((setting) => setting.key)).toEqual(["orchestration.loops", "orchestration.ledgerRepo"]);
    expect(result.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["quality-loop", undefined], ["pr-digest", "~/code/app"]]);
  });

  test("keeps an entries setting the profile already holds over the single values it still lists", () => {
    const loops = [{ project: "~/code/web", qualityArea: "src" }];
    const result = withPack({ workflows: { "quality-loop": true, "pr-digest": true }, settings: { "orchestration.loops": loops, "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "lib", "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.settings).toMatchObject({ "orchestration.loops": loops, "orchestration.digestProject": "~/code/app" });
  });

  test("starts no loop task from a profile file that gives orchestration.loops as text, and says why", async () => {
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": "~/code/app", "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    expect(result.jobs.filter((job) => job.task).map((job) => job.id)).toEqual([]);
    expect(await leftOut(result)).toEqual(['Hedge leaves out the job quality-loop: orchestration.loops takes a JSON list of entries with text fields, such as [{"project":"<project>","qualityArea":"<qualityArea>"}].']);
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
      expect(prompt).toContain("Every lane stops at the Draft stop with Ready on green off, whatever its mode: no lane marks its pull request ready, asks the approval bot, merges, or deploys");
      expect(prompt).toContain("Never ask a question");
      expect(prompt).toContain("NEEDS_HUMAN:");
    }
    const legacy = { ...both.sent[0]!, id: "hedge:quality-loop" };
    const onlyWeb = await apply([web], [...both.sent, legacy]);
    expect(onlyWeb.sent).toEqual([]);
    expect(onlyWeb.off.sort()).toEqual([...ids(api), "hedge:quality-loop"].sort());
  });

  test("changes no task for a migrated loop whose project gives no task name, and says why", async () => {
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loopProject": "~/code/---", "orchestration.qualityArea": "src", "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const legacy: HedgeTask = { id: "hedge:quality-loop", title: "Hedge: quality-loop", prompt: "old", enabled: true, schedule: { type: "fixed_time", timeOfDay: "01:00" } as HedgeTask["schedule"], project: "~/code/---", modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access" };
    const changed: string[] = [];
    const client: T3Tasks = { list: async () => [legacy], upsert: async (task) => void changed.push(task.id), setEnabled: async (id) => void changed.push(id) };
    const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
    const report = await adapter.apply({ ...result, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
    expect(changed).toEqual([]);
    expect(report.findings.map((finding) => finding.say)).toContain("Hedge keeps the quality-loop task on, because no entry task replaces it: fix the entry that hedge apply leaves out.");
    expect(await leftOut(result)).toEqual(["Hedge leaves out the job quality-loop:1: orchestration.loops entry 1 names no project folder."]);
  });

  test("turns off the task of an entry that a ledger clash leaves out, and keeps only a task from before entries on", async () => {
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": [{ project: "~/code/web", qualityArea: "src", ledger: "~/ledgers/api" }, { project: "~/code/api", qualityArea: "src", ledger: "~/ledgers/api" }], "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const task = (id: string, project: string): HedgeTask => ({ id, title: id, prompt: "old", enabled: true, schedule: { type: "fixed_time", timeOfDay: "01:00" } as HedgeTask["schedule"], project, modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access" });
    const off: string[] = [];
    const client: T3Tasks = { list: async () => [task("hedge:quality-loop:web", "~/code/web"), task("hedge:quality-loop:api", "~/code/api")], upsert: async () => {}, setEnabled: async (id, enabled) => void (enabled || off.push(id)) };
    const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
    await adapter.apply({ ...result, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
    expect(off).toEqual(["hedge:quality-loop:api"]);
  });

  test("turns off the task from before entries once another entry's task is in T3, even while a further entry is left out, and keeps it on while T3 refuses that task", async () => {
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": [{ project: "~/code/api", qualityArea: "src" }, { project: "~/code/docs" }], "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const legacy: HedgeTask = { id: "hedge:quality-loop", title: "Hedge: quality-loop", prompt: "old", enabled: true, schedule: { type: "fixed_time", timeOfDay: "01:00" } as HedgeTask["schedule"], project: "~/code/web", modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access" };
    const tasks = new Map([[legacy.id, legacy]]);
    const apply = async (refused: boolean) => {
      const client: T3Tasks = { list: async () => [...tasks.values()].map((task) => ({ ...task })), upsert: async (task) => { if (refused) throw new Error("T3 refused it"); tasks.set(task.id, task); }, setEnabled: async (id, on) => void (tasks.get(id)!.enabled = on) };
      const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
      await adapter.apply({ ...result, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
      return [...tasks.values()].filter((task) => task.enabled).map((task) => task.id);
    };
    expect(await apply(true)).toEqual(["hedge:quality-loop"]);
    expect(await apply(false)).toEqual(["hedge:quality-loop:api"]);
  });

  test("keeps the task from before loop entries on until the task that replaces it in its project is in T3, even while a source is unreachable", async () => {
    const [web, api] = [temp.make("web-"), temp.make("api-")];
    const result = withPack({ workflows: { "quality-loop": true }, settings: { "orchestration.loops": [web, api].map((project) => ({ project, qualityArea: "src", ledger: project })), "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const tasks = new Map<string, HedgeTask>([["hedge:quality-loop", { id: "hedge:quality-loop", title: "Hedge: quality-loop", prompt: "", enabled: true, schedule: { type: "fixed_time", timeOfDay: "02:00" }, project: web, modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access" }]]);
    const enabled = () => [...tasks.values()].filter((task) => task.enabled).map((task) => `${task.id} in ${basename(task.project)}`).sort();
    const apply = async (refused: string, unreachable: boolean) => {
      const client: T3Tasks = {
        list: async () => [...tasks.values()].map((task) => ({ ...task })),
        upsert: async (task) => { if (task.project === refused) throw new Error("T3 refused it"); tasks.set(task.id, task); },
        setEnabled: async (id, on) => void (tasks.get(id)!.enabled = on),
      };
      const adapter = jobsAdapter({ run: async () => ({ code: 0, stdout: "" }), engineRoot: join(import.meta.dir, "../.."), t3: async () => client });
      const packs = unreachable ? [...result.packs, { ...result.packs[0]!, name: "elsewhere", available: false, reason: "not found; unreachable source" }] : result.packs;
      await adapter.apply({ ...result, packs, jobs: result.jobs.filter((job) => job.task) }, { home: temp.make("home-"), dryRun: false, adopt: [] });
    };
    await apply(web, true);
    expect(enabled()).toEqual([`hedge:quality-loop in ${basename(web)}`, `hedge:quality-loop:${basename(api)} in ${basename(api)}`].sort());
    await apply(api, true);
    expect(enabled()).toEqual([`hedge:quality-loop:${basename(api)} in ${basename(api)}`, `hedge:quality-loop:${basename(web)} in ${basename(web)}`].sort());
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

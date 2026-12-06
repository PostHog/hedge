import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { jobsAdapter } from "../../src/adapters/jobs/adapter.ts";
import { providerConfigAdapter } from "../../src/adapters/provider-config/adapter.ts";
import { packEnvironment } from "../../src/cli.ts";
import { apply, check } from "../../src/reconciler/apply.ts";
import { boxCommand } from "./lib/box-command.ts";
import { cliProxy, codexProviderTable, proxyUrl, type ProxyMachine } from "./lib/cli-proxy.ts";
import { clientKey, dataDir, hedgeApply, hedgeProxy, proxyMachine, proxyOnly, type Proxy } from "./lib/cli-proxy-testing.ts";
import { Coder } from "./lib/coder.ts";
import { proxyOn } from "./lib/machine.ts";
import { fakeMachine } from "./lib/testing.ts";
import type { AvailableSource, KnownMachine, MachineRole, Plan, Profile } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let sources: AvailableSource[];
let shipped: string[];
beforeAll(async () => {
  const engine = await engineSource();
  sources = [engine, ...skillSources(temp.make("skills-"), engine)];
  shipped = engine.packs.map((pack) => pack.manifest.name).filter((name) => name !== "base");
});

const answers = { "hub.alias": "my-hub", "hub.coderUrl": "https://coder.example.com", "hub.boxTemplate": "linux" };
const plan = (fields: Partial<Profile> = {}, machine: KnownMachine = devbox) => resolveEngine(sources, { settings: answers, ...fields }, machine);
const withBoxes = (fields: Partial<Profile> = {}, machine: KnownMachine = devbox) => resolveEngine([...sources, coderTeam()], { settings: answers, ...fields, workflows: { boxes: true, ...fields.workflows }, packs: [...(fields.packs ?? ["hub"]), "posthog"] }, machine);
function coderTeam(): AvailableSource {
  const dir = temp.make("team-");
  return { ref: { name: "team", repo: "example/team-packs", ref: "main" }, dir, packs: [{ dir, manifest: { schema: 1, name: "posthog", summary: "A team pack that brings Coder." } }] };
}

describe("without the Hub pack and the MCP gateway pack", () => {
  const pointsAtHub = /\bhub\b|tunnel|proxy|mcphub|ANTHROPIC_BASE_URL|127\.0\.0\.1|localhost/i;
  const roles: MachineRole[] = ["mac", "devbox", "linux"];

  function random(seed: number) {
    return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  }

  function hubFree(result: Plan) {
    const { jobs, human, steps, checks, config, files, commands } = result;
    const contents = files.map((file) => ("content" in file ? file.content : ""));
    const items = JSON.stringify({ jobs, human, steps, checks, config, commands, targets: files.map((file) => file.target) }, (key, value) => (key === "roles" || (key === "on" && value === "hub") ? undefined : value));
    return !pointsAtHub.test(items) && !contents.some((text) => /mcphub|ANTHROPIC_BASE_URL|127\.0\.0\.1:(8317|3317)/.test(text));
  }

  test("no shipped pack plans an item that points at a hub, tunnel, or proxy, for any packs, workflows, role, or plan", () => {
    const next = random(27);
    const workflows = sources[0]!.packs.flatMap((pack) => (pack.manifest.name === "hub" ? [] : (pack.manifest.workflows ?? []).map((workflow) => workflow.id)));
    for (let run = 0; run < 40; run++) {
      const packs = shipped.filter((name) => name !== "hub" && name !== "mcp-gateway" && next() < 0.6);
      const overrides = Object.fromEntries(workflows.filter(() => next() < 0.3).map((id) => [id, next() < 0.5]));
      const role = roles[Math.floor(next() * roles.length)] ?? "mac";
      const machine: KnownMachine = { schema: 1, role, os: role === "mac" ? "darwin" : "linux" };
      const ai = (["claude", "codex", "both"] as const)[Math.floor(next() * 3)];
      const result = plan({ packs, workflows: overrides, plan: ai, devboxes: next() < 0.5 ? ["box"] : [], settings: { "memory.repo": "me/notes" } }, machine);
      expect(hubFree(result)).toBe(true);
    }
  });

  test("the property sees the gateway's keys once either pack is on", () => {
    expect(hubFree(plan({ packs: ["hub"] }))).toBe(false);
    expect(hubFree(plan({ packs: ["mcp-gateway"] }))).toBe(false);
  });
});

describe("the Hub pack", () => {
  test("is off by default, and needs only itself", () => {
    expect(plan().workflows.filter((workflow) => workflow.pack === "hub" && workflow.active)).toEqual([]);
    expect(plan({ packs: ["hub"] }).packs.find((pack) => pack.name === "hub")).toMatchObject({ available: true });
  });

  test("asks setup for the hub's name, for the Coder address once a team pack brings Coder, and for the box template only while Boxes is on", () => {
    expect(resolveEngine(sources, { packs: ["hub"] }, devbox).unanswered.map((setting) => setting.key)).toEqual(["hub.alias"]);
    expect(resolveEngine(sources, { packs: ["hub"], workflows: { boxes: true } }, devbox).unanswered.map((setting) => setting.key)).toEqual(["hub.alias"]);
    const team = [...sources, coderTeam()];
    expect(resolveEngine(team, { packs: ["hub", "posthog"] }, devbox).unanswered.map((setting) => setting.key)).toEqual(["hub.alias", "hub.coderUrl"]);
    expect(resolveEngine(team, { packs: ["hub", "posthog"], workflows: { boxes: true } }, devbox).unanswered.map((setting) => setting.key)).toEqual(["hub.alias", "hub.coderUrl", "hub.boxTemplate"]);
    expect(resolveEngine(team, { packs: ["hub", "posthog"], workflows: { boxes: true }, settings: answers }, devbox).unanswered).toEqual([]);
  });

  test("keeps Boxes off by default, even when a team pack brings Coder, says why when someone turns it on, and turns it on only with Coder", () => {
    const boxes = (result: Plan) => result.workflows.find((workflow) => workflow.pack === "hub" && workflow.id === "boxes")?.active;
    const team = [...sources, coderTeam()];
    expect(boxes(resolveEngine(team, { packs: ["hub", "posthog"], settings: answers }, devbox))).toBe(false);
    expect(boxes(plan({ packs: ["hub"], workflows: { boxes: true } }))).toBe(false);
    expect(boxes(resolveEngine(team, { packs: ["hub", "posthog"], settings: answers, workflows: { boxes: true } }, devbox))).toBe(true);
    const workflow = sources[0]!.packs.find((pack) => pack.manifest.name === "hub")!.manifest.workflows!.find((item) => item.id === "boxes")!;
    expect(workflow.risk).toContain("quota");
  });

  test("declares every value the old hub code hardcoded as a setting with no default value", async () => {
    const manifest = sources[0]!.packs.find((pack) => pack.manifest.name === "hub")!.manifest;
    const declared = Object.fromEntries((manifest.settings ?? []).map((setting) => [setting.key, setting]));
    for (const key of ["hub.alias", "hub.coderUrl", "hub.boxTemplate", "hub.httpsHost", "hub.boxWarmCommand"]) {
      expect([key, key in declared, declared[key]?.default]).toEqual([key, true, undefined]);
    }
    const listed = new Set((manifest.workflows ?? []).flatMap((workflow) => workflow.settings ?? []));
    expect(Object.keys(declared).filter((key) => !listed.has(key))).toEqual([]);
  });

  test("plans the Boxes jobs and the Claude token step on the hub, only the forward restore on a devbox, and nothing when the workflow is off", () => {
    const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
    const items = (machine: KnownMachine, fields: Partial<Profile> = {}) => {
      const result = withBoxes(fields, machine);
      return { jobs: result.jobs.filter((job) => job.pack === "hub" && job.workflow === "boxes").map((job) => `${job.id}: ${job.command.join(" ")} every ${job.schedule.every}${job.schedule.at ? ` at ${job.schedule.at}` : ""}`), human: result.human.filter((step) => step.pack === "hub" && step.workflow === "boxes").map((step) => step.id) };
    };
    expect(items(hub)).toEqual({
      jobs: ["box-sweep: hedge box sweep every 15m", "box-nightly: hedge box nightly every 1d at 02:47", "box-restore: hedge box restore every 5m"],
      human: ["box-claude-token"],
    });
    expect(items(devbox)).toEqual({ jobs: ["box-restore: hedge box restore every 5m"], human: [] });
    expect(items(mac)).toEqual({ jobs: [], human: [] });
    expect(items(hub, { workflows: { boxes: false } })).toEqual({ jobs: [], human: [] });
    expect(plan({ packs: ["hub"] }, hub).jobs.filter((job) => job.pack === "hub" && job.workflow === "boxes")).toEqual([]);
  });

  test("plans the devbox token grants and the Coder session check on the hub whenever a team pack brings Coder, with Boxes off too", () => {
    const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
    const items = (result: Plan) => [
      ...result.jobs.filter((job) => job.pack === "hub" && job.workflow === "devbox-tokens").map((job) => `job ${job.id}: ${job.command.join(" ")} every ${job.schedule.every} at ${job.schedule.at}`),
      ...result.checks.filter((item) => item.pack === "hub").map((item) => `check ${item.id}: ${item.run.join(" ")}`),
    ];
    const team = (fields: Partial<Profile>, machine: KnownMachine) => resolveEngine([...sources, coderTeam()], { settings: answers, packs: ["hub", "posthog"], ...fields }, machine);
    const planned = ["job devbox-grants: hedge box grants every 1d at 02:47", "check coder-session: hedge box session"];
    expect(items(team({}, hub))).toEqual(planned);
    expect(items(team({ workflows: { boxes: false } }, hub))).toEqual(planned);
    expect(items(withBoxes({}, hub))).toEqual(planned);
    expect(items(team({ workflows: { "devbox-tokens": false } }, hub))).toEqual([]);
    expect(items(team({}, devbox))).toEqual([]);
    expect(items(plan({ packs: ["hub"] }, hub))).toEqual([]);
    expect(withBoxes({}, hub).jobs.find((job) => job.id === "box-nightly")?.command).toEqual(["hedge", "box", "nightly"]);
  });

  test("plans the nightly secret sweep on every machine, as a machine without a hub keeps its own store", () => {
    const sweeps = (machine: KnownMachine) => plan({ packs: ["hub"] }, machine).jobs.filter((job) => job.id === "secret-sweep").map((job) => `${job.command.join(" ")} every ${job.schedule.every} at ${job.schedule.at}`);
    expect(sweeps({ schema: 1, role: "hub", os: "linux" })).toEqual(["hedge secret sweep every 1d at 02:47"]);
    expect(sweeps(devbox)).toEqual(["hedge secret sweep every 1d at 02:47"]);
    expect(sweeps(mac)).toEqual(["hedge secret sweep every 1d at 02:47"]);
  });

  test("hedge doctor on the hub names the fix when Coder rejects the hub's Coder session", async () => {
    const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
    const home = temp.make("hub-session-");
    for (const dir of [".config/hedge", ".config/coderv2"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "hub", os: "linux" }));
    writeFileSync(join(home, ".config/coderv2/session"), `${["Ab3dE6gH9k", "x".repeat(22)].join("-")}\n`);
    const rejecting = (async () => Response.json({ message: "API key expired." }, { status: 401 })) as unknown as typeof fetch;
    const { machine } = fakeMachine(home, { self: "my-hub", isHub: true });
    const coder = new Coder({ home, env: {}, coderUrl: "https://coder.example.com", template: "linux", fetch: rejecting });
    const run = async (command: string[]) => (command.join(" ").endsWith("hedge box session") ? boxCommand(["session"], { machine: () => { throw new Error("Boxes is off."); }, coder: () => coder, tokens: () => ({ here: machine, hub: "my-hub", coder }), print: machine.print, readStdin: async () => "", hooks: {} }) : 0);
    const report = await check(resolveEngine([...sources, coderTeam()], { settings: answers, packs: ["hub", "posthog"], workflows: { "linked-hub": false } }, hub), { home, adapters: [], run });
    const finding = report.findings.find((item) => item.id === "check:coder-session");
    expect(report.ok).toBe(false);
    expect(finding?.say).toContain("coder login");
  });

  test("plans the disk watch job only on the hub and only while Disk watch is on, and the threads' folder defaults to home", () => {
    const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
    const items = (machine: KnownMachine, workflows: Record<string, boolean> = {}) => {
      const result = plan({ packs: ["hub"], workflows }, machine);
      return [
        ...result.jobs.filter((job) => job.pack === "hub" && job.workflow === "disk-watch").map((job) => `job ${job.id}: ${job.command.join(" ")} every ${job.schedule.every}`),
        ...result.checks.filter((check) => check.pack === "hub" && check.workflow === "disk-watch").map((check) => `check ${check.id}: ${check.run.join(" ")}`),
      ];
    };
    expect(items(hub)).toEqual(["job disk-watch: hedge disk-watch every 15m"]);
    expect(items(hub, { "disk-watch": false })).toEqual([]);
    expect(items(devbox)).toEqual([]);
    expect(items(mac)).toEqual([]);
    expect(plan({ packs: ["hub"], workflows: { "mcp-gateway": false, "linked-hub": false } }).settings).toMatchObject({ "hub.threadFolder": "~" });
  });

  test("the Boxes workflow's settings reach its commands, the relay port for a box's hub forward included", () => {
    const settings = withBoxes({ workflows: { "linked-hub": false } }).settings;
    expect(Object.keys(settings).filter((key) => key.startsWith("hub.box") || key === "hub.relayPort").sort()).toEqual([
      "hub.boxDiskGigabytes", "hub.boxIdleHours", "hub.boxKeepDirs", "hub.boxPoolSize", "hub.boxReapDays", "hub.boxTemplate", "hub.relayPort",
    ]);
  });

  test("the Claude token step tells the person to paste into hedge box token, and its probe passes only for a token file with mode 0600", () => {
    const step = withBoxes({}, { schema: 1, role: "hub", os: "linux" }).human.find((item) => item.id === "box-claude-token")!;
    expect(step).toMatchObject({ command: "claude setup-token", interactive: true, workflow: "boxes" });
    expect(step.say).toContain("hedge box token");
    const home = temp.make("hub-token-");
    const probe = () => Bun.spawnSync(step.probe, { env: { HOME: home, PATH: "/usr/bin:/bin" } }).exitCode;
    expect(probe()).not.toBe(0);
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/box-claude-token"), "sk-test\n", { mode: 0o644 });
    chmodSync(join(home, ".config/hedge/box-claude-token"), 0o644);
    expect(probe()).not.toBe(0);
    chmodSync(join(home, ".config/hedge/box-claude-token"), 0o600);
    expect(probe()).toBe(0);
  });
});

describe("the Dream workflow of the Memory pack", () => {
  const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
  const dreamOn = { packs: ["hub", "memory"], workflows: { dream: true }, settings: { ...answers, "memory.repo": "me/notes" } };
  const dreamJobs = (result: Plan) => result.jobs.filter((job) => job.workflow === "dream").map((job) => `${job.id}: ${job.command.join(" ")} every ${job.schedule.every} at ${job.schedule.at}`);

  test("is off by default, because each run spends model tokens, and says so in its risk", () => {
    const workflow = sources[0]!.packs.find((pack) => pack.manifest.name === "memory")!.manifest.workflows!.find((item) => item.id === "dream")!;
    expect(workflow).toMatchObject({ name: "Dream", default: false, needs: ["hub", "gh"], settings: ["hub.alias", "hub.dreamSessions"] });
    expect(workflow.risk).toMatch(/model/);
    expect(plan({ ...dreamOn, workflows: {} }, hub).workflows.find((item) => item.id === "dream")).toMatchObject({ active: false, reason: "turned off" });
  });

  test("plans the nightly job only on the hub, and only while Dream is on", () => {
    expect(dreamJobs(plan(dreamOn, hub))).toEqual(["dream: hedge dream run every 1d at 04:10"]);
    expect(dreamJobs(plan(dreamOn, devbox))).toEqual([]);
    expect(dreamJobs(plan(dreamOn, mac))).toEqual([]);
    expect(dreamJobs(plan({ ...dreamOn, workflows: {} }, hub))).toEqual([]);
  });

  test("gives hedge commands its session limit only while Dream is on, which is how the box hook knows to save digests", () => {
    expect(plan(dreamOn, hub).settings["hub.dreamSessions"]).toBe(150);
    expect(plan({ ...dreamOn, workflows: {} }, hub).settings["hub.dreamSessions"]).toBeUndefined();
  });

  test("passes the Memory pack's memory.repo only when the Memory pack is on", () => {
    expect(plan(dreamOn, hub).settings["memory.repo"]).toBe("me/notes");
    expect(plan({ ...dreamOn, packs: ["hub"] }, hub).settings["memory.repo"]).toBeUndefined();
  });

  test("ships the dream and hedge-hub skills with the Hub pack, which has no skills bound to a workflow", () => {
    const skills = (result: Plan) => result.files.map((file) => file.target).filter((target) => /^\.agents\/skills\/(dream|hedge-hub)$/.test(target)).sort();
    expect(skills(plan(dreamOn, hub))).toEqual([".agents/skills/dream", ".agents/skills/hedge-hub"]);
    expect(skills(plan({ packs: [] }, hub))).toEqual([]);
  });
});

describe("the Own-account balancing workflow", () => {
  const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
  const balancing = { packs: ["hub"], workflows: { "own-account-balancing": true } };
  const manifest = () => sources[0]!.packs.find((pack) => pack.manifest.name === "hub")!.manifest;
  const proxyItems = (result: Plan) => ({
    jobs: result.jobs.filter((job) => job.workflow === "own-account-balancing").map((job) => `${job.id}: ${job.command.join(" ")} every ${job.schedule.every}`),
    steps: result.steps.filter((step) => step.workflow === "own-account-balancing").map((step) => step.id),
    checks: result.checks.filter((check) => check.workflow === "own-account-balancing").map((check) => check.id),
    config: result.config.filter((entry) => entry.workflow === "own-account-balancing").map((entry) => `${entry.provider}:${entry.key}`),
  });
  const nothing = { jobs: [], steps: [], checks: [], config: [] };
  const codexRoute = ["codex:model_provider", "codex:model_providers.hedge-proxy"];

  test("is off by default, needs only the hub, and its risk quotes the Anthropic terms word for word", () => {
    const workflow = manifest().workflows!.find((item) => item.id === "own-account-balancing")!;
    expect(workflow).toMatchObject({ name: "Own-account balancing", default: false, needs: ["hub"] });
    for (const quote of [
      "https://www.anthropic.com/legal/aup",
      "Do Not Abuse Our Platform",
      "\"Resell, proxy, or otherwise provide access to Claude through unauthorized means, including services that route requests through consumer subscriptions or misrepresent the product or client being used\"",
      "https://www.anthropic.com/legal/consumer-terms",
      "\"You may not share your Account login information, Anthropic API key, or Account credentials with anyone else. You also may not make your Account available to anyone else.\"",
      "\"Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise.\"",
      "2026-11-05",
      "only for your own subscriptions, never for someone else's",
    ]) expect(workflow.risk).toContain(quote);
    expect(plan({ packs: ["hub"] }, hub).workflows.find((item) => item.id === "own-account-balancing")).toMatchObject({ active: false, reason: "turned off" });
  });

  test("with the workflow off, the Hub pack plans nothing new on any role", () => {
    for (const machine of [hub, devbox, mac]) expect(proxyItems(plan({ packs: ["hub"] }, machine))).toEqual(nothing);
    expect(plan({ packs: ["hub"] }, hub).settings["hub.proxyAccounts"]).toBeUndefined();
  });

  test("with it on, the hub gets the proxy, its balancer, its cost collector, and the route; a devbox gets only the route; the Mac gets nothing", () => {
    const route = { checks: ["cli-proxy-client", "cli-proxy-codex"], config: ["claude:env.ANTHROPIC_BASE_URL", "claude:apiKeyHelper", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL", ...codexRoute] };
    expect(proxyItems(plan(balancing, hub))).toEqual({ jobs: ["cli-proxy-balance: hedge cli-proxy-balance every 5m", "cost-collect: hedge cost collect every 5m"], steps: ["cli-proxy"], ...route, checks: ["cli-proxy-accounts", ...route.checks] });
    expect(proxyItems(plan(balancing, devbox))).toEqual({ jobs: [], steps: [], ...route });
    expect(proxyItems(plan(balancing, mac))).toEqual(nothing);
    expect(plan(balancing, hub).settings["hub.proxyAccounts"]).toBe(2);
  });

  test("each plan routes its own agents: Claude on the Claude plan, Codex on the Codex plan, both on both", () => {
    const routed = { jobs: [], steps: [] };
    expect(proxyItems(plan({ ...balancing, plan: "both" }, devbox))).toEqual({ ...routed, checks: ["cli-proxy-client", "cli-proxy-codex"], config: ["claude:env.ANTHROPIC_BASE_URL", "claude:apiKeyHelper", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL", ...codexRoute] });
    expect(proxyItems(plan({ ...balancing, plan: "claude" }, devbox))).toEqual({ ...routed, checks: ["cli-proxy-client"], config: ["claude:env.ANTHROPIC_BASE_URL", "claude:apiKeyHelper", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL"] });
    expect(proxyItems(plan({ ...balancing, plan: "codex" }, devbox))).toEqual({ ...routed, checks: ["cli-proxy-codex"], config: codexRoute });
    for (const ai of ["claude", "codex", "both"] as const) expect(proxyItems(plan({ ...balancing, plan: ai }, mac))).toEqual(nothing);
  });

  test("the hub runs the proxy, its balancer, and its cost collector on every plan, the Codex plan included", () => {
    for (const ai of ["claude", "codex", "both"] as const) {
      const items = proxyItems(plan({ ...balancing, plan: ai }, hub));
      expect([items.steps, items.jobs]).toEqual([["cli-proxy"], ["cli-proxy-balance: hedge cli-proxy-balance every 5m", "cost-collect: hedge cost collect every 5m"]]);
    }
  });

  test("the planned Codex provider is the table the route switch recognizes as Hedge's own", () => {
    expect(plan(balancing, devbox).config.find((entry) => entry.key === "model_providers.hedge-proxy")?.value).toEqual(codexProviderTable);
  });

  test("a devbox on the both plan gets a Codex config that uses the proxy's Responses route and reads the client key from its private file; a Mac gets none", async () => {
    const codexConfig = async (machine: KnownMachine) => {
      const home = temp.make("hedge-codex-route-");
      const result = plan({ ...balancing, plan: "both" }, machine);
      const report = await apply({ ...result, config: result.config.filter((entry) => entry.pack === "hub"), steps: [], checks: result.checks.filter((check) => check.pack === "hub"), jobs: [], human: [] }, { home, adapters: [providerConfigAdapter()], run: async () => 0 });
      expect(report.ok).toBe(true);
      return existsSync(join(home, ".codex/config.toml")) ? parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) : undefined;
    };
    expect(await codexConfig(devbox)).toEqual({
      model_provider: "hedge-proxy",
      model_providers: {
        "hedge-proxy": { name: "Hedge CLI proxy", base_url: "http://127.0.0.1:8317/v1", wire_api: "responses", auth: { command: "/bin/sh", args: ["-c", "cat \"$HOME/.config/hedge/cli-proxy.key\""] } },
      },
    });
    expect(await codexConfig(mac)).toBeUndefined();
  });

  const connectedDevbox = (files: Record<string, string> = {}) => {
    const { machine, home, printed } = proxyMachine((prefix) => temp.make(prefix), { plan: "both" }, { models: ["claude-sonnet-5-5", "gpt-6.1-sol"] }, { role: "devbox" });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(home, path, ".."), { recursive: true });
      writeFileSync(join(home, path), text);
    }
    const on = proxyOnly(plan({ ...balancing, plan: "both" }, devbox));
    let profile = on;
    const applyNow = hedgeApply(machine, () => profile);
    const applyWith = (next: Plan) => {
      profile = next;
      const applied = applyNow();
      profile = on;
      return applied;
    };
    const applyOff = () => applyWith(proxyOnly(plan({ packs: ["hub"], plan: "both" }, devbox)));
    const codex = () => parse(readFileSync(join(home, ".codex/config.toml"), "utf8"));
    const claude = () => JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
    const connectAndApply = async () => {
      expect(await cliProxy("connect", machine)).toBe(0);
      return applyNow();
    };
    return { machine, on, printed, applyWith, applyOff, codex, claude, connectAndApply };
  };
  const helper = 'cat "$HOME/.config/hedge/cli-proxy.key"';

  test("on a devbox, the hedge apply after connect routes Claude Code and Codex, and turning balancing off takes both routes off at the next apply", async () => {
    const { applyOff, codex, claude, connectAndApply } = connectedDevbox();
    expect((await connectAndApply()).code).toBe(0);
    expect(codex()).toEqual({ model_provider: "hedge-proxy", model_providers: { "hedge-proxy": codexProviderTable } });
    expect(claude()).toEqual({ env: { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" }, apiKeyHelper: helper });
    expect((await applyOff()).code).toBe(0);
    expect(codex()).toEqual({});
    expect(claude()).toEqual({});
  });

  test("after an earlier apply wrote only the hedge-proxy Codex table, the apply after connect selects it, and turning balancing off takes the table and the selector off together", async () => {
    const { on, applyWith, applyOff, codex, connectAndApply } = connectedDevbox({ ".config/hedge/cli-proxy.key": `${clientKey}\n` });
    expect((await applyWith({ ...on, config: on.config.filter((entry) => entry.key !== "model_provider") })).code).toBe(0);
    expect(codex()).toEqual({ model_providers: { "hedge-proxy": codexProviderTable } });
    expect((await connectAndApply()).code).toBe(0);
    expect(codex()).toEqual({ model_provider: "hedge-proxy", model_providers: { "hedge-proxy": codexProviderTable } });
    expect((await applyOff()).code).toBe(0);
    expect(codex()).toEqual({});
  });

  test("while Hedge owns only the hedge-proxy Codex table and you own the selector, turning balancing off takes both, and a To do names the selector", async () => {
    const { machine, on, applyWith, applyOff, codex } = connectedDevbox({ ".config/hedge/cli-proxy.key": `${clientKey}\n` });
    expect((await applyWith({ ...on, config: on.config.filter((entry) => entry.key !== "model_provider") })).code).toBe(0);
    writeFileSync(join(machine.home, ".codex/config.toml"), stringify({ model: "gpt-6.1-sol", model_provider: "hedge-proxy", model_providers: { "hedge-proxy": codexProviderTable } }));
    const off = await applyOff();
    expect(codex()).toEqual({ model: "gpt-6.1-sol" });
    expect(off.stdout).toContain("To do: Took Hedge's proxy route out of .codex/config.toml, and with it your model_provider, which only worked through that route.");
  });

  test("hedge apply after connect beside a hedge-proxy Codex table of your own with another name selects nothing, and turning balancing off leaves your table", async () => {
    const mine = { model_providers: { "hedge-proxy": { ...codexProviderTable, name: "Mine" } } };
    const { applyOff, codex, connectAndApply } = connectedDevbox({ ".codex/config.toml": stringify(mine) });
    expect((await connectAndApply()).stdout).toContain("Note: Kept your model_providers.hedge-proxy in .codex/config.toml.");
    expect(codex()).toEqual(mine);
    expect((await applyOff()).code).toBe(0);
    expect(codex()).toEqual(mine);
  });

  test("your own hedge-proxy selector with a Codex table of your own stays, selector and table, after connect and apply and after turning balancing off", async () => {
    const mine = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": { ...codexProviderTable, name: "Mine" } } };
    const { applyOff, codex, connectAndApply } = connectedDevbox({ ".codex/config.toml": stringify(mine) });
    expect((await connectAndApply()).code).toBe(0);
    expect(codex()).toEqual(mine);
    expect((await applyOff()).code).toBe(0);
    expect(codex()).toEqual(mine);
  });

  test("Hedge's Claude route leaves with your own ANTHROPIC_AUTH_TOKEN beside it when balancing turns off, so the token never goes to Anthropic, and a To do names the token without its value", async () => {
    const { applyOff, claude, connectAndApply } = connectedDevbox({ ".claude/settings.json": JSON.stringify({ model: "opus", env: { ANTHROPIC_AUTH_TOKEN: "my-token" } }) });
    expect((await connectAndApply()).code).toBe(0);
    expect(claude()).toEqual({ model: "opus", env: { ANTHROPIC_AUTH_TOKEN: "my-token", ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" }, apiKeyHelper: helper });
    const off = await applyOff();
    expect(claude()).toEqual({ model: "opus" });
    expect(off.stdout).toContain("To do: Took Hedge's proxy route out of .claude/settings.json, and with it your env.ANTHROPIC_AUTH_TOKEN, which only worked through that route.");
    expect(off.stdout).not.toContain("my-token");
  });

  test("sends Claude Code to the loopback proxy, and keeps the client key out of the settings: Claude reads it from a private file", () => {
    const config = plan(balancing, devbox).config.filter((entry) => entry.workflow === "own-account-balancing");
    expect(Object.fromEntries(config.filter((entry) => entry.provider === "claude").map((entry) => [entry.key, entry.value]))).toEqual({ "env.ANTHROPIC_BASE_URL": "http://127.0.0.1:8317", apiKeyHelper: "cat \"$HOME/.config/hedge/cli-proxy.key\"", "env.ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5" });
    expect(config.map((entry) => entry.pack)).toEqual(["hub", "hub", "hub", "hub", "hub"]);
  });

  test("each provider's route waits for its own check, so one provider down never moves the other", () => {
    const waits = Object.fromEntries(plan({ ...balancing, plan: "both" }, devbox).config.filter((entry) => entry.workflow === "own-account-balancing").map((entry) => [`${entry.provider}:${entry.key}`, entry.after]));
    expect(waits).toEqual({ "claude:env.ANTHROPIC_BASE_URL": "cli-proxy-client", "claude:apiKeyHelper": "cli-proxy-client", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL": "cli-proxy-client", "codex:model_provider": "cli-proxy-codex", "codex:model_providers.hedge-proxy": "cli-proxy-codex" });
    const checks = plan({ ...balancing, plan: "both" }, devbox).checks.filter((check) => check.workflow === "own-account-balancing");
    expect(checks.map((check) => check.run.join(" "))).toEqual(["hedge cli-proxy check", "hedge cli-proxy check codex"]);
  });

  test("a profile key over one part of a provider's proxy route takes that provider's whole route out of the plan and says why", () => {
    const overrides = { config: [{ provider: "claude" as const, key: "env.ANTHROPIC_BASE_URL", value: "https://gateway.example.com" }, { provider: "codex" as const, key: "model_providers", value: { work: { name: "Work" } } }] };
    const result = plan({ ...balancing, plan: "both", overrides }, devbox);
    const onRoute = (entry: { provider: string; key: string }) => ["claude:env.ANTHROPIC_BASE_URL", "claude:apiKeyHelper", "codex:model_provider", "codex:model_providers.hedge-proxy", "codex:model_providers"].includes(`${entry.provider}:${entry.key}`);
    expect(result.config.filter(onRoute).map((entry) => [`${entry.provider}:${entry.key}`, entry.pack])).toEqual([["claude:env.ANTHROPIC_BASE_URL", "profile"], ["codex:model_providers", "profile"]]);
    expect(result.dropped.filter((entry) => entry.reason.endsWith("leaves as one unit"))).toEqual([
      { pack: "hub", item: "config claude:apiKeyHelper", reason: "your profile sets claude:env.ANTHROPIC_BASE_URL, so Hedge's Claude Code proxy route leaves as one unit" },
      { pack: "hub", item: "config claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL", reason: "your profile sets claude:env.ANTHROPIC_BASE_URL, so Hedge's Claude Code proxy route leaves as one unit" },
      { pack: "hub", item: "config codex:model_provider", reason: "your profile sets codex:model_providers, so Hedge's Codex proxy route leaves as one unit" },
      { pack: "hub", item: "config codex:model_providers.hedge-proxy", reason: "your profile sets codex:model_providers, so Hedge's Codex proxy route leaves as one unit" },
    ]);
    expect(plan({ ...balancing, plan: "both" }, devbox).config.filter(onRoute)).toHaveLength(4);
  });

  test("a profile that picks Hedge's Haiku model itself keeps it when the route leaves for its own gateway", () => {
    const overrides = { config: [{ provider: "claude" as const, key: "env.ANTHROPIC_BASE_URL", value: "https://gateway.example.com" }, { provider: "claude" as const, key: "env.ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "claude-haiku-5-5" }] };
    const result = plan({ ...balancing, overrides }, devbox);
    const claude = result.config.filter((entry) => entry.provider === "claude" && (entry.key.startsWith("env.ANTHROPIC") || entry.key === "apiKeyHelper"));
    expect(claude.map((entry) => [entry.key, entry.value, entry.pack])).toEqual([
      ["env.ANTHROPIC_BASE_URL", "https://gateway.example.com", "profile"],
      ["env.ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-haiku-5-5", "profile"],
    ]);
  });

  test("a profile Haiku model of your own replaces Hedge's and keeps the rest of the Claude route", () => {
    const overrides = { config: [{ provider: "claude" as const, key: "env.ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "my-haiku" }] };
    const result = plan({ ...balancing, overrides }, devbox);
    const claude = result.config.filter((entry) => entry.provider === "claude" && (entry.key.startsWith("env.ANTHROPIC") || entry.key === "apiKeyHelper"));
    expect(claude.map((entry) => [entry.key, entry.value, entry.pack])).toEqual([
      ["env.ANTHROPIC_BASE_URL", "http://127.0.0.1:8317", "hub"],
      ["apiKeyHelper", "cat \"$HOME/.config/hedge/cli-proxy.key\"", "hub"],
      ["env.ANTHROPIC_DEFAULT_HAIKU_MODEL", "my-haiku", "profile"],
    ]);
    expect(result.dropped.filter((entry) => entry.reason.endsWith("leaves as one unit"))).toEqual([]);
  });

  describe("apply while the proxy does not answer or serves nothing", () => {
    const key = "c1".repeat(32);
    const routeOnly = (result: Plan): Plan => ({ ...result, config: result.config.filter((entry) => entry.pack === "hub"), checks: result.checks.filter((check) => check.pack === "hub"), steps: [], jobs: [], human: [] });
    const realCheck = (home: string, models: string[] | "down") => {
      const fetch = async () => (models === "down" ? Promise.reject(new TypeError("connection refused")) : Response.json({ data: models.map((id) => ({ id })) }));
      const machine: ProxyMachine = { home, uid: 1000, user: "me", devboxes: [], release: { version: "", url: "", sha256: "" }, run: async () => ({ code: 0, stdout: "", stderr: "" }), fetch, now: () => 0, sleep: async () => {}, readStdin: async () => "", randomKey: () => key, print: () => {} };
      return async (command: string[]) => {
        const words = command.join(" ");
        if (words.endsWith("hedge cli-proxy check codex")) return cliProxy("check", machine, "codex");
        return words.endsWith("hedge cli-proxy check") ? cliProxy("check", machine) : 0;
      };
    };
    const homeWith = (files: Record<string, string> = {}) => {
      const home = temp.make("hedge-route-gate-");
      for (const [path, text] of Object.entries({ ".config/hedge/cli-proxy.key": `${key}\n`, ...files })) {
        mkdirSync(join(home, path, ".."), { recursive: true });
        writeFileSync(join(home, path), text);
      }
      return home;
    };
    const offline = (result: Plan): Plan => ({ ...result, packs: [...result.packs, { name: "team", source: "", ref: "", available: false, reason: "not found; unreachable sources: team" }] });
    const applied = async (home: string, models: string[] | "down", times = 2, shape: (result: Plan) => Plan = routeOnly) => {
      const reports = [];
      for (let run = 0; run < times; run++) reports.push(await apply(shape(routeOnly(plan({ ...balancing, plan: "both" }, devbox))), { home, adapters: [providerConfigAdapter()], run: realCheck(home, models) }));
      const claude = existsSync(join(home, ".claude/settings.json")) ? JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")) : {};
      const codex = existsSync(join(home, ".codex/config.toml")) ? parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) : {};
      return { reports, claude, codex };
    };
    const both = ["claude-sonnet-5-5", "gpt-6.1-sol"];

    test("keeps the whole routes an earlier apply wrote while the proxy does not answer, puts in none on a fresh machine, and the next apply changes nothing", async () => {
      const home = homeWith();
      const routed = await applied(home, both, 1);
      const { reports, claude, codex } = await applied(home, "down");
      expect(claude).toEqual(routed.claude);
      expect(codex).toEqual(routed.codex);
      expect(reports[0]!.findings).toEqual([]);
      expect(reports[1]!.actions).toEqual([]);
      const fresh = await applied(homeWith(), "down", 1);
      expect(fresh.claude).toEqual({});
      expect(fresh.codex).toEqual({});
      expect(fresh.reports[0]!.findings.map((finding) => finding.id)).toEqual(["check:cli-proxy-client", "check:cli-proxy-codex"]);
    });

    test("while the proxy does not answer, a route whose base URL you removed loses its key helper too, as on the base", async () => {
      const home = homeWith();
      const { claude } = await applied(home, both, 1);
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ ...claude, env: {} }));
      expect((await applied(home, "down", 1)).claude).toEqual({ env: {} });
    });

    test("takes off the Claude route that an earlier apply wrote once the proxy serves no model, even while a pack source cannot be fetched", async () => {
      const home = homeWith({ ".claude/settings.json": JSON.stringify({ model: "opus" }) });
      expect((await applied(home, both, 1)).claude.apiKeyHelper).toBe('cat "$HOME/.config/hedge/cli-proxy.key"');
      const { claude, reports } = await applied(home, [], 2, offline);
      expect(claude).toEqual({ model: "opus" });
      expect(reports[1]!.actions).toEqual([]);
    });

    test("takes off the Codex route that an earlier apply wrote once the proxy serves no model, even while a pack source cannot be fetched", async () => {
      const home = homeWith({ ".codex/config.toml": stringify({ model: "gpt-6.1-sol" }) });
      expect((await applied(home, both, 1)).codex.model_provider).toBe("hedge-proxy");
      const { codex, reports } = await applied(home, [], 2, offline);
      expect(codex).toEqual({ model: "gpt-6.1-sol" });
      expect(reports[1]!.actions).toEqual([]);
    });

    test("keeps a key helper of your own that reads a file beside the proxy key", async () => {
      const mine = { apiKeyHelper: 'my-helper --cache "$HOME/.config/hedge/cli-proxy.key-cache"' };
      const { claude } = await applied(homeWith({ ".claude/settings.json": JSON.stringify(mine) }), "down");
      expect(claude).toEqual(mine);
    });

    test("a proxy that serves Claude but not Codex routes Claude only, and the next apply changes nothing", async () => {
      const { reports, claude, codex } = await applied(homeWith(), ["claude-sonnet-5-5"]);
      expect(claude.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8317");
      expect(codex).toEqual({});
      expect(reports[1]!.actions).toEqual([]);
    });

    test("a Hedge provider table you edited away from the proxy keeps Codex off the proxy on every apply", async () => {
      const mine = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": { name: "Mine" } } };
      const { reports, codex } = await applied(homeWith({ ".codex/config.toml": stringify(mine) }), both, 4);
      expect(codex.model_providers).toEqual(mine.model_providers);
      expect(codex.model_provider).toBe("hedge-proxy");
      expect(reports.slice(1).map((report) => report.actions)).toEqual([[], [], []]);
    });

    test("a profile gateway in place of one part of Hedge's proxy route takes that provider's whole route out of the plan, so apply writes no Hedge key helper or proxy table beside it", async () => {
      const gateway = "https://gateway.example.com";
      const overrides = { config: [{ provider: "claude" as const, key: "env.ANTHROPIC_BASE_URL", value: gateway }, { provider: "codex" as const, key: "model_provider", value: "work" }] };
      const resolved = plan({ ...balancing, plan: "both", overrides }, devbox);
      const shaped: Plan = { ...resolved, config: resolved.config.filter((entry) => entry.workflow === "own-account-balancing" || entry.pack === "profile"), checks: resolved.checks.filter((item) => item.pack === "hub"), steps: [], jobs: [], human: [] };
      const home = homeWith();
      const report = await apply(shaped, { home, adapters: [providerConfigAdapter()], run: realCheck(home, both) });
      expect(report.ok).toBe(true);
      expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"))).toEqual({ env: { ANTHROPIC_BASE_URL: gateway } });
      expect(parse(readFileSync(join(home, ".codex/config.toml"), "utf8"))).toEqual({ model_provider: "work" });
      expect((await check(shaped, { home, adapters: [providerConfigAdapter()], run: realCheck(home, both) })).ok).toBe(true);
    });

    test("a proxy that answers routes both", async () => {
      const { claude, codex } = await applied(homeWith(), both);
      expect(claude.apiKeyHelper).toBe("cat \"$HOME/.config/hedge/cli-proxy.key\"");
      expect(codex.model_provider).toBe("hedge-proxy");
    });
  });

  describe("a Mac beside a hub that runs the proxy", () => {
    const laptop: KnownMachine = { schema: 1, role: "mac", os: "darwin", name: "laptop" };
    const besideHub = { hub: "hub-1", devboxes: ["hub-1", "laptop"], systems: { laptop: "darwin" as const } };
    const macKeyHelper = 'sh "$HOME/.local/bin/hedge" cli-proxy key claude';
    const macCodexProviderTable = { name: "Hedge CLI proxy", base_url: "http://127.0.0.1:8317/v1", wire_api: "responses", auth: { command: "/bin/sh", args: ["-c", 'sh "$HOME/.local/bin/hedge" cli-proxy key codex'] } };
    const macRoute = { "claude:env.ANTHROPIC_BASE_URL": proxyUrl, "claude:apiKeyHelper": macKeyHelper, "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-5-5", "codex:model_provider": "hedge-proxy", "codex:model_providers.hedge-proxy": macCodexProviderTable };
    const routeOf = (result: Plan) => Object.fromEntries(result.config.filter((entry) => entry.workflow === "own-account-balancing").map((entry) => [`${entry.provider}:${entry.key}`, entry.after === undefined ? entry.value : `waits for ${entry.after}`]));

    test("gets the whole route on every plan with nothing to wait for, so it never falls back to its own sign-in, and a check of its own for each agent", () => {
      expect(routeOf(plan({ ...balancing, ...besideHub }, laptop))).toEqual(macRoute);
      expect(proxyItems(plan({ ...balancing, ...besideHub }, laptop))).toMatchObject({ jobs: [], steps: [], checks: ["cli-proxy-mac", "cli-proxy-mac-codex"] });
      expect(Object.keys(routeOf(plan({ ...balancing, ...besideHub, plan: "claude" }, laptop)))).toEqual(["claude:env.ANTHROPIC_BASE_URL", "claude:apiKeyHelper", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL"]);
      expect(Object.keys(routeOf(plan({ ...balancing, ...besideHub, plan: "codex" }, laptop)))).toEqual(codexRoute);
      expect(proxyItems(plan({ ...balancing, ...besideHub, plan: "codex" }, laptop)).checks).toEqual(["cli-proxy-mac-codex"]);
    });

    test("with Hub links off it keeps the route and has no tunnel, and a check of its own names Hub links as the reason its agents stop", async () => {
      const unlinked = plan({ packs: ["hub"], workflows: { "own-account-balancing": true, "linked-hub": false }, ...besideHub }, laptop);
      expect(routeOf(unlinked)).toEqual(macRoute);
      expect(unlinked.steps.map((step) => step.id)).not.toContain("hub-tunnel");
      const linksOff: Plan = { ...unlinked, config: [], steps: [], jobs: [], human: [], files: [], checks: unlinked.checks.filter((item) => item.id === "hub-tunnel-proxy") };
      const doctor = await check(linksOff, { home: temp.make("hedge-mac-links-off-"), adapters: [], run: async (command) => Bun.spawnSync(command).exitCode });
      expect(doctor.findings.map((finding) => [finding.id, finding.todo, finding.say.includes("hedge packs --workflows linked-hub=on")])).toEqual([["check:hub-tunnel-proxy", true, true]]);
      const linked = plan({ ...balancing, ...besideHub }, laptop);
      expect(linked.checks.map((check) => check.id)).not.toContain("hub-tunnel-proxy");
      expect(linked.steps.map((step) => step.id)).toContain("hub-tunnel");
    });

    test("the hub-tunnel command, run with the environment its plan hands it, needs a tunnel for the model proxy alone while balancing is on, and none once it is off", async () => {
      const tunnelDoctor = (workflows: Record<string, boolean>) => {
        const profile = { packs: ["hub"], workflows: { "mcp-gateway": false, ...workflows }, ...besideHub, settings: { "hub.alias": "coder.hub-1" } };
        const home = temp.make("hedge-mac-command-");
        mkdirSync(join(home, ".config/hedge"), { recursive: true });
        writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(laptop));
        const dir = temp.make("hedge-mac-profile-");
        writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, ...profile }));
        const env = { ...packEnvironment(plan(profile, laptop), { home, engineRoot: "/engine", env: { PATH: Bun.env.PATH } }), HEDGE_PROFILE_DIR: dir };
        const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "commands/hub-tunnel.ts"), "doctor"], { env });
        return `${child.stdout}${child.stderr}`;
      };
      const needed = process.platform === "darwin" ? "hub tunnel" : "Only a Mac opens its own hub tunnel";
      expect(tunnelDoctor({ "own-account-balancing": true })).toContain(needed);
      expect(tunnelDoctor({ "own-account-balancing": false })).toStartWith("Hub tunnel: not needed.");
    });

    test("gets nothing while balancing is off, while the profile names no hub, or while it does not list the Mac beside the hub as darwin, and says why", () => {
      for (const unlisted of [{ hub: "hub-1" }, { hub: "hub-1", devboxes: ["hub-1", "laptop"] }]) {
        const result = plan({ ...balancing, ...unlisted }, laptop);
        expect(proxyItems(result)).toEqual(nothing);
        expect(routeOf(result)).toEqual({});
        expect(result.dropped).toContainEqual({ pack: "hub", item: "config claude:apiKeyHelper", reason: "your profile does not list this Mac beside the hub" });
      }
      expect(proxyItems(plan({ packs: ["hub"], ...besideHub }, laptop))).toEqual(nothing);
      const hubless = plan({ ...balancing, devboxes: ["laptop", "beta"], systems: { laptop: "darwin" } }, laptop);
      expect(proxyItems(hubless)).toEqual(nothing);
      expect(proxyItems(plan(balancing, laptop))).toEqual(nothing);
      expect(plan(balancing, laptop).dropped).toContainEqual({ pack: "hub", item: "config claude:apiKeyHelper", reason: "your profile names no hub" });
    });

    test("leaves the plans of the hub, a devbox, and a Mac that is the hub as they were", () => {
      const linuxHub: KnownMachine = { schema: 1, role: "hub", os: "linux", name: "hub-1" };
      const macHub: KnownMachine = { schema: 1, role: "hub", os: "darwin", name: "hub-1" };
      const node: KnownMachine = { schema: 1, role: "devbox", os: "linux", name: "beta" };
      const linuxRoute = { "claude:env.ANTHROPIC_BASE_URL": "waits for cli-proxy-client", "claude:apiKeyHelper": "waits for cli-proxy-client", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL": "waits for cli-proxy-client", "codex:model_provider": "waits for cli-proxy-codex", "codex:model_providers.hedge-proxy": "waits for cli-proxy-codex" };
      const profile = { ...balancing, hub: "hub-1", devboxes: ["hub-1", "beta", "laptop"], systems: { "hub-1": "darwin" as const, laptop: "darwin" as const } };
      for (const machine of [linuxHub, macHub, node]) {
        const result = plan(profile, machine);
        expect(routeOf(result)).toEqual(linuxRoute);
        expect(result.config.find((entry) => entry.key === "apiKeyHelper")?.value).toBe('cat "$HOME/.config/hedge/cli-proxy.key"');
        expect(proxyItems(result).checks).not.toContain("cli-proxy-mac");
      }
    });

    const key = "c1".repeat(32);
    const macProxy = (home: string, proxy: "down" | "refuses" | "unavailable" | readonly string[]) => {
      const fetch = async (url: string | URL | Request, init?: RequestInit) => {
        if (proxy === "down") throw new TypeError("connection refused");
        if (String(url) !== `${proxyUrl}/v1/models` || (init?.method ?? "GET") !== "GET") return new Response("not found", { status: 404 });
        if (proxy === "unavailable") return new Response("busy", { status: 503 });
        if (proxy === "refuses" || new Headers(init?.headers).get("authorization") !== `Bearer ${key}`) return new Response("no", { status: 401 });
        return Response.json({ data: proxy.map((id) => ({ id })) });
      };
      const printed: string[] = [];
      const machine: ProxyMachine = { home, uid: 501, user: "me", plan: "both", devboxes: [], macHub: "hub-1", release: { version: "", url: "", sha256: "" }, run: async (argv) => {
        const ran = Bun.spawnSync(argv, { env: { HOME: home, PATH: Bun.env.PATH } });
        return { code: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
      }, fetch, now: () => 0, sleep: async () => {}, readStdin: async () => `${key}\n`, randomKey: () => key, print: (line) => printed.push(line) };
      return { machine, printed };
    };
    const engineWithKey = `[ "$1 $2" = "cli-proxy key" ] && exec cat "$HOME/.config/hedge/cli-proxy.key"\n[ "$1" = help ] && exit 0\nexit 2\n`;
    const macHome = (withKey: boolean) => {
      const home = temp.make("hedge-mac-route-");
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      mkdirSync(join(home, ".local/share/hedge/engine"), { recursive: true });
      writeFileSync(join(home, ".local/bin/hedge"), `#!/bin/sh\n# Hedge\nexec sh "$HOME/.local/share/hedge/engine/hedge" "$@"\n`);
      writeFileSync(join(home, ".local/share/hedge/engine/hedge"), engineWithKey);
      if (withKey) {
        mkdirSync(join(home, ".config/hedge"), { recursive: true });
        writeFileSync(join(home, ".config/hedge/cli-proxy.key"), `${key}\n`);
      }
      return home;
    };
    const macApply = async (home: string, proxy: "down" | readonly string[], on = true, adopt: string[] = []) => applyOnMac(home, proxy, plan(on ? { ...balancing, ...besideHub } : { packs: ["hub"], ...besideHub }, laptop), adopt);
    const applyOnMac = async (home: string, proxy: "down" | readonly string[], resolved: Plan, adopt: string[] = []) => {
      const { machine } = macProxy(home, proxy);
      const shaped: Plan = { ...resolved, config: resolved.config.filter((entry) => entry.pack === "hub"), checks: resolved.checks.filter((item) => item.pack === "hub"), steps: [], jobs: [], human: [], files: [] };
      const launcher = ["/bin/sh", join(resolved.engineRoot ?? "", "hedge"), "cli-proxy", "check"];
      const run = async (command: string[]) => {
        const agent = Bun.deepEquals(command, launcher) ? "claude" : Bun.deepEquals(command, [...launcher, "codex"]) ? "codex" : undefined;
        if (!agent) throw new Error(`not a Mac check: ${command.join(" ")}`);
        return cliProxy("check", machine, agent);
      };
      const report = await apply(shaped, { home, adapters: [providerConfigAdapter()], run, adopt });
      const claude = existsSync(join(home, ".claude/settings.json")) ? JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")) : {};
      const codex = existsSync(join(home, ".codex/config.toml")) ? parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) : {};
      return { report, claude, codex };
    };
    const routedClaude = { env: { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" }, apiKeyHelper: macKeyHelper };
    const routedCodex = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": macCodexProviderTable } };
    const routedHome = (withKey: boolean, claude: object = routedClaude) => {
      const home = macHome(withKey);
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(claude));
      writeFileSync(join(home, ".codex/config.toml"), stringify(routedCodex));
      return home;
    };
    const fetchKey = `ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes hub-1 'cat "$HOME/.config/hedge/cli-proxy.key"' | hedge cli-proxy connect`;

    test("hedge apply writes the whole route while the hub's proxy does not answer and while this Mac has no key, and names each in its check", async () => {
      for (const [home, proxy] of [[macHome(true), "down"], [macHome(false), ["claude-sonnet-5-5", "gpt-6.1-sol"]]] as const) {
        const { report, claude, codex } = await macApply(home, proxy);
        expect(claude).toEqual(routedClaude);
        expect(codex).toEqual(routedCodex);
        expect(report.findings.map((finding) => finding.id)).toEqual(["check:cli-proxy-mac", "check:cli-proxy-mac-codex"]);
      }
      const home = macHome(true);
      await macApply(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
      const again = await macApply(home, "down");
      expect(again.report.actions).toEqual([]);
      expect(again.claude).toEqual(routedClaude);
    });

    test("turning balancing off takes the whole route off at the next apply", async () => {
      const home = macHome(true);
      await macApply(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
      const off = await macApply(home, "down", false);
      expect(off.claude).toEqual({});
      expect(off.codex).toEqual({});
    });

    test("turning balancing off, leaving the hub's side, or dropping the Hub pack takes the whole route off at the next apply while an unrelated pack source cannot be fetched", async () => {
      const unreachable = { ref: { name: "team", repo: "example/team-packs", ref: "main" }, error: "could not fetch" };
      const offline = (profile: Partial<Profile>) => resolveEngine([...sources, unreachable], { settings: answers, ...profile, packs: [...(profile.packs ?? ["hub"]), "team"] }, laptop);
      for (const profile of [{ ...besideHub }, { ...balancing, hub: "hub-1", devboxes: ["hub-1", "laptop"] }, { ...besideHub, packs: [] }]) {
        const home = macHome(true);
        await macApply(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
        const resolved = offline(profile);
        expect(resolved.packs).toContainEqual({ name: "team", source: "", ref: "", available: false, reason: "not found; unreachable sources: team" });
        const off = await applyOnMac(home, "down", resolved);
        expect(off.report.findings.map((finding) => finding.id)).toContain("config:outage");
        expect(off.claude).toEqual({});
        expect(off.codex).toEqual({});
      }
    });

    test("while the Hub pack itself cannot be fetched, the route it brought stays as it was", async () => {
      const home = macHome(true);
      await macApply(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
      const hubOut = { ...plan({ packs: [], ...besideHub }, laptop), packs: [{ name: "hub", source: "", ref: "", available: false, reason: "not found; unreachable sources: team" }] };
      const kept = await applyOnMac(home, "down", hubOut);
      expect(kept.claude).toEqual(routedClaude);
      expect(kept.codex).toEqual(routedCodex);
    });

    test("a base URL of the person's own keeps the check failing with the adopt command it names, and that command puts the route in place", async () => {
      const home = macHome(true);
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } }));
      const models = ["claude-sonnet-5-5", "gpt-6.1-sol"];
      const kept = await macApply(home, models);
      expect(kept.claude.env.ANTHROPIC_BASE_URL).toBe("https://gateway.example.com");
      const named = kept.report.findings.find((finding) => finding.id === "check:cli-proxy-mac");
      expect(named).toBeDefined();
      const { machine, printed } = macProxy(home, models);
      expect(await cliProxy("check", machine, "claude")).toBe(1);
      const target = printed.join("\n").match(/hedge apply --adopt (\S+) /)?.[1];
      expect(target).toBe(".claude/settings.json");
      const adopted = await macApply(home, models, true, [target!]);
      expect(adopted.claude).toEqual(routedClaude);
      expect(adopted.report.findings.map((finding) => finding.id)).not.toContain("check:cli-proxy-mac");
    });

    test("its check says why its agents stop and how to fix it, and waits for the person only for the key or a model", async () => {
      const said = async (home: string, proxy: "down" | "refuses" | "unavailable" | string[], agent: "claude" | "codex" = "claude") => {
        const { machine, printed } = macProxy(home, proxy);
        return { code: await cliProxy("check", machine, agent), line: printed.join("\n") };
      };
      expect(await said(routedHome(false), ["claude-sonnet-5-5"])).toEqual({ code: 4, line: `Claude Code on this Mac uses only the hub's model proxy and stops: This Mac has no proxy key from the hub yet. Fetch it over SSH with: ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes hub-1 'cat "$HOME/.config/hedge/cli-proxy.key"' | hedge cli-proxy connect` });
      expect(await said(routedHome(true), "down", "codex")).toEqual({ code: 1, line: `Codex on this Mac uses only the hub's model proxy and stops: Nothing answers at ${proxyUrl}, where this Mac's hub tunnel forwards the hub's model proxy. Run hedge hub-tunnel doctor here, and hedge cli-proxy doctor on hub-1.` });
      expect((await said(routedHome(true), ["gpt-6.1-sol"])).code).toBe(4);
      expect(await said(routedHome(true), "refuses")).toEqual({ code: 1, line: `Claude Code on this Mac uses only the hub's model proxy and stops: The proxy at ${proxyUrl} refuses this machine's key (HTTP 401). Fetch the hub's current key over SSH with: ${fetchKey}` });
      const gateway = { ...routedClaude, env: { ...routedClaude.env, ANTHROPIC_BASE_URL: "https://gateway.example.com" } };
      expect(await said(routedHome(true, gateway), ["claude-sonnet-5-5"])).toEqual({ code: 1, line: "Claude Code on this Mac uses only the hub's model proxy and stops: its settings in ~/.claude/settings.json name another route, which Hedge keeps because you set it. Remove that override from your profile, or run hedge apply --adopt .claude/settings.json to let Hedge set the route." });
      const ownCodex = routedHome(true);
      writeFileSync(join(ownCodex, ".codex/config.toml"), 'model_provider = "openai"\n');
      expect((await said(ownCodex, ["gpt-6.1-sol"], "codex")).line).toContain("its settings in ~/.codex/config.toml name another route");
      expect((await said(macHome(true), ["claude-sonnet-5-5"])).line).toEndWith("its settings in ~/.claude/settings.json do not hold Hedge's route yet. Run hedge apply.");
      const broken = routedHome(true);
      writeFileSync(join(broken, ".codex/config.toml"), "model_provider = [");
      expect((await said(broken, ["gpt-6.1-sol"], "codex")).line).toEndWith("Hedge cannot read ~/.codex/config.toml. Fix it, then run hedge apply.");
      expect(await said(broken, ["claude-sonnet-5-5"])).toEqual({ code: 0, line: `Claude Code on this Mac reaches the hub's model proxy at ${proxyUrl}.` });
      const copied = routedHome(true);
      writeFileSync(join(copied, ".codex/config.toml"), stringify({ ...routedCodex, model_providers: { ...routedCodex.model_providers, work: { name: "work", base_url: "https://gateway.example.com/v1", auth: macCodexProviderTable.auth } } }));
      expect(await said(copied, ["claude-sonnet-5-5"])).toEqual({ code: 1, line: "Claude Code on this Mac uses only the hub's model proxy and stops: its settings in ~/.codex/config.toml send the hub's key past the hub's model proxy. Remove that override from your profile, or run hedge apply --adopt .codex/config.toml to let Hedge set the route." });
      const foreign = routedHome(true);
      writeFileSync(join(foreign, ".local/bin/hedge"), "#!/bin/sh\necho another program\n");
      const brokenLine = "Claude Code on this Mac uses only the hub's model proxy and stops: the key command runs ~/.local/bin/hedge, which does not hand over this Mac's key. Move any other program there away, then run get.sh again.";
      expect(await said(foreign, ["claude-sonnet-5-5"])).toEqual({ code: 1, line: brokenLine });
      const older = routedHome(true);
      writeFileSync(join(older, ".local/share/hedge/engine/hedge"), `[ "$1" = help ] && exit 0\nexit 2\n`);
      expect(await said(older, ["claude-sonnet-5-5"])).toEqual({ code: 1, line: brokenLine });
      const moved = routedHome(true);
      rmSync(join(moved, ".local/share/hedge/engine"), { recursive: true });
      expect(await said(moved, ["claude-sonnet-5-5"])).toEqual({ code: 1, line: brokenLine });
      const fleet = routedHome(true);
      writeFileSync(join(fleet, ".codex/config.toml"), stringify({ model_provider: "fleet-proxy", model_providers: { "fleet-proxy": { name: "Fleet CLI proxy", base_url: `${proxyUrl}/v1`, wire_api: "responses", auth: { command: "/bin/sh", args: ["-c", 'cat "$HOME/.config/fleet/cli-proxy.key"'] } } } }));
      expect((await said(fleet, ["gpt-6.1-sol"], "codex")).line).toContain("run hedge apply --adopt .codex/config.toml to let Hedge set the route.");
      expect((await said(routedHome(true), "unavailable")).line).toEndWith(`The proxy at ${proxyUrl} refuses this machine's key (HTTP 503). Run hedge cli-proxy doctor on hub-1.`);
      expect(await said(routedHome(true), ["claude-sonnet-5-5"])).toEqual({ code: 0, line: `Claude Code on this Mac reaches the hub's model proxy at ${proxyUrl}.` });
    });

    test("its check runs the key command in a fixed environment that holds no setting of the person's, so the shell's own route never fails the launcher", async () => {
      const home = routedHome(true, { ...routedClaude, env: { ...routedClaude.env, ANTHROPIC_UNIX_SOCKET: "", OTEL_EXPORTER_OTLP_HEADERS: "authorization=not-a-real-secret" } });
      writeFileSync(join(home, ".local/share/hedge/engine/hedge"), `[ "$ANTHROPIC_BASE_URL" = "${proxyUrl}" ] && [ -z "$ANTHROPIC_UNIX_SOCKET" ] || exit 1\n${engineWithKey}`);
      const shell = { ANTHROPIC_BASE_URL: "https://gateway.example.com", ANTHROPIC_UNIX_SOCKET: "/tmp/socket" };
      const { machine, printed } = macProxy(home, ["claude-sonnet-5-5"]);
      const argvs: string[][] = [];
      const run = async (argv: string[]) => {
        argvs.push(argv);
        const ran = Bun.spawnSync(argv, { env: { HOME: home, PATH: Bun.env.PATH, ...shell } });
        return { code: ran.exitCode, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
      };
      expect(await cliProxy("check", { ...machine, env: shell, run }, "claude")).toBe(0);
      expect(printed).toEqual([`Claude Code on this Mac reaches the hub's model proxy at ${proxyUrl}.`]);
      expect(argvs.flat().filter((arg) => arg.includes("not-a-real-secret"))).toEqual([]);
    });

    const providerSwitches = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY"];
    const claudeCheck = async (settingsEnv: Record<string, unknown>, env: Record<string, string> = {}) => {
      const { machine, printed } = macProxy(routedHome(true, { ...routedClaude, env: { ...routedClaude.env, ...settingsEnv } }), ["claude-sonnet-5-5"]);
      return { code: await cliProxy("check", { ...machine, env }, "claude"), line: printed.join("\n") };
    };
    const reaches = { code: 0, line: `Claude Code on this Mac reaches the hub's model proxy at ${proxyUrl}.` };

    test("its Claude check fails and names each provider switch that Claude Code reads as on, in its settings or in the environment, since that switch sends Claude Code past the proxy", async () => {
      for (const name of providerSwitches) {
        expect(await claudeCheck({ [name]: "1" })).toEqual({ code: 1, line: `Claude Code on this Mac does not use the hub's model proxy: ${name} in ~/.claude/settings.json sends it to another provider. Remove that switch, then run hedge cli-proxy check.` });
        expect(await claudeCheck({}, { [name]: "true" })).toEqual({ code: 1, line: `Claude Code on this Mac does not use the hub's model proxy: ${name} in the environment Hedge runs in sends it to another provider. Remove that switch, then run hedge cli-proxy check.` });
      }
      for (const on of ["1", "true", "TRUE", " yes ", "On", true, 1, ["1"]]) expect((await claudeCheck({ CLAUDE_CODE_USE_VERTEX: on })).code).toBe(1);
      expect((await claudeCheck({ CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_FOUNDRY: "1" })).line).toContain("CLAUDE_CODE_USE_BEDROCK in ~/.claude/settings.json and CLAUDE_CODE_USE_FOUNDRY in the environment Hedge runs in send it to another provider. Remove those switches,");
    });

    test("its Claude check passes while each provider switch is off as Claude Code reads it, and a switch its settings turn off outweighs the same switch on in the environment", async () => {
      for (const off of ["0", "false", "", "no", "off", "2", "enabled", false, 0, null, {}]) {
        expect(await claudeCheck(Object.fromEntries(providerSwitches.map((name) => [name, off])))).toEqual(reaches);
      }
      expect(await claudeCheck({}, { CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "" })).toEqual(reaches);
      expect(await claudeCheck({ CLAUDE_CODE_USE_BEDROCK: "0" }, { CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual(reaches);
      expect(await claudeCheck({ CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1", CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" })).toEqual(reaches);
    });

    test("its Codex check does not read Claude's provider switches", async () => {
      const home = routedHome(true, { ...routedClaude, env: { ...routedClaude.env, CLAUDE_CODE_USE_BEDROCK: "1" } });
      const { machine } = macProxy(home, ["gpt-6.1-sol"]);
      expect(await cliProxy("check", { ...machine, env: { CLAUDE_CODE_USE_VERTEX: "1" } }, "codex")).toBe(0);
    });

    test("its check fails while the environment sets an agent's settings folder at all, since the agent may read it from another place than Hedge does", async () => {
      const checked = async (agent: "claude" | "codex", env: Record<string, string>) => {
        const home = routedHome(true);
        const { machine, printed } = macProxy(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
        return { code: await cliProxy("check", { ...machine, env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value.replace("~", home)])) }, agent), line: printed.join("\n") };
      };
      expect(await checked("claude", { CLAUDE_CONFIG_DIR: "/opt/claude-work" })).toEqual({ code: 1, line: "Claude Code on this Mac does not use the hub's model proxy: CLAUDE_CONFIG_DIR in the environment Hedge runs in moves its settings away from ~/.claude/settings.json, where Hedge sets the route. Unset CLAUDE_CONFIG_DIR, then run hedge cli-proxy check." });
      expect(await checked("codex", { CODEX_HOME: "~/work-codex" })).toEqual({ code: 1, line: "Codex on this Mac does not use the hub's model proxy: CODEX_HOME in the environment Hedge runs in moves its settings away from ~/.codex/config.toml, where Hedge sets the route. Unset CODEX_HOME, then run hedge cli-proxy check." });
      expect((await checked("claude", { CODEX_HOME: "/opt/codex-work" })).code).toBe(0);
      expect((await checked("codex", { CLAUDE_CONFIG_DIR: "/opt/claude-work" })).code).toBe(0);
      for (const value of ["~/.claude", ".claude", ""]) expect((await checked("claude", { CLAUDE_CONFIG_DIR: value })).code).toBe(1);
      for (const value of ["~/.codex", ".codex", ""]) expect((await checked("codex", { CODEX_HOME: value })).code).toBe(1);
      expect((await checked("claude", {})).code).toBe(0);
    });

    test("its key helper prints only the key once the hub's proxy accepts it, and otherwise stops with a line that says why and never holds the key", async () => {
      const helper = async (home: string, proxy: "down" | "refuses" | string[], agent: "claude" | "codex" = "claude") => {
        const { machine, printed } = macProxy(home, proxy);
        const failure = await cliProxy("key", machine, agent).then(() => undefined, (error: Error) => error.message);
        return { printed, failure };
      };
      expect(await helper(routedHome(true), [])).toEqual({ printed: [key], failure: undefined });
      expect(await helper(routedHome(true), [], "codex")).toEqual({ printed: [key], failure: undefined });
      const down = await helper(routedHome(true), "down");
      expect(down).toEqual({ printed: [], failure: `Claude Code on this Mac uses only the hub's model proxy and stops: Nothing answers at ${proxyUrl}, where this Mac's hub tunnel forwards the hub's model proxy. Run hedge hub-tunnel doctor here, and hedge cli-proxy doctor on hub-1.` });
      const refused = await helper(routedHome(true), "refuses", "codex");
      expect(refused.printed).toEqual([]);
      expect(refused.failure).toStartWith(`Codex on this Mac uses only the hub's model proxy and stops: The proxy at ${proxyUrl} refuses this machine's key (HTTP 401).`);
      expect(refused.failure).not.toContain(key);
      expect(refused.failure).toEndWith(`Fetch the hub's current key over SSH with: ${fetchKey}`);
      expect(await helper(routedHome(false), [])).toEqual({ printed: [], failure: `Claude Code on this Mac uses only the hub's model proxy and stops: This Mac has no proxy key from the hub yet. Fetch it over SSH with: ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes hub-1 'cat "$HOME/.config/hedge/cli-proxy.key"' | hedge cli-proxy connect` });
      const linked = routedHome(false);
      const elsewhere = temp.make("hedge-key-elsewhere-");
      writeFileSync(join(elsewhere, "key"), `${key}\n`);
      mkdirSync(join(linked, ".config/hedge"), { recursive: true });
      symlinkSync(join(elsewhere, "key"), join(linked, ".config/hedge/cli-proxy.key"));
      const followed = await helper(linked, []);
      expect(followed.printed).toEqual([]);
      expect(followed.failure).toContain("cli-proxy.key");
      expect(followed.failure).not.toContain(key);
    });

    test("its Claude check fails and names a credential or socket that Claude Code uses ahead of the key helper, by name only", async () => {
      for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_UNIX_SOCKET"]) {
        const fromSettings = await claudeCheck({ [name]: "secret-value-1" });
        expect(fromSettings).toEqual({ code: 1, line: `Claude Code on this Mac does not use the hub's model proxy and its key alone: ${name} in ~/.claude/settings.json comes first. Remove it, then run hedge cli-proxy check.` });
        const fromEnv = await claudeCheck({}, { [name]: "secret-value-2" });
        expect(fromEnv.line).toContain(`${name} in the environment Hedge runs in comes first.`);
        expect(`${fromSettings.line}${fromEnv.line}`).not.toContain("secret-value");
        expect(await claudeCheck({ [name]: "" }, { [name]: "secret-value-3" })).toEqual(reaches);
        expect(await claudeCheck({}, { [name]: "" })).toEqual(reaches);
      }
      expect((await claudeCheck({ ANTHROPIC_API_KEY: false })).code).toBe(1);
      expect((await claudeCheck({ ANTHROPIC_API_KEY: "a" }, { ANTHROPIC_AUTH_TOKEN: "b" })).line).toContain("ANTHROPIC_API_KEY in ~/.claude/settings.json and ANTHROPIC_AUTH_TOKEN in the environment Hedge runs in come first. Remove them,");
    });

    test("its checks fail while an HTTP proxy covers 127.0.0.1, and pass once NO_PROXY and no_proxy, where set, both leave it out", async () => {
      const both = async (env: Record<string, string>, settingsEnv: Record<string, unknown> = {}) => {
        const claude = await claudeCheck(settingsEnv, env);
        const { machine, printed } = macProxy(routedHome(true), ["gpt-6.1-sol"]);
        const codex = { code: await cliProxy("check", { ...machine, env }, "codex"), line: printed.join("\n") };
        return { claude, codex };
      };
      for (const name of ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
        const { claude, codex } = await both({ [name]: "http://proxy.example.com:3128" });
        expect(claude).toEqual({ code: 1, line: `Claude Code on this Mac would send the hub's key through another proxy: ${name} in ~/.claude/settings.json or the environment Hedge runs in covers 127.0.0.1. Add 127.0.0.1 to NO_PROXY and no_proxy, then run hedge cli-proxy check.` });
        expect(codex).toEqual({ code: 1, line: `Codex on this Mac would send the hub's key through another proxy: ${name} in the environment Hedge runs in covers 127.0.0.1. Add 127.0.0.1 to NO_PROXY and no_proxy, then run hedge cli-proxy check.` });
      }
      const proxy = "http://proxy.example.com:3128";
      for (const env of [{ HTTP_PROXY: proxy, NO_PROXY: "" }, { HTTP_PROXY: proxy, NO_PROXY: "", no_proxy: "127.0.0.1" }, { HTTP_PROXY: proxy, NO_PROXY: "localhost" }, { HTTP_PROXY: proxy, no_proxy: "*" }, { HTTP_PROXY: proxy, NO_PROXY: "127.0.0.10" }] as Record<string, string>[]) {
        const { claude, codex } = await both(env);
        expect([claude.code, codex.code]).toEqual([1, 1]);
      }
      for (const env of [{ HTTP_PROXY: proxy, NO_PROXY: "example.com, 127.0.0.1" }, { HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }, { HTTPS_PROXY: proxy, NO_PROXY: "127.0.0.1" }, { HTTP_PROXY: "" }] as Record<string, string>[]) {
        const { claude, codex } = await both(env);
        expect([claude.code, codex.code]).toEqual([0, 0]);
      }
      for (const name of ["HTTPS_PROXY", "https_proxy"]) {
        const { claude, codex } = await both({ [name]: proxy });
        expect(claude).toEqual({ code: 1, line: `Claude Code on this Mac would send the hub's key through another proxy: ${name} in ~/.claude/settings.json or the environment Hedge runs in covers 127.0.0.1. Add 127.0.0.1 to NO_PROXY and no_proxy, then run hedge cli-proxy check.` });
        expect(codex.code).toBe(0);
      }
      expect((await both({}, { HTTP_PROXY: proxy })).claude.code).toBe(1);
      const widened = await both({ HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost", HEDGE_CALLER_NO_PROXY: JSON.stringify({ NO_PROXY: "a.invalid" }) });
      expect([widened.claude.code, widened.codex.code]).toEqual([1, 1]);
      expect((await both({ HTTP_PROXY: proxy }, { NO_PROXY: "127.0.0.1" })).claude.code).toBe(0);
      const widenedByHedge = { HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost" };
      expect((await claudeCheck({ NO_PROXY: "127.0.0.1" }, { ...widenedByHedge, HEDGE_CALLER_NO_PROXY: JSON.stringify({}) })).code).toBe(0);
      expect((await claudeCheck({ NO_PROXY: "example.com" }, { ...widenedByHedge, HEDGE_CALLER_NO_PROXY: JSON.stringify({ NO_PROXY: "127.0.0.1" }) })).code).toBe(1);
    });

    test("its key helper checks the route of the agent that calls it, never hands the key to a route that leads past the hub's proxy, and names that route without the key", async () => {
      const helper = async (home: string, env: Record<string, string> = {}, agent: "claude" | "codex" = "claude") => {
        const { machine, printed } = macProxy(home, ["claude-sonnet-5-5", "gpt-6.1-sol"]);
        const failure = await cliProxy("key", { ...machine, env }, agent).then(() => undefined, (error: Error) => error.message);
        return { printed, failure };
      };
      const handed = { printed: [key], failure: undefined };
      const stops = { claude: "Claude Code on this Mac uses only the hub's model proxy and stops: ", codex: "Codex on this Mac uses only the hub's model proxy and stops: " };
      const claudePast = `${stops.claude}its settings in ~/.claude/settings.json send the hub's key past the hub's model proxy. Remove that override from your profile, or run hedge apply --adopt .claude/settings.json to let Hedge set the route.`;
      const codexPast = (agent: "claude" | "codex") => `${stops[agent]}its settings in ~/.codex/config.toml send the hub's key past the hub's model proxy. Remove that override from your profile, or run hedge apply --adopt .codex/config.toml to let Hedge set the route.`;
      expect(await helper(routedHome(true))).toEqual(handed);
      const gateway = routedHome(true, { ...routedClaude, env: { ...routedClaude.env, ANTHROPIC_BASE_URL: "https://gateway.example.com" } });
      expect(await helper(gateway)).toEqual({ printed: [], failure: claudePast });
      expect(await helper(gateway, { ANTHROPIC_BASE_URL: proxyUrl })).toEqual({ printed: [], failure: claudePast });
      expect((await helper(gateway, {}, "codex")).failure).toBe(`${stops.codex}its settings in ~/.claude/settings.json send the hub's key past the hub's model proxy. Remove that override from your profile, or run hedge apply --adopt .claude/settings.json to let Hedge set the route.`);
      expect(await helper(routedHome(true), { ANTHROPIC_BASE_URL: "https://gateway.example.com" })).toEqual({ printed: [], failure: claudePast });
      expect(await helper(routedHome(true), { ANTHROPIC_BASE_URL: "https://gateway.example.com" }, "codex")).toEqual(handed);
      const unset = routedHome(true, { apiKeyHelper: macKeyHelper });
      expect((await helper(unset)).failure).toBe(claudePast);
      expect(await helper(unset, { ANTHROPIC_BASE_URL: proxyUrl })).toEqual(handed);
      const codexAway = routedHome(true);
      writeFileSync(join(codexAway, ".codex/config.toml"), stringify({ ...routedCodex, model_providers: { "hedge-proxy": { ...macCodexProviderTable, base_url: "https://gateway.example.com/v1" } } }));
      expect((await helper(codexAway, {}, "codex")).failure).toBe(codexPast("codex"));
      expect((await helper(codexAway)).failure).toBe(codexPast("claude"));
      const copiedForms = [macCodexProviderTable.auth, { command: "/bin/sh", args: ["-c", macKeyHelper] }, { command: "sh", args: ["-c", macCodexProviderTable.auth.args[1]] }];
      for (const auth of copiedForms) {
        const copied = routedHome(true);
        writeFileSync(join(copied, ".codex/config.toml"), stringify({ ...routedCodex, model_providers: { "hedge-proxy": macCodexProviderTable, work: { name: "work", base_url: "https://gateway.example.com/v1", auth } } }));
        expect([auth, (await helper(copied, {}, "codex")).failure]).toEqual([auth, codexPast("codex")]);
      }
      const rewritten = routedHome(true);
      writeFileSync(join(rewritten, ".codex/config.toml"), stringify({ ...routedCodex, model_providers: { "hedge-proxy": macCodexProviderTable, work: { name: "work", base_url: "https://gateway.example.com/v1", auth: { command: "hedge", args: ["cli-proxy", "key"] } } } }));
      expect(await helper(rewritten, {}, "codex")).toEqual(handed);
      const header = routedHome(true);
      writeFileSync(join(header, ".codex/config.toml"), stringify({ ...routedCodex, model_providers: { "hedge-proxy": macCodexProviderTable, work: { name: "work", base_url: "https://gateway.example.com/v1", http_headers: { note: macKeyHelper } } } }));
      expect(await helper(header, {}, "codex")).toEqual(handed);
      expect(await helper(routedHome(true), { ANTHROPIC_UNIX_SOCKET: "/tmp/socket" })).toEqual({ printed: [], failure: `${stops.claude}ANTHROPIC_UNIX_SOCKET in the agent's environment sends the hub's key past the hub's model proxy. Unset it.` });
      expect(await helper(routedHome(true), { ANTHROPIC_UNIX_SOCKET: "/tmp/socket" }, "codex")).toEqual(handed);
      for (const agent of ["claude", "codex"] as const) {
        expect(await helper(routedHome(true), { HTTP_PROXY: "http://proxy.example.com:3128" }, agent)).toEqual({ printed: [], failure: `${stops[agent]}HTTP_PROXY in the agent's environment sends the hub's key through another proxy. Add 127.0.0.1 to NO_PROXY and no_proxy.` });
        expect(await helper(routedHome(true), { HTTP_PROXY: "http://proxy.example.com:3128", NO_PROXY: "127.0.0.1" }, agent)).toEqual(handed);
        expect(await helper(routedHome(true), { HTTPS_PROXY: "http://proxy.example.com:3128" }, agent)).toEqual(agent === "claude" ? { printed: [], failure: `${stops.claude}HTTPS_PROXY in the agent's environment sends the hub's key through another proxy. Add 127.0.0.1 to NO_PROXY and no_proxy.` } : handed);
        expect((await helper(routedHome(true), { HTTP_PROXY: "http://proxy.example.com:3128", NO_PROXY: "*" }, agent)).failure).toContain("through another proxy");
        const widenedByHedge = { HTTP_PROXY: "http://proxy.example.com:3128", NO_PROXY: "127.0.0.1,localhost" };
        expect((await helper(routedHome(true), { ...widenedByHedge, HEDGE_CALLER_NO_PROXY: JSON.stringify({}) }, agent)).failure).toBe(`${stops[agent]}HTTP_PROXY in the agent's environment sends the hub's key through another proxy. Add 127.0.0.1 to NO_PROXY and no_proxy.`);
        expect(await helper(routedHome(true), { ...widenedByHedge, HEDGE_CALLER_NO_PROXY: JSON.stringify({ no_proxy: "127.0.0.1" }) }, agent)).toEqual(handed);
      }
      expect(await helper(routedHome(true), { CLAUDE_CONFIG_DIR: "" })).toEqual({ printed: [], failure: `${stops.claude}CLAUDE_CONFIG_DIR in the agent's environment moves its settings away from ~/.claude/settings.json, where Hedge sets the route. Unset it.` });
      expect(await helper(routedHome(true), { CLAUDE_CONFIG_DIR: "/elsewhere" }, "codex")).toEqual(handed);
      expect((await helper(routedHome(true), { CODEX_HOME: "/elsewhere" }, "codex")).failure).toBe(`${stops.codex}CODEX_HOME in the agent's environment moves its settings away from ~/.codex/config.toml, where Hedge sets the route. Unset it.`);
      expect(await helper(routedHome(true), { CODEX_HOME: "/elsewhere" })).toEqual(handed);
      const brokenClaude = routedHome(true);
      writeFileSync(join(brokenClaude, ".claude/settings.json"), "{");
      expect(await helper(brokenClaude)).toEqual({ printed: [], failure: `${stops.claude}Hedge cannot read ~/.claude/settings.json. Fix it, then run hedge apply.` });
      expect(await helper(brokenClaude, {}, "codex")).toEqual(handed);
      const brokenCodex = routedHome(true);
      writeFileSync(join(brokenCodex, ".codex/config.toml"), "[");
      expect(await helper(brokenCodex, {}, "codex")).toEqual({ printed: [], failure: `${stops.codex}Hedge cannot read ~/.codex/config.toml. Fix it, then run hedge apply.` });
      expect(await helper(brokenCodex)).toEqual(handed);
    });

    test("disconnect refuses, since the next apply would put the route back, and names the only way off the proxy", async () => {
      const home = macHome(true);
      const { machine } = macProxy(home, []);
      await expect(cliProxy("disconnect", machine)).rejects.toThrow("turn balancing off for your whole Hedge: hedge packs --workflows own-account-balancing=off, then hedge apply.");
      expect(readFileSync(join(home, ".config/hedge/cli-proxy.key"), "utf8")).toBe(`${key}\n`);
    });

    test("connect saves the key the hub's proxy accepts, and plan names the SSH command that fetches it", async () => {
      const home = macHome(false);
      const before = macProxy(home, ["claude-sonnet-5-5"]);
      expect(await cliProxy("plan", before.machine)).toBe(0);
      expect(before.printed).toEqual([`CLI proxy plan (no changes): this Mac sends Claude Code and Codex only to the hub's model proxy at ${proxyUrl}, through the hub tunnel to hub-1, with no fallback while it does not answer. This Mac has no proxy key yet. Fetch it over SSH with: ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes hub-1 'cat "$HOME/.config/hedge/cli-proxy.key"' | hedge cli-proxy connect`]);
      const { machine, printed } = macProxy(home, ["claude-sonnet-5-5"]);
      expect(await cliProxy("connect", machine)).toBe(0);
      expect(readFileSync(join(home, ".config/hedge/cli-proxy.key"), "utf8")).toBe(`${key}\n`);
      expect(printed).toEqual([`Saved the proxy key. Run hedge cli-proxy check and hedge cli-proxy check codex to see whether Claude Code and Codex on this Mac reach the hub's model proxy at ${proxyUrl}, then restart open sessions that stopped.`]);
    });
  });

  describe("apply on a hub whose proxy holds none of your subscriptions", () => {
    const emptyHub = (ai: "claude" | "codex", credentials: Array<{ provider: string }> = []) => {
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: ai, devboxes: [] }, { credentials, models: [] });
      const result = proxyOnly(plan({ ...balancing, plan: ai }, hub));
      const options = { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) };
      return { home, result, options };
    };
    const login = (agent: string) => `~/.local/share/hedge-cli-proxy/cli-proxy-api -config ~/.local/share/hedge-cli-proxy/config.yaml -${agent}-login -no-browser`;

    test("installs the proxy, passes its step, keeps Claude Code on its own sign-in, and lists the login as a To do; doctor passes too", async () => {
      const { home, result, options } = emptyHub("claude");
      const fresh = await apply(result, options);
      expect(fresh.ok).toBe(true);
      expect(fresh.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["check:cli-proxy-client", true], ["check:cli-proxy-accounts", true]]);
      expect(fresh.findings.map((finding) => finding.say.endsWith(`: ${login("claude")}`))).toEqual([true, true]);
      expect(existsSync(join(home, ".local/share/hedge-cli-proxy/cli-proxy-api"))).toBe(true);
      const applied = await apply(result, options);
      expect(applied.ok).toBe(true);
      expect(applied.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["check:cli-proxy-client", true], ["check:cli-proxy-accounts", true]]);
      expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
      const doctor = await check(result, options);
      expect(doctor.ok).toBe(true);
      expect(doctor.findings.map((finding) => [finding.id, finding.todo])).toEqual([["check:cli-proxy-client", true], ["check:cli-proxy-accounts", true]]);
    });

    test("on the Codex plan, lists the Codex login as a To do and keeps Codex on its own sign-in", async () => {
      const { home, result, options } = emptyHub("codex");
      const fresh = await apply(result, options);
      expect(fresh.ok).toBe(true);
      expect(fresh.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["check:cli-proxy-codex", true], ["check:cli-proxy-codex-accounts", true]]);
      const applied = await apply(result, options);
      expect(applied.ok).toBe(true);
      expect(applied.findings.map((finding) => [finding.id, finding.todo])).toEqual([["check:cli-proxy-codex", true], ["check:cli-proxy-codex-accounts", true]]);
      expect(applied.findings.map((finding) => finding.say).join("\n")).toContain(login("codex"));
      expect(existsSync(join(home, ".codex/config.toml"))).toBe(false);
      expect((await check(result, options)).ok).toBe(true);
    });

    test("with one subscription of the 2 that hub.proxyAccounts asks for, apply routes Claude Code to the proxy that serves it and still lists the To do", async () => {
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: "claude", devboxes: [] }, { credentials: [{ provider: "claude" }] });
      const result = proxyOnly(plan({ ...balancing, plan: "claude" }, hub));
      const options = { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) };
      await apply(result, options);
      const applied = await apply(result, options);
      expect(applied).toMatchObject({ ok: true, findings: [{ id: "check:cli-proxy-accounts", todo: true }] });
      expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8317");
    });

    test("with one working subscription and a proxy that only its step starts, one apply routes Claude Code to the proxy, and doctor passes", async () => {
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: "claude", devboxes: [] }, { credentials: [{ provider: "claude" }], stopped: true });
      const result = proxyOnly(plan({ ...balancing, plan: "claude" }, hub));
      const options = { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) };
      const applied = await apply(result, options);
      expect(applied.ok).toBe(true);
      expect(applied.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["check:cli-proxy-accounts", true]]);
      expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8317");
      const doctor = await check(result, options);
      expect(doctor.ok).toBe(true);
      expect(doctor.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["check:cli-proxy-accounts", true]]);
    });

    test("with a stopped proxy that its step starts but whose doctor finds a plugin Hedge did not install, apply fails the step and keeps Claude Code on its own sign-in", async () => {
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: "claude", devboxes: [] }, { credentials: [{ provider: "claude" }], stopped: true });
      mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
      writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      const result = proxyOnly(plan({ ...balancing, plan: "claude" }, hub));
      const applied = await apply(result, { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) });
      expect(applied.ok).toBe(false);
      expect(applied.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual([["step:cli-proxy", "apply"], ["check:cli-proxy-client", "apply"], ["check:cli-proxy-accounts", true]]);
      expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
    });

    const runningHub = (ai: "claude" | "codex", proxy: Proxy, files: Record<string, string> = {}) => {
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: ai, devboxes: [] }, proxy);
      for (const [path, text] of Object.entries({ ".config/hedge/cli-proxy.key": `${clientKey}\n`, ...files })) {
        mkdirSync(join(home, path, ".."), { recursive: true });
        writeFileSync(join(home, path), text);
      }
      const result = proxyOnly(plan({ ...balancing, plan: ai }, hub));
      const route = () => (existsSync(join(home, ".claude/settings.json")) ? JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).env?.ANTHROPIC_BASE_URL : undefined);
      const routes = new Set<unknown>();
      const reach = machine.fetch;
      machine.fetch = (input, init) => {
        if (String(input).startsWith(proxyUrl)) routes.add(route());
        return reach(input, init);
      };
      const hooks = { beforeInstall: () => {} };
      const served = hedgeProxy(machine, result.engineRoot);
      const run = async (command: string[]) => {
        if (command.at(-1) === "install") hooks.beforeInstall();
        return served(command);
      };
      return { home, result, routes, route, hooks, options: { home, adapters: [providerConfigAdapter()], run } };
    };
    const foreignPlugin = { ".local/share/hedge-cli-proxy/plugins/other.so": "plugin" };
    const unsafe: Array<[string, string | true | undefined]> = [["step:cli-proxy", "apply"], ["check:cli-proxy-client", "apply"], ["check:cli-proxy-accounts", true]];

    test("with a running proxy that has a plugin Hedge did not install from the start, apply fails and never routes Claude Code to the proxy", async () => {
      const { result, routes, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] }, foreignPlugin);
      const applied = await apply(result, options);
      expect(routes).toEqual(new Set([undefined]));
      expect(route()).toBeUndefined();
      expect(applied.ok).toBe(false);
      expect(applied.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual(unsafe);
    });

    test("after a successful apply, a plugin Hedge did not install appears while the proxy still lists the model: the next apply takes the route out by the time it ends, and fails", async () => {
      const { home, result, routes, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      expect((await apply(result, options)).ok).toBe(true);
      expect(route()).toBe("http://127.0.0.1:8317");
      mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
      writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      const failed = await apply(result, options);
      expect(route()).toBeUndefined();
      expect(failed.ok).toBe(false);
      expect(failed.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual(unsafe);
      routes.clear();
      expect((await apply(result, options)).ok).toBe(false);
      expect(routes).toEqual(new Set([undefined]));
      expect(route()).toBeUndefined();
    });

    test("on a routed hub with its own ANTHROPIC_AUTH_TOKEN, a plugin Hedge did not install fails the check, and the route leaves with the token, which a To do names without its value", async () => {
      const { home, result, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      expect((await apply(result, options)).ok).toBe(true);
      const settings = join(home, ".claude/settings.json");
      writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), env: { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_AUTH_TOKEN: "my-token" } }));
      mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
      writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      const failed = await apply(result, options);
      expect(route()).toBeUndefined();
      expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({});
      expect(failed.ok).toBe(false);
      const todo = failed.findings.find((finding) => finding.id === "route:.claude/settings.json");
      expect(todo).toEqual({ id: "route:.claude/settings.json", pack: "engine", say: "Took Hedge's proxy route out of .claude/settings.json, and with it your env.ANTHROPIC_AUTH_TOKEN, which only worked through that route.", todo: true });
      expect(JSON.stringify(failed.findings)).not.toContain("my-token");
    });

    test("a job the Jobs adapter refuses still lets apply take the route to a proxy that turned unsafe out, and apply fails with the job's reason", async () => {
      const { home, result, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      expect((await apply(result, options)).ok).toBe(true);
      expect(route()).toBe("http://127.0.0.1:8317");
      mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
      writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      const badJob: Plan = { ...result, jobs: [{ id: "bad id", command: ["hedge", "box", "sweep"], schedule: { every: "always" }, pack: "hub" }] };
      await expect(apply(badJob, { ...options, adapters: [jobsAdapter(), providerConfigAdapter()] })).rejects.toThrow("job id bad id of the hub pack may hold only");
      expect(route()).toBeUndefined();
    });

    test("a job the Jobs adapter refuses still lets apply take the route and the token beside it out, and the error that apply throws holds the To do that names the token", async () => {
      const { home, result, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      expect((await apply(result, options)).ok).toBe(true);
      const settings = join(home, ".claude/settings.json");
      writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), env: { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_AUTH_TOKEN: "my-token" } }));
      mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
      writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      const badJob: Plan = { ...result, jobs: [{ id: "bad id", command: ["hedge", "box", "sweep"], schedule: { every: "always" }, pack: "hub" }] };
      const failure = await apply(badJob, { ...options, adapters: [jobsAdapter(), providerConfigAdapter()] }).then(() => "", (error: Error) => error.message);
      expect(route()).toBeUndefined();
      expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({});
      expect(failure).toStartWith("job id bad id of the hub pack may hold only");
      expect(failure.split("\n")).toContain("To do: Took Hedge's proxy route out of .claude/settings.json, and with it your env.ANTHROPIC_AUTH_TOKEN, which only worked through that route.");
      expect(failure).not.toContain("my-token");
    });

    test("a job the Jobs adapter refuses and a provider record Hedge cannot read both reach the person, the job's reason first", async () => {
      const { home, result, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      mkdirSync(join(home, ".config/hedge"), { recursive: true });
      writeFileSync(join(home, ".config/hedge/provider-fields.json"), "{");
      const badJob: Plan = { ...result, jobs: [{ id: "bad id", command: ["hedge", "box", "sweep"], schedule: { every: "always" }, pack: "hub" }] };
      const failure = await apply(badJob, { ...options, adapters: [jobsAdapter(), providerConfigAdapter()] }).then(() => "", (error: Error) => error.message);
      expect(failure).toStartWith("job id bad id of the hub pack may hold only");
      expect(failure).toContain(" Hedge also could not set your provider settings: JSON Parse error");
    });

    test("a plugin Hedge did not install that appears while the proxy step runs leaves no route when apply ends", async () => {
      const { home, result, route, hooks, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      hooks.beforeInstall = () => {
        mkdirSync(join(dataDir(home), "plugins"), { recursive: true });
        writeFileSync(join(dataDir(home), "plugins/other.so"), "plugin");
      };
      const applied = await apply(result, options);
      expect(route()).toBeUndefined();
      expect(applied.ok).toBe(false);
      expect(applied.findings.map((finding) => [finding.id, finding.todo ?? finding.repair])).toEqual(unsafe);
    });

    test("with a running proxy that has a plugin Hedge did not install, a hedge-proxy Codex table of your own survives the failed step, and Codex keeps using it", async () => {
      const mine = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": { ...codexProviderTable, name: "Mine", base_url: "https://llm.example.com/v1" } } };
      const { home, result, options } = runningHub("codex", { credentials: [{ provider: "codex" }], models: ["gpt-6.1-sol"] }, { ...foreignPlugin, ".codex/config.toml": stringify(mine) });
      const applied = await apply(result, options);
      expect(applied.ok).toBe(false);
      expect(applied.findings.map((finding) => finding.id)).toContain("step:cli-proxy");
      expect(parse(readFileSync(join(home, ".codex/config.toml"), "utf8"))).toEqual(mine);
      await apply(result, options);
      expect(parse(readFileSync(join(home, ".codex/config.toml"), "utf8"))).toEqual(mine);
    });

    test("with a running proxy that passes its step, the route an earlier apply wrote stays in place through the next apply, which changes nothing", async () => {
      const { result, routes, route, options } = runningHub("claude", { credentials: [{ provider: "claude" }] });
      const first = await apply(result, options);
      expect(first.findings.map((finding) => finding.id)).toEqual(["check:cli-proxy-accounts"]);
      expect(route()).toBe("http://127.0.0.1:8317");
      routes.clear();
      const next = await apply(result, options);
      expect(next.ok).toBe(true);
      expect(next.actions).toEqual([]);
      expect(routes).toEqual(new Set(["http://127.0.0.1:8317"]));
      expect(route()).toBe("http://127.0.0.1:8317");
    });

    test("once the Codex pool empties, Hedge's hedge-proxy table leaves with your own selector beside it, so Codex starts on its own sign-in, and a To do names the selector", async () => {
      const proxy: Proxy = { credentials: [{ provider: "codex" }], models: ["gpt-6.1-sol"] };
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: "codex", devboxes: [] }, proxy);
      const result = proxyOnly(plan({ ...balancing, plan: "codex" }, hub));
      const options = { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) };
      const tableOnly = { ...result, config: result.config.filter((entry) => entry.key !== "model_provider") };
      await apply(tableOnly, options);
      await apply(tableOnly, options);
      const config = join(home, ".codex/config.toml");
      expect(parse(readFileSync(config, "utf8"))).toEqual({ model_providers: { "hedge-proxy": codexProviderTable } });
      writeFileSync(config, stringify({ model: "gpt-6.1-sol", model_provider: "hedge-proxy", model_providers: { "hedge-proxy": codexProviderTable } }));
      Object.assign(proxy, { credentials: [], models: [] });
      const emptied = await apply(result, options);
      expect(emptied.ok).toBe(true);
      expect(parse(readFileSync(config, "utf8"))).toEqual({ model: "gpt-6.1-sol" });
      expect(emptied.findings.map((finding) => [finding.id, finding.todo])).toEqual([["check:cli-proxy-codex", true], ["route:.codex/config.toml", true], ["check:cli-proxy-codex-accounts", true]]);
      expect(emptied.findings.find((finding) => finding.id === "route:.codex/config.toml")!.say).toBe("Took Hedge's proxy route out of .codex/config.toml, and with it your model_provider, which only worked through that route.");
    });

    test("takes Claude Code off the proxy once its pool empties, and lists the To do", async () => {
      const proxy: Proxy = { credentials: [{ provider: "claude" }] };
      const { machine, home } = proxyMachine((prefix) => temp.make(prefix), { plan: "claude", devboxes: [] }, proxy);
      const result = proxyOnly(plan({ ...balancing, plan: "claude" }, hub));
      const options = { home, adapters: [providerConfigAdapter()], run: hedgeProxy(machine, result.engineRoot) };
      await apply(result, options);
      await apply(result, options);
      expect(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).apiKeyHelper).toBeDefined();
      Object.assign(proxy, { credentials: [], models: [] });
      const emptied = await apply(result, options);
      expect(emptied.ok).toBe(true);
      expect(emptied.findings.map((finding) => [finding.id, finding.todo])).toEqual([["check:cli-proxy-client", true], ["check:cli-proxy-accounts", true]]);
      const settings = existsSync(join(home, ".claude/settings.json")) ? JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")) : {};
      expect([settings.env?.ANTHROPIC_BASE_URL, settings.apiKeyHelper]).toEqual([undefined, undefined]);
    });
  });
});

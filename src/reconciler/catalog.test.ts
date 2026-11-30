import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { providerConfigAdapter } from "../adapters/provider-config/adapter.ts";
import { main, type CliOptions } from "../cli.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { AiPlan, KnownMachine, Plan, Profile } from "../pack/types.ts";
import type { ConfigDef, Hedge, ServedService } from "../sdk/index.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSteps } from "../testing/packs.ts";
import { filesAdapter } from "./apply.ts";
import { resolve } from "./resolve.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoRoot = join(import.meta.dir, "../..");

function engine(extra: Record<string, string> = {}) {
  const dir = temp.make("engine-");
  cpSync(join(repoRoot, "packs/base"), join(dir, "packs/base"), { recursive: true });
  cpSync(join(import.meta.dir, "fixtures/served"), join(dir, "packs/served"), { recursive: true });
  for (const [name, source] of Object.entries(extra)) {
    mkdirSync(join(dir, "packs", name), { recursive: true });
    writeFileSync(join(dir, "packs", name, "pack.ts"), source);
  }
  return dir;
}

const hub: KnownMachine = { schema: 1, role: "linux", os: "linux", name: "hub-1" };
const node: KnownMachine = { schema: 1, role: "devbox", os: "linux", coder: true, name: "node-2" };
const mac: KnownMachine = { schema: 1, role: "mac", os: "darwin", name: "laptop" };

async function plan(dir: string, machine: KnownMachine, fields: { plan?: AiPlan; workflows?: Record<string, boolean>; packs?: string[]; devboxes?: string[]; settings?: Profile["settings"]; systems?: Profile["systems"]; hub?: string | null } = {}): Promise<Plan> {
  const hubName = fields.hub === undefined ? "hub-1" : fields.hub;
  const profile: Profile = { schema: 1, dir: "/profile", engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: fields.packs ?? ["served"], plan: fields.plan ?? "claude", settings: fields.settings ?? {}, workflows: fields.workflows ?? {}, ...(hubName === null ? {} : { hub: hubName }), devboxes: fields.devboxes ?? ["node-2"], ...(fields.systems ? { systems: fields.systems } : {}) };
  return resolve(profile, machine, [{ ref: { name: "engine", repo: "example/engine", ref: "main" }, dir, packs: await loadPacks(dir) }]);
}

const catalog = (plan: Plan) => (plan.catalog ?? []).map((entry) => `${entry.pack}/${entry.id} ${entry.port} ${entry.health}`);

describe("the service catalog", () => {
  test("a node's plan from the same profile holds the hub's served service, though the node runs none of the hub's items", async () => {
    const dir = engine();
    const onHub = await plan(dir, hub);
    const onNode = await plan(dir, node);
    expect(catalog(onHub)).toEqual(["served/served-api 4555 /health"]);
    expect(catalog(onNode)).toEqual(catalog(onHub));
    expect(onNode.human.map((step) => step.id)).not.toContain("served-installed");
    expect(onHub.human.map((step) => step.id)).toContain("served-installed");
  });

  test("the catalog follows the profile's plan and workflows on every node, and judges the os as Linux off the hub", async () => {
    const dir = engine();
    const choices = { plan: "codex" as const, workflows: { "served-extra": true } };
    const all = ["served/served-api 4555 /health", "served/served-extra-api 4556 /health", "served/served-codex-api 4557 /ready"];
    expect(catalog(await plan(dir, hub, choices))).toEqual(all);
    expect(catalog(await plan(dir, node, choices))).toEqual(all);
    expect(catalog(await plan(dir, mac, choices))).toEqual(all);
    expect((await plan(dir, mac, choices)).human.map((step) => step.id)).not.toContain("served-installed");
  });

  test("a workflow that needs a devbox counts as the hub sees it, so a node that is no devbox lists the same catalog", async () => {
    const dir = engine({ boxed: packSource("boxed", `const boxes = hedge.workflow({ id: "boxed", name: "Boxed", sentence: "The hub serves boxes.", default: true, needs: ["devbox"] }); hedge.service({ on: "hub", id: "boxed-api", when: boxes, serve: { port: 4600, health: "/health", credential: async () => "x" } });`) });
    const plainNode: KnownMachine = { schema: 1, role: "linux", os: "linux", name: "build-3" };
    const choices = { packs: ["boxed"], devboxes: [] };
    expect(catalog(await plan(dir, hub, choices))).toEqual(["boxed/boxed-api 4600 /health"]);
    expect(catalog(await plan(dir, plainNode, choices))).toEqual(["boxed/boxed-api 4600 /health"]);
  });

  test("a service whose workflow waits for a setting stays out of the catalog until the setting is answered", async () => {
    const dir = engine({ gated: packSource("gated", `const repo = hedge.setting({ key: "gated.repo", question: "Which repo?", type: "string" }); const gated = hedge.workflow({ id: "gated", name: "Gated", sentence: "Serves once set.", default: true, settings: [repo], offUntilSet: ["gated.repo"] }); hedge.service({ on: "hub", id: "gated-api", when: gated, serve: { port: 4601, health: "/health", credential: async () => "x" } });`) });
    expect(catalog(await plan(dir, node, { packs: ["gated"] }))).toEqual([]);
    expect(catalog(await plan(dir, node, { packs: ["gated"], settings: { "gated.repo": "example/library" } }))).toEqual(["gated/gated-api 4601 /health"]);
  });

  test("every machine builds the catalog for the system the profile records for the hub, and the hub for its own system", async () => {
    const dir = engine();
    const choices = { plan: "codex" as const, systems: { "hub-1": "darwin" as const } };
    const onMac = ["served/served-api 4555 /health"];
    expect(catalog(await plan(dir, node, choices))).toEqual(onMac);
    expect(catalog(await plan(dir, mac, choices))).toEqual(onMac);
    expect(catalog(await plan(dir, { ...hub, role: "hub", os: "darwin" }, choices))).toEqual(onMac);
    expect(catalog(await plan(dir, { ...hub, role: "hub" }, choices))).toEqual(["served/served-api 4555 /health", "served/served-codex-api 4557 /ready"]);
    expect(catalog(await plan(dir, node, { ...choices, systems: { "old-hub": "darwin" } }))).toEqual(["served/served-api 4555 /health", "served/served-codex-api 4557 /ready"]);
  });

  test("a config entry for a served service drops on every machine while the hub does not serve it", async () => {
    const dir = engine({ client: packSource("client", `const api = hedge.service({ on: "hub", os: "linux", id: "client-api", serve: { port: 4610, health: "/health", credential: async () => "x" } }); hedge.config({ provider: "codex", served: api, key: "mcp_servers.client", value: {} });`) });
    const choices = { plan: "codex" as const, packs: ["client"] };
    for (const machine of [node, mac]) expect((await plan(dir, machine, choices)).config.map((entry) => entry.key)).toContain("mcp_servers.client");
    for (const machine of [node, mac, { ...hub, role: "hub" as const, os: "darwin" as const }]) {
      const onAMacHub = await plan(dir, machine, { ...choices, systems: { "hub-1": "darwin" } });
      expect(onAMacHub.config.map((entry) => entry.key)).not.toContain("mcp_servers.client");
      expect(onAMacHub.dropped).toContainEqual({ pack: "client", item: "config codex:mcp_servers.client", reason: "the hub does not serve client/client-api" });
    }
  });

  test("a hub named like a property every object has, with no record of its own, still counts as Linux", async () => {
    const dir = engine();
    const choices = { plan: "codex" as const, hub: "constructor", systems: { "old-hub": "darwin" as const } };
    expect(catalog(await plan(dir, node, choices))).toEqual(["served/served-api 4555 /health", "served/served-codex-api 4557 /ready"]);
  });

  test("a Mac on its own acts as its own hub, so its catalog leaves out what a Mac does not serve", async () => {
    const dir = engine();
    expect(catalog(await plan(dir, mac, { plan: "codex", hub: null, devboxes: [] }))).toEqual(["served/served-api 4555 /health"]);
    expect(catalog(await plan(dir, { ...hub, role: "linux" }, { plan: "codex", hub: null, devboxes: [] }))).toEqual(["served/served-api 4555 /health", "served/served-codex-api 4557 /ready"]);
  });

  test("an item whose service the hub does not serve drops as unserved before its workflow is checked, so apply never schedules an undo for it", async () => {
    const dir = engine({ client: packSource("client", `const flow = hedge.workflow({ id: "client-flow", name: "Client", sentence: "Clients.", default: false }); const api = hedge.service({ on: "hub", os: "linux", when: flow, id: "client-api", serve: { port: 4610, health: "/health", credential: async () => "x" } }); hedge.config({ provider: "codex", when: flow, served: api, key: "mcp_servers.client", value: {} });`) });
    expect((await plan(dir, node, { plan: "codex", packs: ["client"] })).dropped).toContainEqual({ pack: "client", item: "config codex:mcp_servers.client", reason: "the hub does not serve client/client-api" });
  });

  test("two services that claim one port fail on every system, so a move of the hub to another system finds no new clash", async () => {
    const dir = engine({ split: packSource("split", `hedge.service({ on: "hub", os: "linux", id: "split-linux", serve: { port: 4620, health: "/health", credential: async () => "x" } }); hedge.service({ on: "hub", os: "darwin", id: "split-mac", serve: { port: 4620, health: "/health", credential: async () => "x" } });`) });
    for (const systems of [undefined, { "hub-1": "darwin" as const }]) await expect(plan(dir, node, { packs: ["split"], ...(systems ? { systems } : {}) })).rejects.toThrow("port 4620 is claimed by both split/split-linux and split/split-mac");
  });

  test("two packs that claim one port fail at resolve time", async () => {
    const dir = engine({ other: packSource("other", `hedge.service({ on: "hub", id: "other-api", serve: { port: 4555, health: "/health", credential: async () => "x" } });`) });
    await expect(plan(dir, node, { packs: ["served", "other"] })).rejects.toThrow("port 4555 is claimed by both served/served-api and other/other-api");
  });

  test("a pack.ts config key has one owner, like a pack.json one", async () => {
    const dir = engine({ other: packSource("other", `hedge.config({ provider: "codex", key: "mcp_servers.served", value: {} });`) });
    await expect(plan(dir, node, { packs: ["served", "other"] })).rejects.toThrow("codex:mcp_servers.served is owned by both served and other");
  });
});

describe("register refuses a service it cannot place", () => {
  const refused = async (body: string) => loadPacks(engine({ odd: packSource("odd", body) }));
  test("a served service off the hub, a service with neither a process nor serve, and a port out of range", async () => {
    await expect(refused(`hedge.service({ id: "odd-api", serve: { port: 4600, health: "/health", credential: async () => "x" } });`)).rejects.toThrow('service odd-api: serve needs on: "hub"');
    await expect(refused(`hedge.service({ id: "odd-api" } as never);`)).rejects.toThrow("service odd-api needs run, serve, or both");
    await expect(refused(`hedge.service({ on: "hub", id: "odd_api", serve: { port: 4600, health: "/health", credential: async () => "x" } });`)).rejects.toThrow("service odd_api: a served service's id names its credential, so it is lowercase words joined by dashes or dots");
    await expect(refused(`hedge.service({ on: "hub", id: "odd-api", serve: { port: 70000, health: "/health", credential: async () => "x" } });`)).rejects.toThrow("service odd-api: serve.port must be a port from 1 to 65535");
    await expect(refused(`hedge.service({ on: "hub", id: "odd-api", serve: { port: 4600, health: "health", credential: async () => "x" } });`)).rejects.toThrow("service odd-api: serve.health must be a path that starts with /");
  });

  test("served on a service, and served that names a service with no port", async () => {
    await expect(refused(`const api = hedge.service({ on: "hub", id: "odd-api", serve: { port: 4600, health: "/health", credential: async () => "x" } }); hedge.service({ on: "hub", id: "odd-two", served: api, run: async () => {} });`)).rejects.toThrow("service odd-two: served belongs on an item that uses a service, not on a service");
    for (const value of ["null", "false"]) await expect(refused(`hedge.service({ on: "hub", id: "odd-two", served: ${value}, run: async () => {} });`)).rejects.toThrow("service odd-two: served belongs on an item that uses a service, not on a service");
    await expect(refused(`const worker = hedge.service({ id: "odd-worker", run: async () => {} }); hedge.config({ provider: "codex", served: worker, key: "mcp_servers.odd", value: {} });`)).rejects.toThrow("served names odd-worker, which serves no port");
    for (const value of ["null", "false"]) await expect(refused(`hedge.config({ provider: "codex", served: ${value}, key: "mcp_servers.odd", value: {} });`)).rejects.toThrow("names a service that the");
    const typedPack = (hedge: Hedge) => {
      const worker = hedge.service({ id: "odd-worker", run: async () => {} });
      const api = hedge.service({ on: "hub", id: "odd-api", serve: { port: 4600, health: "/health", credential: async () => "x" } });
      hedge.config({ provider: "codex", served: api, key: "mcp_servers.odd", value: {} });
      const workerIsServed: typeof worker extends ServedService ? true : false = false;
      const apiIsServed: typeof api extends ServedService ? true : false = true;
      const workerFitsServed: typeof worker extends ConfigDef["served"] ? true : false = false;
      return [workerIsServed, apiIsServed, workerFitsServed];
    };
    void typedPack;
    const probe = `const api = hedge.service({ on: "hub", id: "odd-api", serve: { port: 4600, health: "/health", credential: async () => "x" } }); const probe = hedge.check({ id: "odd-probe", say: "Probe.", test: async () => true, served: api });`;
    await expect(refused(`${probe} hedge.service({ on: "hub", id: "odd-worker", after: probe, run: async () => {} });`)).rejects.toThrow("runs where its human step odd-probe does not; give it the same whenServed");
    await expect(refused(`${probe} hedge.config({ provider: "codex", after: probe, key: "mcp_servers.odd", value: {} });`)).rejects.toThrow("config mcp_servers.odd: runs where its human step odd-probe does not; give it the same whenServed");
    await expect(refused(`${probe} hedge.config({ provider: "codex", after: probe, served: api, key: "mcp_servers.odd", value: {} });`)).resolves.toBeDefined();
  });
});

describe("hedge.config", () => {
  function machine(saved: KnownMachine) {
    const dir = engine();
    const home = temp.make("home-");
    const profile = temp.make("profile-");
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["served"], plan: "codex", settings: {}, workflows: {}, hub: "hub-1" }));
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...saved, profileDir: profile }));
    const options: CliOptions = {
      home,
      engineRoot: dir,
      platform: "linux",
      env: {},
      print: () => {},
      hostname: () => saved.name!,
      run: engineSteps(dir, (args) => main(args, options)),
      adapters: () => [filesAdapter, providerConfigAdapter({ run: async () => ({ code: 0, stdout: "" }) })],
    };
    const codex = () => {
      const path = join(home, ".codex/config.toml");
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    return { hedge: (...args: string[]) => main(args, options), codex };
  }

  test("a config item waits for its check and lands only where its scope places it", async () => {
    const onHub = machine(hub);
    expect(await onHub.hedge("apply")).toBe(0);
    expect(onHub.codex()).toContain("[mcp_servers.served]");
    expect(onHub.codex()).not.toContain("served-admin");
    expect(await onHub.hedge("served", "install")).toBe(0);
    expect(onHub.codex()).toContain("[mcp_servers.served-admin]");

    const onNode = machine(node);
    expect(await onNode.hedge("apply")).toBe(0);
    expect(await onNode.hedge("served", "install")).toBe(0);
    expect(onNode.codex()).toContain("[mcp_servers.served]");
    expect(onNode.codex()).not.toContain("served-admin");
  });
});

function packSource(name: string, body: string) {
  return `export default { sdk: 1, name: "${name}", summary: "A test pack.", register(hedge) { ${body} } };\n`;
}

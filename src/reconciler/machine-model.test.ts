import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource, MachineFile, MachineRole, Plan, Profile } from "../pack/types.ts";
import { asDevbox, thisMachine } from "../profile/profile.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSource, skillSources } from "../testing/packs.ts";
import { forwardId } from "../hub/ssh.ts";
import { resolve } from "./resolve.ts";

const goldenPath = join(import.meta.dir, "fixtures", "machine-plans.json");
const temp = tempDirs();
let sources: AvailableSource[];

afterAll(() => temp.cleanup());

beforeAll(async () => {
  const engine = await engineSource();
  sources = [engine, ...skillSources(temp.make("skills-"), engine)];
});

type Placement = "no hub" | "the hub" | "another hub";
type Case = { role: MachineRole; coder: boolean; placement: Placement; listed: boolean; platform: NodeJS.Platform; asDevbox?: true; recorded?: true };

const roles: MachineRole[] = ["mac", "devbox", "linux", "hub"];
const placements: Placement[] = ["no hub", "the hub", "another hub"];
const impliedPlatform = (role: MachineRole): NodeJS.Platform => (role === "mac" ? "darwin" : "linux");

const grid: Case[] = roles.flatMap((role) => [false, true].flatMap((coder) => placements.flatMap((placement) => [false, true].map((listed) => ({ role, coder, placement, listed, platform: impliedPlatform(role) })))));
const macsSavedAsLinuxRoles: Case[] = (["hub", "linux"] as const).flatMap((role) => [false, true].flatMap((coder) => placements.flatMap((placement) => [false, true].map((listed) => ({ role, coder, placement, listed, platform: "darwin" as const })))));

const devboxesPlannedOnAMac: Case[] = placements.flatMap((placement) => [false, true].map((listed) => ({ role: "mac" as const, coder: false, placement, listed, platform: "darwin" as const, asDevbox: true as const })));

const macMembersRecorded: Case[] = placements.map((placement) => ({ role: "mac" as const, coder: false, placement, listed: true, platform: "darwin" as const, recorded: true as const }));

const caseName = ({ role, coder, placement, listed, platform, asDevbox, recorded }: Case) => `${asDevbox ? "a devbox planned on " : ""}${role}${coder ? " with coder" : ""} on ${platform}, ${placement}, ${listed ? "listed" : "not listed"}${recorded ? ", recorded as darwin" : ""}`;

function profileFor({ placement, listed, recorded }: Case): Profile {
  const workflows = Object.fromEntries(sources.flatMap((source) => source.packs.flatMap((pack) => (pack.manifest.workflows ?? []).map((workflow) => [workflow.id, true]))));
  return {
    schema: 1,
    dir: "/profile",
    engine: { repo: "PostHog/hedge", ref: "main", channel: "track" },
    sources: sources.filter((source) => source.ref.name !== "engine").map((source) => source.ref),
    packs: sources[0]!.packs.map((pack) => pack.manifest.name),
    plan: "both",
    settings: { "context-library.repo": "example/context", "posthog-self-driving.project": "12", "posthog-self-driving.repo": "~/code/app" },
    workflows,
    ...(placement === "the hub" ? { hub: "alpha" } : placement === "another hub" ? { hub: "omega" } : {}),
    ...(listed ? { devboxes: ["alpha", "beta"] } : {}),
    ...(recorded ? { systems: { alpha: "darwin" as const } } : {}),
  };
}

function planOf(item: Case): Plan {
  const saved: MachineFile = { schema: 1, role: item.role, name: "alpha", ...(item.coder ? { coder: true } : {}) };
  const machine = thisMachine(saved, item.platform, {}, "alpha");
  return resolve(profileFor(item), item.asDevbox ? asDevbox(machine) : machine, sources);
}

const labelOf = (item: Record<string, unknown>) => String(item.target ?? [item.pack, item.id ?? item.key ?? item.seam ?? item.role ?? item.name].filter((part) => part !== undefined).join(" "));

function planLines(plan: Plan): string[] {
  const { machine, engineRoot: _, ...rest } = plan;
  const { os: __, ...file } = machine;
  const lines = [`machine ${JSON.stringify(file)}`];
  for (const [field, value] of Object.entries(rest)) {
    if (field === "dropped") lines.push(...plan.dropped.map((item) => `dropped ${item.pack} ${item.item}: ${item.reason}`));
    else if (field === "workflows") lines.push(...plan.workflows.map((item) => `workflow ${item.id} ${item.active ? "on" : item.reason}`));
    else if (field === "settings" || field === "owners" || field === "aliases") lines.push(...Object.entries(value as Record<string, unknown>).map(([key, setting]) => `${field} ${key} ${JSON.stringify(setting)}`));
    else if (field === "catalog") lines.push(...plan.catalog!.map((entry) => `catalog ${JSON.stringify(entry)}`));
    else if (Array.isArray(value)) lines.push(...value.map((item: Record<string, unknown>) => `${field} ${labelOf(item)}`));
    else if (typeof value === "object" && value !== null) lines.push(...Object.keys(value).map((key) => `${field} ${key}`));
    else lines.push(`${field} ${JSON.stringify(value)}`);
  }
  return lines.sort();
}

type Golden = { common: string[]; cases: Record<string, number>; plans: string[][] };

const counted = (lines: string[]) => lines.reduce((counts, line) => counts.set(line, (counts.get(line) ?? 0) + 1), new Map<string, number>());

function without(lines: string[], taken: string[]) {
  const left = counted(taken);
  return lines.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count === 0) return true;
    left.set(line, count - 1);
    return false;
  });
}

function record(all: Map<string, string[]>): Golden {
  const counts = [...all.values()].map(counted);
  const common = [...counts[0]!].flatMap(([line]) => Array<string>(Math.min(...counts.map((count) => count.get(line) ?? 0))).fill(line)).sort();
  const plans: string[][] = [];
  const cases: Record<string, number> = {};
  for (const [name, lines] of all) {
    const own = without(lines, common);
    const known = plans.findIndex((plan) => plan.join("\n") === own.join("\n"));
    cases[name] = known >= 0 ? known : plans.push(own) - 1;
  }
  return { common, cases, plans };
}

const goldenPlan = (golden: Golden, name: string) => [...golden.common, ...golden.plans[golden.cases[name]!]!].sort();

const notOnDarwin = ": not on darwin";
const unserved = /: the hub does not serve (\S+)$/;

function keptLines(dropped: string): string[] {
  const [, pack, kind, item] = dropped.match(/^dropped (\S+) (file|step|job|check|human|config|handler) (.+): (?:not on darwin|the hub does not serve \S+)$/) ?? [];
  if (!pack || !kind || !item) throw new Error(`the seam check cannot place ${dropped}`);
  if (kind === "file") return [`files ${item}`];
  if (kind === "handler") return [`handlers ${item}`];
  if (kind === "config") return [`config ${pack} ${item.slice(item.indexOf(":") + 1)}`, `owners ${item} ${JSON.stringify(pack)}`];
  return [`${kind === "human" ? kind : `${kind}s`} ${pack} ${item}`];
}

const macMemberItems = ["human hub-https-trust", "step hub-tunnel", "check hub-tunnel-proxy", "check cli-proxy-mac", "check cli-proxy-mac-codex", ...["claude:apiKeyHelper", "claude:env.ANTHROPIC_BASE_URL", "claude:env.ANTHROPIC_DEFAULT_HAIKU_MODEL", "codex:model_provider", "codex:model_providers.hedge-proxy"].map((key) => `config ${key}`)];
const macMemberLines = { lost: macMemberItems.map((item) => `dropped hub ${item}: not on a hub`), gained: macMemberItems.map((item) => `dropped hub ${item}: it reaches the hub from another machine`) };

function onAMac(linuxPlan: string[], macPlan: string[], member: boolean): string[] {
  const offDarwin = macPlan.filter((line) => line.endsWith(notOnDarwin) || unserved.test(line));
  const notServed = new Set(offDarwin.flatMap((line) => line.match(unserved)?.[1] ?? []));
  const servedOnLinux = linuxPlan.filter((line) => line.startsWith("catalog ") && notServed.has(((entry) => `${entry.pack}/${entry.id}`)(JSON.parse(line.slice("catalog ".length)) as { pack: string; id: string })));
  const gone = new Set([...offDarwin.flatMap(keptLines), ...servedOnLinux, ...(member ? macMemberLines.lost : [])]);
  const droppedBefore = offDarwin.map((line) => `${line.slice(0, line.lastIndexOf(": "))}: `);
  const kept = linuxPlan.filter((line) => !gone.has(line) && !droppedBefore.some((prefix) => line.startsWith(prefix)) && !line.startsWith("os "));
  return [...kept, ...offDarwin, ...(member ? macMemberLines.gained : []), 'os "darwin"'].sort();
}

const regenerate = `After a change to a pack, run UPDATE_GOLDEN=1 bun test ${import.meta.file}, and read the diff of the golden file before you commit it.`;

test("each machine file gets the plan its golden file holds", () => {
  const cases = [...grid, ...macsSavedAsLinuxRoles, ...devboxesPlannedOnAMac, ...macMembersRecorded];
  const all = new Map(cases.map((item) => [caseName(item), planLines(planOf(item))]));
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(goldenPath, JSON.stringify(record(all), null, 1) + "\n");
  if (!existsSync(goldenPath)) throw new Error(`${goldenPath} is missing. ${regenerate}`);
  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Golden;
  expect(Object.keys(golden.cases).sort()).toEqual([...all.keys()].sort());
  for (const [name, lines] of all) expect({ name, lines, regenerate }).toEqual({ name, lines: goldenPlan(golden, name), regenerate });
});

test.each(macsSavedAsLinuxRoles.filter((item) => !(item.role === "hub" && item.placement === "no hub")).map((item) => [caseName(item), item] as const))("%s gets the plan of a Mac", (_, item) => {
  expect(planLines(planOf(item))).toEqual(planLines(planOf({ ...item, role: "mac" })));
});

test.each(grid.filter((item) => item.role === "hub" && item.placement !== "another hub").map((item) => [caseName({ ...item, platform: "darwin" }), item] as const))("%s gets the plan of the same hub on Linux, with each item that is not for macOS dropped, and the Mac's member items when it is listed", (_, item) => {
  const macPlan = planLines(planOf({ ...item, platform: "darwin" }));
  expect(macPlan).toEqual(onAMac(planLines(planOf(item)), macPlan, item.listed));
  expect(macPlan.filter((line) => /mcpServers\.hedge-hub|mcp_servers\.hedge-hub|mcp-gateway-client|^catalog \{"pack":"mcp-gateway"/.test(line))).toEqual([
    "dropped mcp-gateway config claude:mcpServers.hedge-hub: the hub does not serve mcp-gateway/mcp-gateway",
    "dropped mcp-gateway config codex:mcp_servers.hedge-hub: the hub does not serve mcp-gateway/mcp-gateway",
    "dropped mcp-gateway human mcp-gateway-client: the hub does not serve mcp-gateway/mcp-gateway",
  ]);
});

const served = (plan: Plan) => (plan.catalog ?? []).map((entry) => `${entry.pack}/${entry.id}`);
const gateway = "mcp-gateway/mcp-gateway";
const unservedGateway = (plan: Plan) => plan.dropped.filter((item) => item.reason === `the hub does not serve ${gateway}`).map((item) => item.item).sort();

test("a Mac that is the hub and the nodes that forward to it plan the same service list once the profile records the hub's system", () => {
  const listedHub: Case = { role: "mac", coder: false, placement: "the hub", listed: true, platform: "darwin" };
  const recorded = { ...profileFor(listedHub), systems: { alpha: "darwin" as const } };
  const hub = resolve(recorded, thisMachine({ schema: 1, role: "mac", name: "alpha" }, "darwin", {}, "alpha"), sources);
  const node = resolve(recorded, thisMachine({ schema: 1, role: "devbox", name: "beta", coder: true }, "linux", {}, "beta"), sources);
  expect(node.reachesHub).toBe(true);
  expect(hub.catalog).toEqual(node.catalog);
  expect(served(node)).not.toContain(gateway);
  expect(unservedGateway(node)).toEqual(["config claude:mcpServers.hedge-hub", "config codex:mcp_servers.hedge-hub", "human mcp-gateway-client"]);
  expect(unservedGateway(hub)).toEqual(["config claude:mcpServers.hedge-hub", "config codex:mcp_servers.hedge-hub", "human mcp-gateway-client"]);
});

test.each([
  ["records no system", undefined, true],
  ["records Linux for the hub", { alpha: "linux" as const }, true],
  ["records macOS for a machine that is no longer the hub", { omega: "darwin" as const }, true],
  ["records macOS for the hub", { alpha: "darwin" as const }, false],
])("a node serves itself the gateway's client entries only while the profile's hub runs Linux: when the profile %s", (_, systems, servesGateway) => {
  const profile = { ...profileFor({ role: "devbox", coder: true, placement: "the hub", listed: true, platform: "linux" }), ...(systems ? { systems } : {}) };
  const node = resolve(profile, thisMachine({ schema: 1, role: "devbox", name: "beta", coder: true }, "linux", {}, "beta"), sources);
  expect(served(node).includes(gateway)).toBe(servesGateway);
  expect(node.config.some((entry) => entry.key === "mcpServers.hedge-hub")).toBe(servesGateway);
});

test("a hub plans the services of its own system, whatever the profile records for it", () => {
  const hubCase: Case = { role: "hub", coder: true, placement: "the hub", listed: false, platform: "linux" };
  const staleRecord = { ...profileFor(hubCase), systems: { alpha: "darwin" as const } };
  expect(served(resolve(staleRecord, thisMachine({ schema: 1, role: "hub", name: "alpha", coder: true }, "linux", {}, "alpha"), sources))).toContain(gateway);
  expect(served(resolve(profileFor(hubCase), thisMachine({ schema: 1, role: "hub", name: "alpha" }, "darwin", {}, "alpha"), sources))).not.toContain(gateway);
  expect(served(resolve(profileFor({ ...hubCase, placement: "no hub" }), thisMachine({ schema: 1, role: "hub", name: "alpha" }, "darwin", {}, "alpha"), sources))).not.toContain(gateway);
});

test.each(["mac", "hub", "linux"] as const)("a Mac that the profile names as the hub gets a macOS plan when its saved role says %s", (role) => {
  const plan = planOf({ role, coder: false, placement: "the hub", listed: true, platform: "darwin" });
  expect({ os: plan.os, role: plan.machine.role }).toEqual({ os: "darwin", role: "hub" });
  expect(plan.steps.map((step) => step.id)).not.toContain("node-runtime");
  expect(plan.files.map((file) => file.target)).not.toContain(".config/systemd/user/hedge-heavy.slice");
});

type Named = { name: string; saved: MachineFile; platform: NodeJS.Platform };

const machineNamed = (name: string, platform: NodeJS.Platform, fields: Partial<MachineFile> = {}): Named => ({ name, platform, saved: { schema: 1, role: platform === "darwin" ? "mac" : "devbox", name, ...(platform === "linux" ? { coder: true } : {}), ...fields } });

const placedPlan = (profile: Profile, { saved, platform, name }: Named) => resolve(profile, thisMachine(saved, platform, {}, name), sources);

const withHub = (hub: string | undefined, devboxes: string[] | undefined): Profile => {
  const { hub: _, devboxes: __, ...rest } = profileFor({ role: "hub", coder: false, placement: "no hub", listed: false, platform: "linux" });
  return { ...rest, ...(hub ? { hub } : {}), ...(devboxes ? { devboxes } : {}) };
};

test.each([
  ["a Coder devbox", machineNamed("alpha", "linux")],
  ["a Linux machine without Coder", machineNamed("alpha", "linux", { coder: undefined, role: "linux" })],
  ["a Mac", machineNamed("alpha", "darwin")],
] as const)("%s that is the hub and a member plans every item of the hub and none that reaches itself: no forward, no credential pull, no tunnel to the hub", (_, machine) => {
  const plan = placedPlan(withHub("alpha", ["alpha", "beta"]), machine);
  const hubOnly = placedPlan(withHub("alpha", ["beta"]), machine);
  expect(plan.machine.role).toBe("hub");
  expect({ reachesHub: plan.reachesHub, pullsFromHub: plan.pullsFromHub }).toEqual({ reachesHub: undefined, pullsFromHub: undefined });
  expect(plan.jobs.map((job) => job.id)).not.toContain(forwardId);
  expect(plan.steps.map((step) => step.id)).not.toContain("hub-tunnel");
  expect(plan.jobs.map((job) => job.id)).toEqual(expect.arrayContaining(hubOnly.jobs.map((job) => job.id)));
  expect(plan.steps.map((step) => step.id)).toEqual(expect.arrayContaining(hubOnly.steps.map((step) => step.id)));
  if (machine.platform === "darwin") {
    expect(plan.human.map((step) => step.id)).not.toContain("hub-https-trust");
    expect(plan.dropped).toContainEqual({ pack: "hub", item: "human hub-https-trust", reason: "it reaches the hub from another machine" });
    expect(plan.dropped).toContainEqual({ pack: "hub", item: "step hub-tunnel", reason: "it reaches the hub from another machine" });
  }
});

test("the node the hub is listed beside forwards to the hub, so the check above would see a forward", () => {
  const node = placedPlan(withHub("alpha", ["alpha", "beta"]), machineNamed("beta", "linux"));
  expect(node.jobs.map((job) => job.id)).toContain(forwardId);
});

const onceItems = () => sources.flatMap((source) => source.packs.flatMap(({ manifest }) => [...(manifest.jobs ?? []), ...(manifest.steps ?? [])].filter((item) => item.oncePerHedge ?? item.oncePerFleet).map((item) => `${manifest.name} ${item.id}`)));

const placedOnce = (plan: Plan) => [...plan.jobs, ...plan.steps].map((item) => `${item.pack} ${item.id}`);

test.each([
  ["the hub listed first", "alpha", ["alpha", "beta", "gamma"]],
  ["the hub listed after a node", "alpha", ["beta", "alpha", "gamma"]],
  ["the hub not listed", "alpha", ["beta", "gamma"]],
  ["the hub as the only member", "alpha", ["alpha"]],
  ["a hub and no members", "alpha", undefined],
  ["members and no hub", undefined, ["beta", "gamma"]],
] as const)("with %s, each once-per-Hedge item is in exactly one plan across all machines of the profile", (_, hub, devboxes) => {
  const profile = withHub(hub, devboxes ? [...devboxes] : undefined);
  const machines = [machineNamed("alpha", "linux", { role: "hub" }), machineNamed("beta", "linux"), machineNamed("gamma", "linux"), machineNamed("laptop", "darwin"), machineNamed("box-lane", "linux")];
  const plans = machines.map((machine) => [machine.name, placedOnce(placedPlan(profile, machine))] as const);
  const items = onceItems();
  expect(items.length).toBeGreaterThan(0);
  for (const item of items) expect({ item, plans: plans.filter(([, placed]) => placed.includes(item)).map(([name]) => name) }).toEqual({ item, plans: [expect.any(String)] });
});

test.each([
  ["a Linux machine without Coder that the profile lists", "devbox", "linux", undefined, true],
  ["a Linux machine without Coder that the profile does not list", "linux", "linux", undefined, false],
  ["a Coder workspace that the profile does not list", "devbox", "linux", true, false],
  ["a Mac that the profile lists", "mac", "darwin", undefined, true],
  ["a Mac that the profile does not list", "mac", "darwin", undefined, false],
] as const)("an old hub that is %s becomes a %s once the profile names another hub", (_, kind, platform, coder, listed) => {
  const saved: MachineFile = { schema: 1, role: "hub", name: "alpha", ...(coder ? { coder } : {}) };
  const plan = resolve(withHub("omega", listed ? ["alpha", "beta"] : ["beta"]), thisMachine(saved, platform, {}, "alpha"), sources);
  expect(plan.machine.role).toBe(kind);
});

const macNode = machineNamed("laptop", "darwin");
const withMacMember = (devboxes: string[], hub: string | undefined = "alpha"): Profile => ({ ...withHub(hub, devboxes), systems: { laptop: "darwin" } });

test("a Mac member beside a hub plans its hub tunnel and pulls from the hub, and a standalone Mac plans neither", () => {
  const node = placedPlan(withMacMember(["laptop", "beta"]), macNode);
  expect(node.steps.map((step) => `${step.pack} ${step.id}`)).toContain("hub hub-tunnel");
  expect({ reachesHub: node.reachesHub, pullsFromHub: node.pullsFromHub }).toEqual({ reachesHub: undefined, pullsFromHub: true });
  expect(node.jobs.map((job) => job.id)).not.toContain(forwardId);
  const { hub: _, devboxes: __, ...standalone } = withHub(undefined, undefined);
  const alone = placedPlan({ ...standalone, packs: standalone.packs.filter((pack) => pack !== "hub") }, macNode);
  expect(alone.steps.map((step) => step.id)).not.toContain("hub-tunnel");
  expect(alone.jobs.map((job) => job.id)).not.toContain(forwardId);
  expect(alone.pullsFromHub).toBeUndefined();
});

test("with a Mac member listed first, each once-per-Hedge item is in exactly one plan, and never in the Mac's", () => {
  const profile = withMacMember(["laptop", "beta", "gamma"]);
  const machines = [machineNamed("alpha", "linux", { role: "hub" }), machineNamed("beta", "linux"), machineNamed("gamma", "linux"), macNode];
  const plans = machines.map((machine) => [machine.name, placedOnce(placedPlan(profile, machine))] as const);
  const items = onceItems();
  for (const item of items) expect({ item, plans: plans.filter(([, placed]) => placed.includes(item)).map(([name]) => name) }).toEqual({ item, plans: ["beta"] });
  expect(placedOnce(placedPlan(withMacMember(["laptop"]), macNode)).filter((item) => items.includes(item))).toEqual([]);
});

test("with only Mac members and no hub, no once-per-Hedge item runs, not even on an unlisted Linux box, since the first Mac wins the election and a Mac is no always-on devbox", () => {
  const profile: Profile = { ...withHub(undefined, ["laptop", "desk"]), systems: { laptop: "darwin", desk: "darwin" } };
  expect(profile.hub).toBeUndefined();
  const plans = [macNode, machineNamed("desk", "darwin"), machineNamed("box-lane", "linux")].map((machine) => placedPlan(profile, machine));
  const items = onceItems();
  expect(plans.flatMap((plan) => placedOnce(plan).filter((item) => items.includes(item)))).toEqual([]);
  expect(plans[0]?.workflows.find((state) => state.id === "pr-digest")).toMatchObject({ active: false, reason: "needs always-on devbox" });
});

test("a Mac member alone makes no machine of the profile a devbox, and a Linux member beside it does", () => {
  const devboxWork = (plan: Plan) => plan.workflows.find((state) => state.id === "linked-machines");
  expect(devboxWork(placedPlan(withMacMember(["laptop"]), macNode))).toMatchObject({ active: false, reason: "needs devbox" });
  expect(devboxWork(placedPlan(withMacMember(["laptop", "beta"]), macNode))).toMatchObject({ active: true });
  expect(devboxWork(placedPlan({ ...withMacMember(["laptop"]), systems: {} }, macNode))).toMatchObject({ active: true });
});

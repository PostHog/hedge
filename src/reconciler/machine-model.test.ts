import { beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource, MachineFile, MachineRole, Plan, Profile } from "../pack/types.ts";
import { asDevbox, thisMachine } from "../profile/profile.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSource, skillSources } from "../testing/packs.ts";
import { hubSystemReason, resolve } from "./resolve.ts";

const goldenPath = join(import.meta.dir, "fixtures", "machine-plans.json");
const temp = tempDirs();
let sources: AvailableSource[];

beforeAll(async () => {
  const engine = await engineSource();
  sources = [engine, ...skillSources(temp.make("skills-"), engine)];
});

type Placement = "no hub" | "the hub" | "another hub";
type Case = { role: MachineRole; coder: boolean; placement: Placement; listed: boolean; platform: NodeJS.Platform; asDevbox?: true };

const roles: MachineRole[] = ["mac", "devbox", "linux", "hub"];
const placements: Placement[] = ["no hub", "the hub", "another hub"];
const impliedPlatform = (role: MachineRole): NodeJS.Platform => (role === "mac" ? "darwin" : "linux");

const grid: Case[] = roles.flatMap((role) => [false, true].flatMap((coder) => placements.flatMap((placement) => [false, true].map((listed) => ({ role, coder, placement, listed, platform: impliedPlatform(role) })))));
const macsSavedAsLinuxRoles: Case[] = (["hub", "linux"] as const).flatMap((role) => [false, true].flatMap((coder) => placements.flatMap((placement) => [false, true].map((listed) => ({ role, coder, placement, listed, platform: "darwin" as const })))));

const devboxesPlannedOnAMac: Case[] = placements.flatMap((placement) => [false, true].map((listed) => ({ role: "mac" as const, coder: false, placement, listed, platform: "darwin" as const, asDevbox: true as const })));

const caseName = ({ role, coder, placement, listed, platform, asDevbox }: Case) => `${asDevbox ? "a devbox planned on " : ""}${role}${coder ? " with coder" : ""} on ${platform}, ${placement}, ${listed ? "listed" : "not listed"}`;

function profileFor({ placement, listed }: Case): Profile {
  const workflows = Object.fromEntries(sources.flatMap((source) => source.packs.flatMap((pack) => (pack.manifest.workflows ?? []).map((workflow) => [workflow.id, true]))));
  return {
    schema: 1,
    dir: "/profile",
    engine: { repo: "PostHog/hedge", ref: "main", channel: "track" },
    sources: sources.filter((source) => source.ref.name !== "engine").map((source) => source.ref),
    packs: sources[0]!.packs.map((pack) => pack.manifest.name),
    plan: "both",
    settings: { "context-library.repo": "example/context" },
    workflows,
    ...(placement === "the hub" ? { hub: "alpha" } : placement === "another hub" ? { hub: "omega" } : {}),
    ...(listed ? { devboxes: ["alpha", "beta"] } : {}),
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
    left.set(line, count - 1);
    return count === 0;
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

function keptLines(dropped: string): string[] {
  const [, pack, kind, item] = dropped.match(/^dropped (\S+) (file|step|job|check|human|config|handler) (.+): not on darwin$/) ?? [];
  if (!pack || !kind || !item) throw new Error(`the seam check cannot place ${dropped}`);
  if (kind === "file") return [`files ${item}`];
  if (kind === "handler") return [`handlers ${item}`];
  if (kind === "config") return [`config ${pack} ${item.slice(item.indexOf(":") + 1)}`, `owners ${item} ${JSON.stringify(pack)}`];
  return [`${kind === "human" ? kind : `${kind}s`} ${pack} ${item}`];
}

function onAMac(linuxPlan: string[], macPlan: string[], named: boolean): string[] {
  const offDarwin = macPlan.filter((line) => line.endsWith(notOnDarwin));
  const gone = new Set(offDarwin.flatMap(keptLines));
  const droppedBefore = offDarwin.map((line) => `${line.slice(0, -notOnDarwin.length)}: `);
  const kept = linuxPlan.filter((line) => !gone.has(line) && !droppedBefore.some((prefix) => line.startsWith(prefix)) && !line.startsWith("os "));
  return [...kept, ...offDarwin, 'os "darwin"', ...(named ? [`dropped engine service list: ${hubSystemReason("linux", "darwin")}`] : [])].sort();
}

const regenerate = `After a change to a pack, run UPDATE_GOLDEN=1 bun test ${import.meta.file}, and read the diff of the golden file before you commit it.`;

test("each machine file gets the plan its golden file holds", () => {
  const cases = [...grid, ...macsSavedAsLinuxRoles, ...devboxesPlannedOnAMac];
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

test.each(grid.filter((item) => item.role === "hub" && item.placement !== "another hub").map((item) => [caseName({ ...item, platform: "darwin" }), item] as const))("%s gets the plan of the same hub on Linux, with each item that is not for macOS dropped", (_, item) => {
  const macPlan = planLines(planOf({ ...item, platform: "darwin" }));
  expect(macPlan).toEqual(onAMac(planLines(planOf(item)), macPlan, item.placement === "the hub"));
});

const theHub = { role: "mac", coder: false, placement: "the hub", listed: true, platform: "darwin" } as const;
const nodeOf = (profile: Profile) => resolve(profile, thisMachine({ schema: 1, role: "devbox", name: "beta", coder: true }, "linux", {}, "beta"), sources);

test("a Mac hub that the profile records as running macOS and the nodes that forward to it plan the same service list, without the Linux-only gateway", () => {
  const profile = { ...profileFor(theHub), hubOs: "darwin" as const };
  const hub = resolve(profile, thisMachine({ schema: 1, role: "mac", name: "alpha" }, "darwin", {}, "alpha"), sources);
  const node = nodeOf(profile);
  expect(hub.catalog).toEqual(node.catalog);
  expect(node.catalog!.map((entry) => entry.id)).not.toContain("mcp-gateway");
  expect(node.jobs.map((job) => job.id)).not.toContain("hub-forward");
  expect(hub.dropped.filter((item) => item.pack === "engine")).toEqual([]);
});

test("a Mac hub that the profile does not record as running macOS plans the nodes' service list and says to run hedge hub here", () => {
  const hub = planOf(theHub);
  const node = nodeOf(profileFor(theHub));
  expect(node.reachesHub).toBe(true);
  expect(hub.catalog).toEqual(node.catalog);
  expect(hub.dropped.filter((item) => item.pack === "engine")).toEqual([{ pack: "engine", item: "service list", reason: hubSystemReason("linux", "darwin") }]);
});

test.each(["mac", "hub", "linux"] as const)("a Mac that the profile names as the hub gets a macOS plan when its saved role says %s", (role) => {
  const plan = planOf({ role, coder: false, placement: "the hub", listed: true, platform: "darwin" });
  expect({ os: plan.os, role: plan.machine.role }).toEqual({ os: "darwin", role: "hub" });
  expect(plan.steps.map((step) => step.id)).not.toContain("node-runtime");
  expect(plan.files.map((file) => file.target)).not.toContain(".config/systemd/user/hedge-heavy.slice");
});

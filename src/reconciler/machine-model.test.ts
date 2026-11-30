import { beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource, MachineFile, MachineRole, Plan, Profile } from "../pack/types.ts";
import { thisMachine } from "../profile/profile.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSource, skillSources } from "../testing/packs.ts";
import { resolve } from "./resolve.ts";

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
  return resolve(profileFor(item), item.asDevbox ? { ...machine, role: "devbox" } : machine, sources);
}

const labelOf = (item: Record<string, unknown>) => String(item.target ?? [item.pack, item.id ?? item.key ?? item.seam ?? item.role ?? item.name].filter((part) => part !== undefined).join(" "));

function planLines(plan: Plan): string[] {
  const { machine, engineRoot: _, ...rest } = plan;
  const { os: __, ...file } = machine as MachineFile & { os?: string };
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

function record(all: Map<string, string[]>): Golden {
  const lists = [...all.values()];
  const common = lists[0]!.filter((line) => lists.every((lines) => lines.includes(line)));
  const shared = new Set(common);
  const plans: string[][] = [];
  const cases: Record<string, number> = {};
  for (const [name, lines] of all) {
    const own = lines.filter((line) => !shared.has(line));
    const known = plans.findIndex((plan) => plan.join("\n") === own.join("\n"));
    cases[name] = known >= 0 ? known : plans.push(own) - 1;
  }
  return { common, cases, plans };
}

const goldenPlan = (golden: Golden, name: string) => [...golden.common, ...golden.plans[golden.cases[name]!]!].sort();

test("each old machine file gets the plan the resolver gave it before the machine had a system of its own", () => {
  const all = new Map([...grid, ...macsSavedAsLinuxRoles, ...devboxesPlannedOnAMac].map((item) => [caseName(item), planLines(planOf(item))]));
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(goldenPath, JSON.stringify(record(all), null, 1) + "\n");
  if (!existsSync(goldenPath)) throw new Error(`${goldenPath} is missing. Run UPDATE_GOLDEN=1 bun test ${import.meta.file} and read its diff.`);
  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Golden;
  expect(Object.keys(golden.cases).sort()).toEqual([...all.keys()].sort());
  for (const [name, lines] of all) expect({ name, lines }).toEqual({ name, lines: goldenPlan(golden, name) });
});

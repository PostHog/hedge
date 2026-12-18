import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { catalogOrder, defaultParts, hubParts, isHidden, packCatalog, pendingUpgrade, type LegacyPreset } from "../src/catalog.ts";
import { needValues, type AvailableSource, type PackManifest } from "../src/pack/types.ts";
import { workflowDefaults } from "../src/profile/profile.ts";
import { carriedPacks } from "../src/reconciler/resolve.ts";
import { needsHubPacks } from "../src/setup/defaults.ts";
import { tempDirs } from "../src/testing/git.ts";
import { skillSources, devbox, engineSource, resolveEngine } from "../src/testing/packs.ts";

const root = join(import.meta.dir, "..");
const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
let manifests: PackManifest[];
beforeAll(async () => {
  engine = await engineSource();
  manifests = engine.packs.map((pack) => pack.manifest);
});

const workflows = () => manifests.flatMap((manifest) => (manifest.workflows ?? []).map((workflow) => ({ ...workflow, pack: manifest.name })));
const workflowFields = ["id", "name", "sentence", "needs", "requires", "default", "settings", "offUntilSet", "instructions", "risk"];

describe("the catalog", () => {
  test("an upgrade is pending while the profile's revision is behind and Base turns on a part it lacks, with Memory apart", () => {
    expect(pendingUpgrade({ packs: ["pull-requests", "security"] })).toEqual({ revision: packCatalog.revision, adds: ["orchestration", "communication", "guards"], memory: true });
    expect(pendingUpgrade({ packs: ["pull-requests", "orchestration", "communication", "guards"] })).toEqual({ revision: packCatalog.revision, adds: [], memory: true });
    expect(pendingUpgrade({ packs: ["pull-requests", "orchestration", "communication", "memory", "guards"] })).toBeUndefined();
    expect(pendingUpgrade({ packs: ["pull-requests"], catalog: packCatalog.revision })).toBeUndefined();
    expect(pendingUpgrade({ packs: ["old-name"] }, (name) => (name === "old-name" ? "orchestration" : name))?.adds).toEqual(["pull-requests", "communication", "guards"]);
  });

  test("a profile that answered the first catalog is asked only about Guards, which joined Base after it, and keeps every part it left off", () => {
    const firstBase = ["pull-requests", "orchestration", "communication", "memory"];
    expect(pendingUpgrade({ packs: firstBase, catalog: 1 })).toEqual({ revision: 2, adds: ["guards"], memory: false });
    expect(pendingUpgrade({ packs: ["pull-requests"], catalog: 1 })).toEqual({ revision: 2, adds: ["guards"], memory: false });
    expect(pendingUpgrade({ packs: [...firstBase, "guards"], catalog: 1 })).toBeUndefined();
    expect(pendingUpgrade({ packs: ["pull-requests", "guards"], catalog: 1 })).toBeUndefined();
    expect(pendingUpgrade({ packs: firstBase, catalog: 2 })).toBeUndefined();
  });

  test("the Starter and Everyday presets turn on Guards with the rest of their parts", () => {
    expect(packCatalog.presets.starter!.parts).toEqual(["pull-requests", "guards"]);
    expect(packCatalog.presets.everyday!.parts).toEqual(["pull-requests", "orchestration", "communication", "memory", "guards"]);
    expect(packCatalog.presets.everything!.parts).toContain("guards");
  });

  test("every pack says what it adds to a day and what it costs", () => {
    for (const manifest of manifests) {
      expect({ pack: manifest.name, day: typeof manifest.day, cost: typeof manifest.cost }).toEqual({ pack: manifest.name, day: "string", cost: "string" });
    }
  });

  test("every workflow has a name, a sentence, needs from the closed set, a default, and only the fields the engine reads", () => {
    for (const workflow of workflows()) {
      const label = `${workflow.pack}/${workflow.id}`;
      expect([label, typeof workflow.name, /^[A-Z].*\.$/.test(workflow.sentence), typeof workflow.default]).toEqual([label, "string", true, "boolean"]);
      for (const need of workflow.needs ?? []) expect([label, needValues]).toEqual([label, expect.arrayContaining([need])]);
      expect([label, Object.keys(workflow).filter((key) => key !== "pack" && !workflowFields.includes(key))]).toEqual([label, []]);
    }
  });

  test("groups every part but the hidden ones in Base, PostHog, Hub, or Compute, once, and hides Security", () => {
    const names = manifests.map((manifest) => manifest.name);
    const grouped = catalogOrder();
    expect(packCatalog.groups.map((group) => group.name)).toEqual(["Base", "PostHog", "Hub", "Compute"]);
    expect(packCatalog.hidden).toEqual(["security"]);
    expect(grouped.filter((name, index) => grouped.indexOf(name) !== index)).toEqual([]);
    expect(names.filter((name) => !grouped.includes(name) && !isHidden(name))).toEqual([]);
    expect([...grouped, ...packCatalog.hidden].filter((name) => !names.includes(name) || (isHidden(name) && grouped.includes(name)))).toEqual([]);
  });

  test("puts the parts that need a hub in the Hub group only, and each workflow switch on a part that the group's parts carry", () => {
    expect(packCatalog.groups.filter((group) => !group.onHub).flatMap((group) => [...group.parts, ...group.switches.map((item) => item.part)]).filter((name) => needsHubPacks.includes(name))).toEqual([]);
    expect(packCatalog.groups.filter((group) => group.onHub).map((group) => group.id)).toEqual(["hub"]);
    for (const group of packCatalog.groups) {
      for (const item of group.switches.filter((each) => each.workflow)) {
        const carried = carriedPacks({ packs: group.parts, workflows: {} }, group.parts).map((move) => move.pack);
        expect([item.part, carried.includes(item.part), Object.hasOwn(workflowDefaults(manifests.filter((manifest) => manifest.name === item.part)), item.workflow!)]).toEqual([item.part, true, true]);
      }
    }
  });

  test("the recommended parts and each old preset resolve with every part, and turn on no workflow that is off by default", () => {
    const recommended: [string, LegacyPreset] = ["recommended", { parts: [...defaultParts(), ...hubParts()], workflows: {} }];
    for (const [id, preset] of [recommended, ...Object.entries(packCatalog.presets)]) {
      const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: preset.parts, workflows: preset.workflows }, devbox);
      expect([id, plan.packs.filter((pack) => !pack.available)]).toEqual([id, []]);
      const defaults = workflowDefaults(manifests);
      expect([id, plan.workflows.filter((workflow) => workflow.active && !defaults[workflow.id]).map((workflow) => workflow.id)]).toEqual([id, []]);
    }
  });

  test("a setup with every engine pack links every skill that an engine pack's own skill names", () => {
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: manifests.map((manifest) => manifest.name).filter((name) => name !== "base") }, devbox);
    const linked = new Set(plan.files.filter((item) => item.target.startsWith(".claude/skills/")).map((item) => item.target.slice(".claude/skills/".length)));
    const own = engine.packs.flatMap((pack) => (pack.manifest.skills ?? []).filter((path) => !path.includes(":")).map((path) => join(pack.dir, path, "SKILL.md")));
    const named = own.flatMap((file) => [...readFileSync(file, "utf8").matchAll(/`([a-z0-9-]+)` skill/g)].map((match) => ({ file: file.slice(root.length + 1), skill: match[1]! })));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((name) => !linked.has(name.skill))).toEqual([]);
  });

  test("a fresh setup links the blast-radius skill that pr-description requires", () => {
    const dir = temp.make("skills-");
    const sources = skillSources(dir, engine);
    writeFileSync(join(dir, "agent-skills/skills/pull-requests/pr-description/SKILL.md"), "---\nname: pr-description\nmetadata:\n  requires: blast-radius\n---\n");
    const plan = resolveEngine([engine, ...sources], { packs: ["pull-requests"] }, devbox);
    expect(plan.dropped.filter((item) => item.item.includes("blast-radius"))).toEqual([]);
    expect(plan.files.filter((item) => item.target === ".claude/skills/blast-radius")).toEqual([{ target: ".claude/skills/blast-radius", source: join(root, "packs/base/skills/blast-radius") }]);
  });

  test("turns on the recommended default workflows, and names the need that holds one back", () => {
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: defaultParts(), workflows: {} }, devbox);
    const state = (id: string) => plan.workflows.find((workflow) => workflow.id === id);
    expect(defaultParts()).toEqual(["pull-requests", "orchestration", "communication", "memory", "guards"]);
    expect(["maps", "side-threads", "voice", "updates", "shell-guards", "package-age"].map((id) => state(id)?.active)).toEqual([true, true, true, true, true, true]);
    expect(["merge-gate", "git-allowlist", "oom-survival", "gh-stack"].map((id) => state(id)?.active)).toEqual([false, false, false, false]);
    expect(state("previews")).toMatchObject({ active: false, reason: "needs coder" });
  });
});

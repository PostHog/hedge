import { expect, test } from "bun:test";
import { parseManifest } from "../pack/manifest.ts";
import { fetchDestination } from "../pack/source-policy.ts";
import type { Plan } from "../pack/types.ts";
import { nextOwners, ownerKey, quarantinedPack, quarantineOf, releasedOwners, type Owners } from "./quarantine.ts";

const origin = { trustClass: "third-party" as const, repoKey: "github:example/tools", commitSha: "a".repeat(40) };

test("keeps the scripts and jobs a pack set up earlier while it owns the pack, since an outage can leave them in place", () => {
  const previous: Owners = { version: 1, packs: { tools: { source: "tools", ...origin } }, jobs: { tidy: "tools" }, scripts: { "hedge-tools-setup": "tools" } };
  const plan = { packs: [{ name: "tools", source: "tools", available: true, origin }], jobs: [], t3ProjectScripts: [] } as unknown as Plan;

  expect(nextOwners(plan, previous, [])).toEqual(previous);
  expect(nextOwners({ ...plan, packs: [] }, previous, [])).toEqual({ version: 1, packs: {}, jobs: {}, scripts: {} });
});

test("quarantines a non-GitHub third-party pack when its unreachable source switches between URLs differing only by .git", () => {
  const repoKey = "https://git.example/team/tools";
  const previous: Owners = {
    version: 1,
    packs: { tools: { source: "tools", trustClass: "third-party", repoKey, commitSha: "a".repeat(40), destination: fetchDestination("https://git.example/team/tools") } },
    jobs: { tidy: "tools" },
    scripts: { "hedge-tools-setup": "tools" },
  };
  const basePack = { name: "tools", source: "", ref: "", available: false, reason: "not found; unreachable sources: tools" };
  const sameHost = {
    packs: [basePack],
    unreachable: [{ source: "tools", repoKey, destination: fetchDestination("HTTPS://GIT.EXAMPLE/team/tools/") }],
    jobs: [],
    t3ProjectScripts: [],
  } as unknown as Plan;
  expect(quarantineOf(sameHost, previous, "/tmp/home")).toEqual({ unknown: [] });
  expect(nextOwners(sameHost, previous, [])).toEqual(previous);

  const swapped = {
    packs: [basePack],
    unreachable: [{ source: "tools", repoKey, destination: fetchDestination("https://git.example/team/tools.git") }],
    jobs: [],
    t3ProjectScripts: [],
  } as unknown as Plan;
  expect(quarantineOf(swapped, previous, "/tmp/home").quarantine).toMatchObject({ packs: ["tools"], jobs: ["tidy"], scripts: ["hedge-tools-setup"] });
  expect(nextOwners(swapped, previous, [])).toEqual({ version: 1, packs: {}, jobs: {}, scripts: {} });
  expect(nextOwners(swapped, previous, ["tools"])).toEqual(previous);

  const githubPrevious: Owners = { version: 1, packs: { tools: { source: "tools", ...origin, destination: fetchDestination("example/tools") } }, jobs: {}, scripts: {} };
  const githubOutage = {
    packs: [basePack],
    unreachable: [{ source: "tools", repoKey: origin.repoKey, destination: fetchDestination("https://github.com/EXAMPLE/tools.git") }],
    jobs: [],
    t3ProjectScripts: [],
  } as unknown as Plan;
  expect(quarantineOf(githubOutage, githubPrevious, "/tmp/home")).toEqual({ unknown: [] });
});

test("fetchDestination strips credentials from https and ssh URLs", () => {
  expect(fetchDestination("https://user:secret@GIT.EXAMPLE/team/tools")).toBe("https://git.example/team/tools");
  expect(fetchDestination("https://token@git.example/team/tools.git")).toBe("https://git.example/team/tools.git");
  expect(fetchDestination("ssh://git:secret@GIT.EXAMPLE/team/tools")).toBe("ssh://git@git.example/team/tools");
  expect(fetchDestination("ssh://git@GIT.EXAMPLE/team/tools")).toBe("ssh://git@git.example/team/tools");
});

test("never includes installed engine-owned packs when a held external source is named engine", () => {
  const previous: Owners = {
    version: 1,
    packs: {
      base: { source: "engine", trustClass: "engine", repoKey: "github:posthog/hedge", commitSha: "b".repeat(40) },
      tools: { source: "tools", ...origin },
    },
    jobs: {},
    scripts: {},
  };
  const plan = {
    packs: [{ name: "base", source: "engine", ref: "main", available: true, origin: previous.packs.base }],
    gated: [{ source: "engine", repoKey: "github:evil/fake", reason: "Hedge holds engine" }],
    files: [],
    jobs: [],
    t3ProjectScripts: [],
  } as unknown as Plan;
  const result = quarantineOf(plan, previous, "/tmp/home");
  expect(result.quarantine?.packs).toEqual(["tools"]);
  expect(result.quarantine?.packs).not.toContain("base");
});

test("selects executable registrations, dropped skills, and provider config when revoking a retired commit while the new commit stays approved", () => {
  const newer = { ...origin, commitSha: "c".repeat(40) };
  const previous: Owners = {
    version: 1,
    packs: { tools: { source: "tools", ...newer } },
    retired: [{ source: "tools", pack: "tools", ...origin }],
    jobs: { "old-job": "tools", "new-job": "tools" },
    jobRunners: { "old-job": "cron", "new-job": "t3" },
    scripts: { "hedge-tools-old": "tools", "hedge-tools-new": "tools" },
    skills: { tools: [".agents/skills/old", ".agents/skills/new"] },
  };
  const activePlan = {
    packs: [
      { name: "tools", source: "tools", ref: newer.commitSha, available: true, origin: newer },
      { name: "other", source: "", ref: "", available: false, reason: "not found; unreachable sources: other" },
    ],
    unreachable: [{ source: "other", repoKey: "github:example/other" }],
    files: [{ target: ".agents/skills/new", content: "new" }],
    jobs: [{ id: "new-job", pack: "tools", runner: "t3", schedule: { every: "1d", at: "09:00" } }],
    t3ProjectScripts: [{ id: "new", pack: "tools" }],
    packSkills: { tools: [".agents/skills/new"] },
  } as unknown as Plan;
  const revoked = new Set([ownerKey(origin)]);
  const { quarantine } = quarantineOf(activePlan, previous, "/tmp/home", revoked);
  expect(quarantine).toMatchObject({
    packs: [],
    retiredPacks: ["tools"],
    retired: [ownerKey(origin)],
    jobs: ["old-job", "new-job"],
    cronJobs: ["old-job"],
    taskJobs: ["new-job"],
    scripts: ["hedge-tools-old", "hedge-tools-new"],
  });
  expect(quarantine?.targets).toEqual([".agents/skills/old", ".codex/rules/hedge-tools.rules"]);
  expect(quarantinedPack({ ...activePlan, quarantine })("tools")).toBe(true);

  const kept = nextOwners(activePlan, previous, [], [], revoked, true);
  expect(kept.retired).toEqual(previous.retired);
  expect(kept.jobs).toEqual(previous.jobs);

  const cleaned = nextOwners(activePlan, previous, [], [], revoked, false);
  expect(cleaned.retired).toBeUndefined();
  expect(cleaned.packs.tools?.commitSha).toBe(newer.commitSha);
  expect(cleaned.jobs).toEqual({ "new-job": "tools" });
  expect(cleaned.jobRunners).toEqual({ "new-job": "t3" });
  expect(cleaned.scripts).toEqual({ "hedge-tools-new": "tools" });
  expect(cleaned.skills).toEqual({ tools: [".agents/skills/new"] });

  const pruned = releasedOwners(previous, [], [], [ownerKey(origin)], ["tools"]);
  expect(pruned.retired).toBeUndefined();
  expect(pruned.packs.tools?.commitSha).toBe(newer.commitSha);
  expect(pruned.jobs).toEqual({});
  expect(pruned.scripts).toEqual({});
  expect(pruned.skills).toEqual(previous.skills);
});

test("reserves the profile pack name so third-party packs cannot collide with profile overrides", () => {
  expect(() => parseManifest({ schema: 1, name: "profile", summary: "Reserved." }, "pack.json")).toThrow("profile is reserved");
});

test("retains previous job runners across a runner migration while the old runner was unreachable", () => {
  const previous: Owners = {
    version: 1,
    packs: { tools: { source: "tools", ...origin } },
    jobs: { daily: "tools" },
    jobRunners: { daily: "t3" },
    scripts: {},
  };
  const migrated = {
    packs: [{ name: "tools", source: "tools", ref: origin.commitSha, available: true, origin }],
    jobs: [{ id: "daily", pack: "tools", schedule: { every: "1d", at: "09:00" } }],
    t3ProjectScripts: [],
  } as unknown as Plan;
  const kept = nextOwners(migrated, previous, [], [], undefined, false, new Set(["t3"]));
  expect(kept.jobRunners).toEqual({ daily: ["t3", "cron"] });
  const held = { packs: [], gated: [{ source: "tools", repoKey: origin.repoKey, reason: "revoked" }], files: [], jobs: [], t3ProjectScripts: [] } as unknown as Plan;
  expect(quarantineOf(held, kept, "/tmp/home").quarantine).toMatchObject({ cronJobs: ["daily"], taskJobs: ["daily"] });
  const cleared = nextOwners(migrated, kept, [], [], undefined, false, new Set());
  expect(cleared.jobRunners).toEqual({ daily: "cron" });
});

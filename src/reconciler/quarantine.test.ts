import { expect, test } from "bun:test";
import { fetchDestination } from "../pack/source-policy.ts";
import type { Plan } from "../pack/types.ts";
import { nextOwners, quarantineOf, type Owners } from "./quarantine.ts";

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

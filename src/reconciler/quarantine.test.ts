import { expect, test } from "bun:test";
import type { Plan } from "../pack/types.ts";
import { nextOwners, type Owners } from "./quarantine.ts";

const origin = { trustClass: "third-party" as const, repoKey: "github:example/tools", commitSha: "a".repeat(40) };

test("keeps the scripts and jobs a pack set up earlier while it owns the pack, since an outage can leave them in place", () => {
  const previous: Owners = { version: 1, packs: { tools: { source: "tools", ...origin } }, jobs: { tidy: "tools" }, scripts: { "hedge-tools-setup": "tools" } };
  const plan = { packs: [{ name: "tools", source: "tools", available: true, origin }], jobs: [], t3ProjectScripts: [] } as unknown as Plan;

  expect(nextOwners(plan, previous, [])).toEqual(previous);
  expect(nextOwners({ ...plan, packs: [] }, previous, [])).toEqual({ version: 1, packs: {}, jobs: {}, scripts: {} });
});

import { expect, test } from "bun:test";
import { reconcileKeys } from "./keys.ts";

test("turns off a provider instance that a held pack set up, through the applied fields, and drops its other keys", () => {
  const current = { providerInstances: { tools: { driver: "codex", enabled: true } }, toolsKey: "on" };
  const previous = [
    { path: ["providerInstances", "tools"], value: { driver: "codex", enabled: true }, pack: "tools" },
    { path: ["toolsKey"], value: "on", pack: "tools" },
  ];
  const released = (pack: string | undefined) => pack === "tools";

  const merged = reconcileKeys(current, previous, [], { adopt: false, outage: true, released });

  expect(merged.document).toEqual({ providerInstances: { tools: { driver: "codex", enabled: false } } });
  expect(merged.applied).toEqual([{ path: ["providerInstances", "tools"], value: { driver: "codex", enabled: false }, pack: "tools" }]);
  expect(merged.record).toEqual([]);
  expect(reconcileKeys(merged.document, previous, [], { adopt: false, outage: true, released }).applied).toEqual([]);
});

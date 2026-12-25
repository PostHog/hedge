import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { tempDirs } from "../testing/git.ts";
import { asLedger, changeLedger, readLedger, referencedThirdParty } from "./ledger.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const step = (id: string) => ({ pack: "team", id, check: ["box-is-on"], undo: ["box-off"] });

test("keeps every step that two Hedge processes record at once", async () => {
  const home = temp.make("home-");
  const writer = (name: string) =>
    Bun.spawn(["bun", "-e", `const { changeLedger } = await import(${JSON.stringify(join(import.meta.dir, "ledger.ts"))}); await Promise.all(Array.from({ length: 20 }, (_, index) => changeLedger(${JSON.stringify(home)}, "steps", "team/${name}-" + index, { pack: "team", id: "${name}-" + index, check: ["box-is-on"], undo: ["box-off"] })));`], { stderr: "inherit" }).exited;
  expect(await Promise.all([writer("a"), writer("b")])).toEqual([0, 0]);
  expect((await readLedger(home)).steps.length).toBe(40);
});

test("keeps every step that one process records at once", async () => {
  const home = temp.make("home-");
  await Promise.all(["one", "two", "three"].map((id) => changeLedger(home, "steps", `team/${id}`, step(id))));
  expect((await readLedger(home)).steps.map((item) => item.id).sort()).toEqual(["one", "three", "two"]);
});

test("keeps the source each row came from, refuses a third-party origin without a full commit, and names each third-party commit once", () => {
  const sha = "a".repeat(40);
  const outside = { trustClass: "third-party", repoKey: "github:example/tools", commitSha: sha };
  const ledger = asLedger({ version: 1, steps: [{ ...step("one"), origin: outside }, { ...step("two"), origin: { trustClass: "team", repoKey: "github:example/team", commitSha: "" } }], human: [{ pack: "team", id: "three", probe: ["probe"], undo: "Undo it.", origin: outside }] });
  expect(ledger?.steps[0]?.origin).toEqual(outside as never);
  expect(referencedThirdParty(ledger!)).toEqual([{ repoKey: "github:example/tools", commitSha: sha }]);
  expect(asLedger({ version: 1, steps: [{ ...step("one"), origin: { ...outside, commitSha: "main" } }] })).toBeUndefined();
  expect(asLedger({ version: 1, steps: [{ ...step("one"), origin: { ...outside, trustClass: "friend" } }] })).toBeUndefined();
});

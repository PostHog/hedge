import { afterEach, expect, test } from "bun:test";
import { tempDirs } from "../testing/git.ts";
import { prepareLedger } from "./ledger-handoff.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("an SSH call that never ends, even after its signal, fails the move at the deadline", async () => {
  const lines: string[] = [];
  const move = { home: temp.make("home-"), candidate: "new-hub", holder: "old-hub", probers: ["old-hub"], deadline: 0, ssh: () => new Promise<never>(() => {}), print: (line: string) => lines.push(line) };
  await expect(prepareLedger(move)).rejects.toThrow("Could not read the decision ledger on old-hub: no answer within 0 s");
});

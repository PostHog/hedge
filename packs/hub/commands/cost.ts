import { homedir } from "node:os";
import { runCommand } from "../../base/lib/command.ts";
import { costCommand } from "../lib/cost/collect.ts";

await runCommand(() => costCommand(Bun.argv.slice(2), { home: homedir(), env: Bun.env, fetch, now: Date.now, print: (text) => process.stdout.write(text), warn: (line) => console.error(line), log: (line) => console.log(`${new Date().toISOString()} ${line}`) }), "hedge cost");

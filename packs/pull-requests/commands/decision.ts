import { homedir } from "node:os";
import { decisionCommand } from "../lib/decision-cli.ts";

try {
  const home = Bun.env.HOME ?? homedir();
  process.exitCode = await decisionCommand(Bun.argv.slice(2), { home, cwd: process.cwd(), env: Bun.env, print: (text) => console.log(text) });
} catch (error) {
  console.error(`hedge: ${(error as Error).message}`);
  if (Bun.env.HEDGE_DEBUG) console.error((error as Error).stack);
  process.exitCode = 1;
}

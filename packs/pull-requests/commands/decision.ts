import { homedir } from "node:os";
import { authorizedEnv } from "../lib/authorization.ts";
import { decisionCommand } from "../lib/decision-cli.ts";

try {
  const home = Bun.env.HOME ?? homedir();
  process.exitCode = await decisionCommand(Bun.argv.slice(2), { home, cwd: process.cwd(), env: await authorizedEnv(home, Bun.env), print: (text) => console.log(text) });
} catch (error) {
  console.error(Bun.env.HEDGE_DEBUG ? (error as Error).stack : `hedge: ${(error as Error).message}`);
  process.exitCode = 1;
}

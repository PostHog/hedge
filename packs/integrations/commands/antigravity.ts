import { homedir } from "node:os";
import { antigravityCommand } from "../lib/antigravity.ts";

process.exit(await antigravityCommand(Bun.argv.slice(2), Bun.env.HOME ?? homedir(), (line) => console.error(line)));

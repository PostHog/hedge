import { runCommand } from "../../base/lib/command.ts";
import { securityModelsCommand } from "../lib/security-models.ts";

await runCommand(() => securityModelsCommand(Bun.argv.slice(2), { print: (line) => console.log(line) }), "hedge security-models");

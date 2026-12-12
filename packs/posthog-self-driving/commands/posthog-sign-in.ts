import { cannotTell, runCommand } from "../../base/lib/command.ts";
import { readCommand, signInCommand } from "../lib/sign-in.ts";

await runCommand(() => signInCommand(Bun.argv.slice(2), { read: readCommand, print: (line) => console.log(line) }), "hedge posthog-sign-in", cannotTell);

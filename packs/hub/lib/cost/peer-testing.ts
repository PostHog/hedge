import { costCommand } from "./collect.ts";

if (Bun.argv[2] !== "cost") process.exit(127);
const code = await costCommand(Bun.argv.slice(3), {
  home: Bun.env.HOME ?? "", env: Bun.env, fetch, now: () => Number(Bun.env.HEDGE_TEST_NOW),
  peers: () => ({ aliases: [], ask: async () => ({ code: 1, stdout: "", stderr: "" }) }),
  print: (text) => process.stdout.write(text), warn: (line) => console.error(line), log: () => {},
});
process.exit(code);

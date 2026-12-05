import { expect, test } from "bun:test";
import { join } from "node:path";

const program = `
import { runCommand, stdoutPrinter } from ${JSON.stringify(join(import.meta.dir, "command.ts"))};
const stdout = stdoutPrinter();
await runCommand(async () => {
  try {
    for (let line = 0; line < 40; line++) stdout.print(\`\${String(line).padStart(4, "0")} \${"x".repeat(line === 39 ? 1_000_000 : 50_000)}\\n\`);
    return 0;
  } finally {
    await stdout.written();
  }
});
`;

test("a stdout printer hands a pipe every print, in order, before the command exits", async () => {
  const child = Bun.spawn(["bun", "-e", program], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const lines = stdout.trimEnd().split("\n");
  expect(lines).toHaveLength(40);
  expect(lines.map((line) => Number(line.slice(0, 4)))).toEqual(Array.from({ length: 40 }, (_, index) => index));
  expect(lines.at(-1)).toHaveLength(1_000_005);
});

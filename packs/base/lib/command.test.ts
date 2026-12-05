import { expect, test } from "bun:test";
import { join } from "node:path";

const program = `
import { runCommand, stdoutPrinter } from ${JSON.stringify(join(import.meta.dir, "command.ts"))};
const stdout = stdoutPrinter();
await runCommand(async () => {
  try {
    for (let line = 0; line < 40; line++) stdout.print(\`\${String(line).padStart(4, "0")} \${"x".repeat(line === 39 ? 100_000 : 50_000)}\\n\`);
    return 0;
  } finally {
    await stdout.written();
  }
});
`;

const nonBlockingReader = `
import os, subprocess, sys
read, write = os.pipe()
os.set_blocking(write, False)
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=write)
os.close(write)
while chunk := os.read(read, 1 << 16):
    sys.stdout.buffer.write(chunk)
sys.exit(child.wait())
`;

const hasPython = Bun.which("python3") !== null;

async function printed(command: string[]) {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const lines = stdout.trimEnd().split("\n");
  expect(lines.map((line) => Number(line.slice(0, 4)))).toEqual(Array.from({ length: 40 }, (_, index) => index));
  expect(lines.at(-1)).toHaveLength(100_005);
}

test("a stdout printer hands a pipe every print, in order, before the command exits", async () => {
  await printed(["bun", "-e", program]);
});

test.skipIf(!hasPython)("a stdout printer writes each print once to a non-blocking pipe", async () => {
  await printed(["python3", "-I", "-c", nonBlockingReader, "bun", "-e", program]);
});

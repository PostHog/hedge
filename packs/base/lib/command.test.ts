import { expect, test } from "bun:test";
import { join } from "node:path";

const partsSource = 'Array.from({ length: 40 }, (_, line) => String(line).padStart(4, "0") + " " + "x".repeat(line === 39 ? 100_000 : 50_000) + "\\n")';
const parts = Array.from({ length: 40 }, (_, line) => String(line).padStart(4, "0") + " " + "x".repeat(line === 39 ? 100_000 : 50_000) + "\n");

const program = `
import { runCommand, stdoutPrinter } from ${JSON.stringify(join(import.meta.dir, "command.ts"))};
const stdout = stdoutPrinter();
const parts = ${partsSource};
await runCommand(async () => {
  try {
    for (const part of parts.slice(0, 20)) stdout.print(part);
    await stdout.written();
    for (const part of parts.slice(20)) stdout.print(part);
    return 0;
  } finally {
    await stdout.written();
  }
});
`;

const pipeReader = `
import os, subprocess, sys, threading
blocking = sys.argv[1] == "blocking"
read, write = os.pipe()
os.set_blocking(write, blocking)
child = subprocess.Popen(sys.argv[2:], stdin=subprocess.DEVNULL, stdout=write)
received = []
def drain():
    while chunk := os.read(read, 1 << 16):
        received.append(chunk)
reader = threading.Thread(target=drain)
reader.start()
code = child.wait()
kept = os.get_blocking(write) == blocking
os.close(write)
reader.join()
sys.stdout.buffer.write(b"".join(received))
sys.exit(code if kept else 9)
`;

const hasPython = Bun.which("python3") !== null;

async function printed(command: string[]) {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout === parts.join("")).toBe(true);
}

test("a stdout printer hands a pipe every print once, in order, before the command exits", async () => {
  await printed(["bun", "-e", program]);
});

test.skipIf(!hasPython)("a stdout printer writes each print once to a non-blocking pipe and leaves it non-blocking", async () => {
  await printed(["python3", "-I", "-c", pipeReader, "nonblocking", "bun", "-e", program]);
});

test.skipIf(!hasPython)("a stdout printer leaves a blocking pipe blocking for the next writer", async () => {
  await printed(["python3", "-I", "-c", pipeReader, "blocking", "bun", "-e", program]);
});

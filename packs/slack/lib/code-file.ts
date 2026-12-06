import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Interrupted } from "./secret.ts";
import type { Sleep } from "./slack.ts";

export type CodeFiles = { next(): string; read(): Promise<string>; close(): void };

const pollMs = 1_000;
const largestFile = 4096;
const attemptPrefix = "pair-";
const refusedShape = Symbol("refused shape");
const shapeErrors = new Set(["ELOOP", "EACCES", "EPERM", "ENXIO", "EISDIR", "EMLINK", "EFTYPE"]);

export function sweepAttempts(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(stateDir)) if (entry.startsWith(attemptPrefix)) rmSync(join(stateDir, entry), { recursive: true, force: true });
}

export function codeFiles(stateDir: string, sleep: Sleep, refused: (codeFile: string) => void): CodeFiles {
  const dir = mkdtempSync(join(stateDir, attemptPrefix));
  let asked = 0;
  let closed = false;
  const path = () => join(dir, `code-${asked}`);
  const next = () => (asked += 1, path());
  return {
    next,
    async read() {
      for (;;) {
        if (closed) throw new Interrupted();
        const text = readPlainFile(path());
        if (text === refusedShape) refused(next());
        else if (text !== undefined) return text;
        else await sleep(pollMs);
      }
    },
    close() {
      closed = true;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readPlainFile(path: string): string | typeof refusedShape | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") return undefined;
    if (!shapeErrors.has(code)) throw error;
    rmSync(path, { recursive: true, force: true });
    return refusedShape;
  }
  try {
    const shown = fstatSync(fd);
    if (!shown.isFile() || shown.uid !== process.getuid?.() || shown.nlink !== 1 || shown.size > largestFile) return refusedShape;
    const bytes = Buffer.alloc(largestFile + 1);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    return length > largestFile ? refusedShape : bytes.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
    rmSync(path, { recursive: true, force: true });
  }
}

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmdirSync, type Stats, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { Interrupted } from "./secret.ts";
import type { Sleep } from "./slack.ts";

export type CodeFiles = { next(): string; read(): Promise<string>; close(): void };

const pollMs = 1_000;
const largestFile = 4096;
const attemptPrefix = "pair-";
const refusedShape = Symbol("refused shape");
const shapeErrors = new Set(["ELOOP", "EACCES", "EPERM", "ENXIO", "EISDIR", "EMLINK", "EFTYPE"]);

function clearAttempt(dir: string, made: Stats) {
  if (!isSameFolder(dir, made)) return;
  for (const entry of readdirSync(dir)) removeUnlessFolder(join(dir, entry));
  try {
    rmdirSync(dir);
  } catch {}
}

function removeUnlessFolder(path: string) {
  try {
    if (!isFolder(path)) unlinkSync(path);
  } catch {}
}

function isSameFolder(path: string, made: Stats) {
  try {
    const shown = lstatSync(path);
    return shown.isDirectory() && shown.dev === made.dev && shown.ino === made.ino;
  } catch {
    return false;
  }
}

function isFolder(path: string) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export const pairingInbox = (stateDir: string) => join(dirname(stateDir), "slack-pair");

export function codeFiles(stateDir: string, sleep: Sleep, refused: (codeFile: string) => void): CodeFiles {
  const inbox = pairingInbox(stateDir);
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(inbox, attemptPrefix));
  const made = lstatSync(dir);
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
        if (typeof text === "string") return text;
        if (text === refusedShape) refused(next());
        await sleep(pollMs);
      }
    },
    close() {
      closed = true;
      clearAttempt(dir, made);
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
    removeUnlessFolder(path);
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
    removeUnlessFolder(path);
  }
}

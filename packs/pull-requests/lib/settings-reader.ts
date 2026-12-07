import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

const file = process.argv.at(-1)!;
let fd: number;
try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK); }
catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") process.exit(3);
  throw error;
}
try {
  if (!fstatSync(fd).isFile()) process.exit(4);
  process.stdout.write(readFileSync(fd, "utf8"));
} finally { closeSync(fd); }

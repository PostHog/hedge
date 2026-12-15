import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { run } from "../decision-store.ts";

const [ready, gone] = process.argv.slice(2);
const started = join(dirname(ready!), "started");
if (Bun.spawnSync(["mkfifo", started]).exitCode !== 0) throw new Error("mkfifo failed");
const running = run(["sh", "-c", '{ sleep 30 & } 3>"$1"; echo $! > "$0"; wait', started, gone!], { env: { PATH: process.env.PATH }, timeoutMs: 600_000 });
await writeFile(ready!, await readFile(started, "utf8"));
await running;
console.log("the git call ended, and this process kept running");

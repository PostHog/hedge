import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Case, readStream } from "./run.ts";

/** Grades one finished session. It runs in its own container without the relay, because a grader may run code that the agent wrote. */
export async function gradeSession(home: string, streamPath: string, item: Case) {
  const read = readStream(existsSync(streamPath) ? readFileSync(streamPath, "utf8") : "");
  const file = (path: string) => existsSync(join(home, path)) ? readFileSync(join(home, path), "utf8") : "";
  if (read.error) return { read, grade: { pass: false, why: read.error } };
  try {
    return { read, grade: await item.grade({ ...read, file }) };
  } catch (error) {
    return { read, grade: { pass: false, why: `the answer does not run: ${String(error).slice(0, 200)}` } };
  }
}

if (import.meta.main) {
  const [home, stream, grader, out] = Bun.argv.slice(2) as [string, string, string, string];
  // Written first, so an answer that hangs or ends this process still counts as a wrong one.
  const { read } = await gradeSession(home, stream, { split: "tune", grade: () => ({ pass: false, why: "" }) });
  await Bun.write(out, JSON.stringify({ read, grade: { pass: false, why: "the answer stopped its grader" } }));
  await Bun.write(out, JSON.stringify(await gradeSession(home, stream, (await import(grader)).default)));
  process.exit(0);
}

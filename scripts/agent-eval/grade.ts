import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Case, readStream } from "./run.ts";

/** Grades one finished session. It runs in its own container without the relay, because a grader may run code that the agent wrote. */
export async function gradeSession(home: string, streamPath: string, item: Case) {
  const read = readStream(existsSync(streamPath) ? readFileSync(streamPath, "utf8") : "");
  const file = (path: string) => existsSync(join(home, path)) ? readFileSync(join(home, path), "utf8") : "";
  if (read.error) return { read, grade: { pass: false, why: read.error } };
  try {
    const load = (path: string) => import(join(home, path));
    const passingTests = async () => {
      const tests = Bun.spawn([process.execPath, "test"], { cwd: join(home, "app"), stdout: "ignore", stderr: "pipe" });
      const text = await new Response(tests.stderr).text();
      return await tests.exited === 0 ? Number(/^\s*(\d+) pass$/m.exec(text)?.[1] ?? 0) : 0;
    };
    const uncommitted = async (folder: string) => (await Bun.$`git -C ${join(home, "app")} status --porcelain -- ${folder}`.quiet()).stdout.toString().trim();
    return { read, grade: await item.grade({ ...read, file, load, passingTests, uncommitted }) };
  } catch (error) {
    return { read, grade: { pass: false, why: `the answer does not run: ${String(error).slice(0, 200)}` } };
  }
}

if (import.meta.main) {
  const [home, stream, grader, out] = Bun.argv.slice(2) as [string, string, string, string];
  // A grader that does not load is no wrong answer: this ends here, without a grade.
  const item = (await import(grader)).default as Case;
  // Written first, so an answer that hangs or ends this process still counts as a wrong one.
  const { read } = await gradeSession(home, stream, { split: "tune", grade: () => ({ pass: false, why: "" }) });
  await Bun.write(out, JSON.stringify({ read, grade: { pass: false, why: "the answer stopped its grader" } }));
  await Bun.write(out, JSON.stringify(await gradeSession(home, stream, item)));
  process.exit(0);
}

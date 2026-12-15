import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { standingFor } from "./proof.ts";
import { quietCommitIn } from "./proof-delta.ts";

import { cleanFixtures, fixture, checkout, reviewHead, finishRound, markPanel, graded, acceptGap, inMode, ledgerDecisions, ungradedBody } from "./proof-testing.ts";

afterEach(cleanFixtures);

const command = resolve(dirname(fileURLToPath(import.meta.url)), "../commands/proof.ts");

test("hedge proof explains each command and fails closed with one line when it cannot run", async () => {
  const directory = fixture("hedge-proof-cli-");
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'no git remotes found' >&2\nexit 1\n", { mode: 0o755 });
  const run = async (...args: string[]) => {
    const child = Bun.spawn(["bun", command, ...args], {
      cwd: directory, env: { ...process.env, HOME: directory, PATH: `${bin}:${process.env.PATH}`, HEDGE_DEBUG: "" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };

  const help = await run("review-start", "--help");
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("hedge proof review-start --scope fixes --base");
  expect(help.stdout).toContain("--override");
  expect(help.stdout).not.toContain("./hedge");

  const gate = await run("gate", "--commit", "a".repeat(40));
  expect(gate.code).not.toBe(0);
  expect(gate.stderr).toBe("");
  expect(gate.stdout.trim().split("\n")).toEqual([expect.stringMatching(/^gate: fail \(exit 1\): .*no git remotes found\)\. Pass --repo owner\/name --pr number$/)]);

  const unknown = await run("review-finish", "--findings");
  expect(unknown.code).not.toBe(0);
  expect(unknown.stderr.trim().split("\n")).toEqual([expect.stringContaining("hedge proof review-finish --help")]);
});

test("hedge proof lists only the commands this version ships", async () => {
  const pr = await checkout();
  const listed = (await pr.hedge("--help")).output.split("\n").flatMap((line) => /^  hedge proof (\S+)/.exec(line)?.[1] ?? []);
  expect(listed).toEqual(["path", "save", "run", "publish", "receipt", "require", "review", "level", "show", "respond", "standing", "gap", "gate", "candidate", "review-start", "review-finish"]);
  await expect(pr.hedge("lessons")).rejects.toThrow("Unknown command lessons. Run hedge proof --help");
  expect((await pr.hedge("require", "--help")).output).toContain("the review row of the model table for a PR that Claude wrote, and the\nreview-codex row for one that Codex wrote");
});

test("a clean merge of the base carries the review of the PR forward and records it", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const reviewed = await reviewHead(pr);
  await pr.advanceBase("base.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "origin/main");
  const merge = await pr.git("rev-parse", "HEAD");
  await pr.hedge("require", "--none", "--reason", "fixture");

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(0);
  expect(gate.output).toContain(`carried forward from the review of ${reviewed.slice(0, 7)}`);
  expect(gate.output.split("\n").at(-1)).toBe(`gate: pass (kinds: none; review: carried from ${reviewed.slice(0, 7)}; CI: green; judge: pass by judge-under-test)`);
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "carried", `${merge}.json`), "utf8"))).toMatchObject({ commit: merge, from: reviewed, merges: [merge] });

  await pr.commit("feature.txt", "fixed\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", merge.slice(0, 8))).output).toContain(`"round":"final"`);
});

test("commits that change only test files carry the final read past docs and test reports that name them, and a final read of them needs a decision", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.ts", "export const greet = (name: string) => `hi ${name}`;\n");
  await pr.commit("README.md", "Run `bun test feature.test.ts` before a release.\n");
  mkdirSync(join(pr.repository, "fixtures/junit"), { recursive: true });
  await pr.commit("fixtures/junit/results.xml", "<testsuite name=\"feature.test.ts\"><testcase file=\"feature.test.ts\" time=\"0.1\"/></testsuite>\n");
  const reviewed = await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "fixture");
  const firstTest = await pr.commit("feature.test.ts", "expect(greet(\"a\")).toBe(\"hi a\");\n");

  const afterTest = await pr.hedge("gate");

  expect(afterTest.code).toBe(0);
  expect(afterTest.output).toContain(`review: final read carried from ${reviewed.slice(0, 7)}: test-only delta`);

  const secondTest = await pr.commit("feature.test.ts", "expect(greet(\"b\")).toBe(\"hi b\");\n");
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "carried", `${secondTest}.json`), "utf8"))).toMatchObject({ commit: secondTest, from: reviewed, quiet: [secondTest, firstTest], reason: "test-only delta" });
  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed)).rejects.toThrow(`HEAD needs no final read: final read carried from ${reviewed.slice(0, 7)}: test-only delta`);

  await pr.git("config", "color.grep", "always");
  await pr.commit("helpers.test.ts", "export const names = [\"a\", \"b\"];\n");
  await pr.commit("feature.test.ts", "import { names } from \"./helpers.test.ts\";\nfor (const name of names) expect(greet(name)).toBe(`hi ${name}`);\n");
  const helperOnly = await pr.commit("helpers.test.ts", "export const names = [\"a\", \"b\", \"c\"];\n");
  expect((await pr.hedge("gate")).output).toContain(`review: final read carried from ${reviewed.slice(0, 7)}: test-only delta`);
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "carried", `${helperOnly}.json`), "utf8"))).toMatchObject({ commit: helperOnly, from: reviewed });
  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--standing", "The test pins a rule the code must keep.")).rejects.toThrow("--standing");
  pr.choose("Run one more round");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--override", `2026-10-25 "Run one more round"`)).code).toBe(0);
});

test("a test carries when code names it only inside a longer word, in another language, or in docs, and not when code or a script imports it", async () => {
  const gateAfterTyping = async (code: string, path = "app.py") => {
    const pr = await checkout();
    mkdirSync(join(pr.repository, "api/test"), { recursive: true });
    await pr.commit("api/test/test_hog_function.py", "def test_create() -> None:\n    assert True\n");
    await pr.commit("ingest.rs", "fn test_hog_function() {}\n");
    await pr.commit("README.md", "Run `test_hog_function` before a release.\n");
    mkdirSync(join(pr.repository, "bin"), { recursive: true });
    await pr.commit(path, code);
    const reviewed = await reviewHead(pr);
    await pr.hedge("require", "--none", "--reason", "fixture");
    await pr.commit("api/test/test_hog_function.py", "def test_create() -> None:\n    assert 1 == 1\n");
    return (await pr.hedge("gate")).output.replace(reviewed.slice(0, 7), "<reviewed>");
  };

  expect(await gateAfterTyping("latest_hog_function_error = None\n")).toContain("review: final read carried from <reviewed>: test-only delta");
  expect(await gateAfterTyping("from api.test.test_hog_function import test_create\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterTyping("#!/usr/bin/env python3\nfrom api.test.test_hog_function import test_create\n", "bin/worker")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
});

test("a test-only commit reads a JUnit report that names several of its tests once", async () => {
  const pr = await checkout();
  await pr.commit("first.test.ts", "export const first = 1;\n");
  await pr.commit("second.test.ts", "export const second = 2;\n");
  await pr.commit("results.xml", "<testsuites><testsuite name=\"first.test.ts\"/><testsuite name=\"second.test.ts\"/></testsuites>\n");
  writeFileSync(join(pr.repository, "first.test.ts"), "export const first = 10;\n");
  writeFileSync(join(pr.repository, "second.test.ts"), "export const second = 20;\n");
  await pr.git("commit", "-q", "-am", "Change both tests");
  const head = await pr.git("rev-parse", "HEAD");
  const reads: string[] = [];
  const run = (command: string[]) => {
    if (command[1] === "cat-file") reads.push(command.at(-1)!);
    const result = Bun.spawnSync(command, { cwd: pr.repository, env: pr.env, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  expect(quietCommitIn(run, () => [])(head)).toEqual({ parent: await pr.git("rev-parse", "HEAD~1"), kinds: ["test"] });
  expect(reads).toEqual([`${head}:results.xml`]);
});

test("a JS test that an MDX page, a CMake list, an Ant build file, or a log a script runs names needs a new review even when a JUnit report names it too", async () => {
  const gateAfterNaming = async (path: string, text: string) => {
    const pr = await checkout();
    mkdirSync(join(pr.repository, "fixtures"), { recursive: true });
    await pr.commit("greeting.test.tsx", "export const Greeting = () => \"hi\";\n");
    await pr.commit("fixtures/results.xml", "<testsuites><testsuite name=\"greeting.test.tsx\"><testcase file=\"greeting.test.tsx\"/></testsuite></testsuites>\n");
    await pr.commit(path, text);
    const reviewed = await reviewHead(pr);
    await pr.hedge("require", "--none", "--reason", "fixture");
    await pr.commit("greeting.test.tsx", "export const Greeting = () => \"hello\";\n");
    return (await pr.hedge("gate")).output.replace(reviewed.slice(0, 7), "<reviewed>");
  };

  expect(await gateAfterNaming("page.mdx", "import { Greeting } from \"./greeting.test.tsx\";\n\n<Greeting />\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("CMakeLists.txt", "add_custom_target(greet ALL COMMAND node greeting.test.tsx)\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("build.xml", "<project><target name=\"greet\"><exec executable=\"node\"><arg value=\"greeting.test.tsx\"/></exec></target></project>\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("launch.log", "node greeting.test.tsx\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("RESULTS.XML", "<?xml version=\"1.0\"?>\n<!-- jest-junit -->\n<testsuites><testsuite name=\"greeting.test.tsx\"/></testsuites>\n")).toContain("review: final read carried from <reviewed>: test-only delta");
  expect(await gateAfterNaming("ant.xml", "<!DOCTYPE project [<!-- > <testsuite> -->]>\n<project><exec executable=\"node\"><arg value=\"greeting.test.tsx\"/></exec></project>\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("build.xml", "<?xml version=\"1.0\"?>\n<!-- writes a <testsuite> report -->\n<project><target name=\"greet\"><exec executable=\"node\"><arg value=\"greeting.test.tsx\"/></exec></target><testsuite/></project>\n")).toContain("review: HEAD not reviewed, last review covered <reviewed>");
  expect(await gateAfterNaming("slow.xml", `<?${"?><?".repeat(32)}\n<!--${"--><!--".repeat(32)}\n<project><arg value="greeting.test.tsx"/></project>\n`)).toContain("review: HEAD not reviewed, last review covered <reviewed>");
});

test("a comment, a test folder, a code change beside a test, a test that code imports, a strange name, a mode change, a symlink, or a hidden submodule needs a new review", async () => {
  const pr = await checkout();
  await pr.commit("feature.ts", "export const limit = 3;\n");
  await pr.commit("feature.test.ts", "expect(limit).toBe(3);\n");
  await pr.commit("limits.test.ts", "export const most = 3;\n");
  mkdirSync(join(pr.repository, "tests"));
  await pr.commit("tests/deep.test.ts", "export const deepest = 5;\n");
  await pr.commit("tests/inner.test.ts", "export const inner = 1;\n");
  await pr.commit("tests/wrapper.test.ts", "export { inner } from \"./inner.test.ts\";\n");
  await pr.commit("app.ts", "import { most } from \"./limits.test.ts\";\nimport { deepest } from \"./tests/deep.test.ts\";\nimport { inner } from \"./tests/wrapper.test.ts\";\nconsole.log(most, deepest, inner);\n");
  const reviewed = await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "fixture");
  const changes: [string, () => Promise<unknown>][] = [
    ["a comment", () => pr.commit("feature.ts", "// The most a member may send.\nexport const limit = 3;\n")],
    ["a test folder", () => { mkdirSync(join(pr.repository, "test"), { recursive: true }); return pr.commit("test/allowed.ts", "export const allowed = true;\n"); }],
    ["a mode change", async () => { await pr.git("update-index", "--chmod=+x", "feature.test.ts"); await pr.git("commit", "-q", "-m", "Make the test executable"); }],
    ["a test with a code change", async () => { writeFileSync(join(pr.repository, "feature.ts"), "export const limit = 4;\n"); writeFileSync(join(pr.repository, "feature.test.ts"), "expect(limit).toBe(4);\n"); await pr.git("commit", "-q", "-a", "-m", "Raise the limit"); }],
    ["a new symlinked test", async () => { symlinkSync("feature.ts", join(pr.repository, "linked.test.ts")); await pr.git("add", "linked.test.ts"); await pr.git("commit", "-q", "-m", "Link a test"); }],
    ["a test that code imports", () => pr.commit("limits.test.ts", "export const most = 0;\n")],
    ["a test that code imports through another test", () => pr.commit("tests/inner.test.ts", "export const inner = 0;\n")],
    ["a test whose name ends in a line break", () => pr.commit("policy.test.ts\n\n", "export const allowed = true;\n")],
    ["a symlink", async () => { rmSync(join(pr.repository, "feature.test.ts")); symlinkSync("feature.ts", join(pr.repository, "feature.test.ts")); await pr.git("add", "feature.test.ts"); await pr.git("commit", "-q", "-m", "Link the test"); }],
  ];

  changes.push(["a submodule that config hides", async () => {
    await pr.git("config", "diff.ignoreSubmodules", "all");
    await pr.git("update-index", "--add", "--cacheinfo", `160000,${reviewed},vendor/dependency`);
    writeFileSync(join(pr.repository, "feature.test.ts"), "expect(limit).toBe(3);\nexpect(limit).toBeGreaterThan(0);\n");
    await pr.git("commit", "-q", "-a", "-m", "Bump the dependency");
  }]);

  const fromTests = (name: string) => name === "a test that code imports from outside the folder hedge runs in";
  changes.push(["a test that code imports from outside the folder hedge runs in", () => pr.commit("tests/deep.test.ts", "export const deepest = 0;\n")]);

  for (const [name, change] of changes) {
    await pr.git("reset", "-q", "--hard", reviewed);
    await change();
    const gate = fromTests(name) ? await pr.hedgeIn(join(pr.repository, "tests"), "gate") : await pr.hedge("gate");
    expect([name, gate.code]).toEqual([name, 1]);
    expect(gate.output).toContain(`review: HEAD not reviewed, last review covered ${reviewed.slice(0, 7)}`);
  }
  expect((await pr.hedge("review-start", "--scope", "final", "--base", reviewed)).output).toContain(`"round":"final"`);
});

test("a merge that changes code while it resolves the base keeps HEAD unreviewed, even from a subdirectory with relative diffs", async () => {
  const pr = await checkout();
  await pr.commit("shared.txt", "feature\n");
  const subdirectory = join(pr.repository, "docs");
  mkdirSync(subdirectory);
  await pr.commit("docs/readme.md", "docs\n");
  const reviewed = await reviewHead(pr);
  await pr.advanceBase("shared.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "origin/main");
  writeFileSync(join(pr.repository, "shared.txt"), "resolved\n");
  await pr.git("commit", "-q", "-a", "--no-edit");
  await pr.git("config", "diff.relative", "true");

  const gate = await pr.hedgeIn(subdirectory, "gate");

  expect(gate.code).toBe(1);
  expect(gate.output).toContain("review: HEAD not reviewed");
  expect(existsSync(join(pr.pullRequest, "carried"))).toBe(false);

  const merge = await pr.git("rev-parse", "HEAD");
  mkdirSync(join(pr.pullRequest, "carried"));
  writeFileSync(join(pr.pullRequest, "carried", `${merge}.json`), JSON.stringify({ commit: merge, from: reviewed, merges: [merge] }));
  await pr.commit("shared.txt", "fixed\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", merge)).rejects.toThrow("Final read base must be");
});

test("a merge of another branch keeps HEAD unreviewed even without conflicts", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.git("checkout", "-q", "-b", "other", "main");
  await pr.commit("other.txt", "unreviewed\n");
  await pr.git("checkout", "-q", "feature");
  await pr.git("merge", "-q", "--no-edit", "other");

  expect((await pr.hedge("gate")).code).toBe(1);
});

test("a checkout without a remote of the PR's repository carries nothing forward", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.advanceBase("base.txt", "base\n");
  await pr.git("remote", "set-url", "origin", "https://github.com/someone/fork.git");
  await pr.git("merge", "-q", "--no-edit", "origin/main");

  expect((await pr.hedge("gate")).code).toBe(1);
});

test("an override and a gap acceptance need the user's words from the T3 thread they name, kept with the question they answer", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  const answer = `2026-10-24 "Run one more round"`;
  const question = "Run one more review round? example/product#42: round 7 found two new bugs.";

  await expect(pr.hedge("review-start", "--commit", head.slice(0, 8), "--override", `2026-10-24 the user said to ship everything autonomously`, "--thread", "thread-1")).rejects.toThrow("with the date they gave it");
  pr.env.T3CODE_THREAD_ID = undefined;
  await expect(pr.hedge("review-start", "--override", answer)).rejects.toThrow("--thread");
  pr.env.T3CODE_THREAD_ID = "thread-1";
  await expect(pr.hedge("review-start", "--override", answer)).rejects.toThrow("not in a message of the user's in thread thread-1");

  pr.choose("Run one more round (Recommended)", question);
  await expect(pr.hedge("review-start", "--override", answer, "--thread", "thread-1")).rejects.toThrow("not in a message of the user's in thread thread-1");
  expect((await pr.hedge("review-start", "--commit", head.slice(0, 8), "--override", `2026-10-24 "Run one more round (Recommended)"`, "--thread", "thread-1")).code).toBe(0);
  const round = JSON.parse(readFileSync(join(pr.pullRequest, "reviews/1/round.json"), "utf8"));
  expect(round).toMatchObject({ commit: head, decision: { mark: "👤" } });
  expect(ledgerDecisions(pr)).toMatchObject([{ id: round.decision.id, class: "review", question, answer: `2026-10-25 "Run one more round (Recommended)"`, where: { thread: "mcp:thread-1", message: "request-1:0" } }]);

  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.chooseGap("prod-shape", "No production read access", "Accept the gap (Recommended)");
  expect((await acceptGap(pr, "prod-shape", "--words", `2026-10-25 "Accept the gap (Recommended)" for prod-shape on #42`, "--thread", "thread-1")).code).toBe(0);
  expect(ledgerDecisions(pr).at(-1)).toMatchObject({ class: "proof-gap", effect: "accept", question: "Accept the prod-shape gap? example/product#42: No production read access", where: { message: "request-2:0" } });
});

test("the gate fails until the owed proofs are recorded, and a recorded none prints its reason", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);

  const unrecorded = await pr.hedge("gate");
  expect(unrecorded.code).toBe(1);
  expect(unrecorded.output).toContain("owed proofs: not recorded");

  await pr.hedge("require", "--none", "--reason", "docs only");
  const none = await pr.hedge("gate");
  expect(none.code).toBe(0);
  expect(none.output).toContain("owed proofs: none (docs only)");
  expect(none.output.split("\n").at(-1)).toBe("gate: pass (kinds: none; review: round 1 by gpt-6.1-sol; CI: green; judge: pass by judge-under-test)");

  await pr.hedge("require", "--kinds", "live-run");
  const owed = await pr.hedge("gate");
  expect(owed.code).toBe(1);
  expect(owed.output).toContain("live-run: missing");
});

test("an owed-proofs record from an older engine that owes a retired kind holds the gate until require records the owed proofs again", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "live-run");
  const required = join(pr.pullRequest, "required.json");
  writeFileSync(required, JSON.stringify({ ...JSON.parse(readFileSync(required, "utf8")), kinds: ["dev-observed"] }));
  const held = await pr.hedge("gate");
  await pr.hedge("require", "--kinds", "live-run");
  const replaced = await pr.hedge("gate");
  expect([held.code, replaced.code, replaced.output.includes("live-run: missing"), replaced.output.includes("dev-observed")]).toEqual([1, 1, true, false]);
});

test("empty evidence and empty findings are refused, and finishing a round names its reviewer", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  writeFileSync(join(pr.repository, "empty.log"), "");
  await expect(pr.hedge("save", "--kind", "live-run", "empty.log")).rejects.toThrow("is empty");

  await pr.hedge("review-start", "--scope", "full");
  writeFileSync(join(pr.repository, "findings.md"), "\n");
  await expect(pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md")).rejects.toThrow("is empty");
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await expect(pr.hedge("review-finish", "--round", "1", "findings.md")).rejects.toThrow("--reviewer is required");
});

test("saved evidence is kept by content under the commit, a UI walk keeps only screenshots, and reuse needs earlier evidence and a reason", async () => {
  const pr = await checkout();
  const proved = await pr.commit("feature.txt", "new\n");
  writeFileSync(join(pr.repository, "run.log"), "GET /feature 200\n");
  writeFileSync(join(pr.repository, "capture.png"), "Authorization: Bearer invented-token");
  writeFileSync(join(pr.repository, "greeting.png"), Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("pixels")]));

  const saved = (await pr.hedge("save", "--kind", "live-run", "run.log", "run.log")).output.split("\n");
  expect(saved).toHaveLength(2);
  expect(saved[0]).toBe(saved[1]);
  expect(saved[0]).toMatch(new RegExp(`^${pr.pullRequest}/${proved}/live-run/[0-9a-f]{64}\\.log$`));
  expect(statSync(saved[0]!).mode & 0o777).toBe(0o600);
  await expect(pr.hedge("save", "--kind", "ui-walk", "capture.png")).rejects.toThrow("only screenshots");
  expect((await pr.hedge("save", "--kind", "ui-walk", "greeting.png")).code).toBe(0);
  await expect(pr.hedge("save", "--kind", "smoke", "run.log")).rejects.toThrow("Unknown proof kind smoke");
  expect((await pr.hedge("path")).output).toBe(join(pr.pullRequest, proved));

  await pr.commit("feature.txt", "fixed\n");
  await expect(pr.hedge("save", "--kind", "live-run", "--reuse-from", proved.slice(0, 8))).rejects.toThrow("--reason is required");
  await expect(pr.hedge("save", "--kind", "prod-shape", "--reuse-from", proved.slice(0, 8), "--reason", "same query")).rejects.toThrow(`${proved.slice(0, 7)} has no prod-shape evidence to reuse`);
  await expect(pr.hedge("save", "--kind", "live-run", "--reuse-from", "HEAD", "--reason", "same")).rejects.toThrow("That commit is HEAD");
  expect((await pr.hedge("save", "--kind", "live-run", "--reuse-from", proved.slice(0, 8), "--reason", "the fix renames a local variable")).code).toBe(0);
  expect(readdirSync(join(pr.pullRequest, "reused/live-run"))).toEqual([`${await pr.git("rev-parse", "HEAD")}.json`]);
});

test("a standing rule from the user's guides accepts its kind's gaps until its date, and a quote of their instructions is no acceptance", async () => {
  const pr = await checkout();
  const rule = "Until 2026-11-02, I accept each owed Prod shape gap.";
  writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `# Standing rules\n\n- ${rule} Record it with \`hedge proof standing --kind prod-shape --until 2026-11-02 --rule "${rule}"\`.\n`);
  writeFileSync(join(pr.home, ".agents/guides/skill-settings.md"), "- Sandbox: it has no test user yet, so record its walk as a gap.\n");
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");

  await expect(pr.hedge("standing", "--kind", "prod-shape", "--until", "2026-11-02", "--rule", "The user accepts every gap of every kind forever")).rejects.toThrow("word for word");
  await expect(pr.hedge("standing", "--kind", "prod-shape,review,judge", "--until", "2026-11-02", "--rule", rule)).rejects.toThrow("A standing rule no longer takes review. A review round past the cap needs the user's --override");
  await expect(pr.hedge("standing", "--kind", "prod-shape", "--until", "2099-01-01", "--rule", rule)).rejects.toThrow("word for word");
  await expect(acceptGap(pr, "prod-shape", "--words", `2026-10-25 The guide says: "${rule}"`)).rejects.toThrow("quotes the user's instructions");
  await expect(acceptGap(pr, "prod-shape", "--words", `2026-10-25 "Per my skill settings, sandbox: it has no test user yet, so record its walk as a gap"`)).rejects.toThrow("quotes the user's instructions");
  await pr.hedge("standing", "--kind", "prod-shape", "--until", "2026-11-02", "--rule", rule);
  expect((await pr.hedge("standing")).output.split("\n").map((line) => JSON.parse(line))).toMatchObject([{ kind: "prod-shape", until: "2026-11-02", rule }]);

  pr.clock.now = new Date("2026-11-01T23:00:00Z");
  const standing = await pr.hedge("gate");
  expect(standing.code).toBe(0);
  expect(standing.output).toContain("accepted by standing rule until 2026-11-02");

  pr.clock.now = new Date("2026-11-02T00:00:00Z");
  expect((await pr.hedge("gate")).code).toBe(3);

  writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), "# Standing rules\n");
  expect(await standingFor(pr.home, "prod-shape", new Date("2026-11-01T23:00:00Z"), "example/product")).toBeUndefined();
});

test("an ungraded PR runs no review round, and a standing rule takes no review", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  const head = await pr.commit("feature.txt", "new\n");
  for (const round of ["1", "2"]) {
    await pr.hedge("review-start", ...(round === "1" ? ["--scope", "full"] : ["--scope", "fixes", "--base", head]));
    await finishRound(pr, round);
  }
  const third = ["review-start", "--scope", "fixes", "--base", head];
  pr.pullRequestState({ body: ungradedBody });

  await expect(pr.hedge("standing", "--kind", "review", "--until", "2026-11-26", "--rule", "Decide review rounds yourself until the date.")).rejects.toThrow("A standing rule no longer takes review");
  await expect(pr.hedge(...third)).rejects.toThrow("Review level: ungraded: the PR body has no merge-risk callout");
  expect(existsSync(join(pr.pullRequest, "reviews/3"))).toBe(false);
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("at the review budget a supervised thread asks for the user's --override, which runs the round", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const reviewed = await pr.commit("feature.txt", "new\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  const fixes = await pr.commit("feature.txt", "fix 1\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed);
  await finishRound(pr, "2");
  const second = await pr.commit("feature.txt", "fix 2\n");
  await pr.hedge("review-start", "--scope", "final", "--base", fixes);
  await finishRound(pr, "final-1");
  await pr.commit("feature.txt", "fix 3\n");
  const fifth = ["review-start", "--scope", "fixes", "--base", fixes];
  const stop = /The review budget of 3 reads at review level medium is spent\. Stop here, or ask the user for one --override read instead of closing and recreating the PR/;

  await expect(pr.hedge(...fifth)).rejects.toThrow(stop);
  expect(ledgerDecisions(pr)).toEqual([]);
  await expect(pr.hedge("show", "--round", "3")).rejects.toThrow("reviews/3 has no reservation");
  pr.choose("Run one more round");
  expect((await pr.hedge(...fifth, "--override", `2026-11-14 "Run one more round"`, "--thread", "thread-1")).code).toBe(0);
});

test("the review budget sets where the loop stops without the user's --override", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  for (const round of ["1", "2", "3"]) {
    await pr.hedge("review-start", ...(round === "1" ? ["--scope", "full"] : ["--scope", "fixes", "--base", head]));
    await finishRound(pr, round);
  }
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", head)).rejects.toThrow("The review budget of 3 reads at review level medium is spent");
  await pr.commit("feature.txt", "fixed\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", head)).rejects.toThrow("The review budget of 3 reads at review level medium is spent");
});

test("an answer recorded on one round or PR cannot be reused on another", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  const answer = `2026-10-25 "Run one more round"`;
  pr.choose("Run one more round");
  await pr.hedge("review-start", "--scope", "full", "--override", answer, "--thread", "thread-1");
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await pr.commit("feature.txt", "fixed\n");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", head, "--override", answer, "--thread", "thread-1")).rejects.toThrow("already recorded as decision");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", head, "--override", `2026-10-25 "Run one more round" for round 2`, "--thread", "thread-1")).rejects.toThrow("Ask the user again");

  const accept = `2026-10-25 "Accept the gap"`;
  for (const kind of ["prod-shape", "cross-version"]) {
    await pr.hedge("gap", "--kind", kind, "--reason", "No sandbox");
    pr.chooseGap(kind, "No sandbox");
    expect((await acceptGap(pr, kind, "--words", accept)).code).toBe(0);
  }
  await expect(acceptGap(pr, "prod-shape", "--words", accept)).rejects.toThrow("already recorded as decision");
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--words", accept)).rejects.toThrow("does not name example/product#43");
});

test("evidence counts at HEAD, across a clean base merge, or reused with a reason, and older evidence alone is missing", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--kinds", "live-run");
  writeFileSync(join(pr.repository, "run.log"), "GET /feature 200\n");
  await pr.hedge("save", "--kind", "live-run", "run.log");
  const proved = await pr.git("rev-parse", "HEAD");
  await pr.advanceBase("base.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "origin/main");

  expect((await pr.hedge("gate")).output).toContain(`live-run: evidence of ${proved.slice(0, 7)} carried across 1 clean merge(s) of the base`);

  await pr.commit("feature.txt", "fixed\n");
  expect((await pr.hedge("gate")).output).toContain(`live-run: missing at HEAD; the newest evidence is at ${proved.slice(0, 7)}`);

  await pr.hedge("save", "--kind", "live-run", "--reuse-from", proved.slice(0, 8), "--reason", "the fix renames a local variable");
  expect((await pr.hedge("gate")).output).toContain(`live-run: evidence reused from ${proved.slice(0, 7)}: the fix renames a local variable`);
});

test("the gate reads CI on HEAD, and a ci gap stands in where CI cannot run", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");

  pr.ci([{ name: "test", bucket: "fail" }, { name: "lint", bucket: "pass" }]);
  const red = await pr.hedge("gate");
  expect(red.code).toBe(1);
  expect(red.output).toContain("ci: red, failing: test");

  pr.ci([{ name: "test", bucket: "pending" }]);
  expect((await pr.hedge("gate")).output).toContain("ci: pending");

  pr.ci([{ name: "test", bucket: "pass" }]);
  pr.githubHead("b".repeat(40));
  const unpushed = await pr.hedge("gate");
  expect(unpushed.code).toBe(1);
  expect(unpushed.output).toContain(`${head.slice(0, 7)} is not the PR's head on GitHub`);
  pr.githubHead(undefined);

  pr.ci("none");
  await pr.hedge("gap", "--kind", "ci", "--reason", "Fork CI cannot create its GitHub App token");
  expect((await pr.hedge("gate")).code).toBe(3);
  pr.chooseGap("ci", "Fork CI cannot create its GitHub App token");
  await acceptGap(pr, "ci");
  const accepted = await pr.hedge("gate");
  expect(accepted.code).toBe(0);
  expect(accepted.output.split("\n").at(-1)).toBe("gate: pass (kinds: none; review: round 1 by gpt-6.1-sol; CI: gap accepted; judge: pass by judge-under-test)");
});

test("require records the author family of the session, and refuses a family that contradicts it or changes", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");

  await expect(pr.hedge("require", "--none", "--reason", "docs only", "--author", "gpt")).rejects.toThrow("this session is claude");
  await pr.hedge("require", "--none", "--reason", "docs only");
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "required.json"), "utf8"))).toMatchObject({ author: "claude" });

  pr.env.CLAUDE_CODE_SESSION_ID = undefined;
  await expect(pr.hedge("require", "--repo", "example/product", "--pr", "43", "--kinds", "live-run")).rejects.toThrow("--author");
  await expect(pr.hedge("require", "--kinds", "live-run", "--author", "gpt")).rejects.toThrow("written by claude");
  expect((await pr.hedge("require", "--kinds", "live-run")).code).toBe(0);
});

test("one answer accepts the gap of the kind and PR its question names, however the agent words what it answers", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  pr.chooseGap("prod-shape", "No sandbox");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No sandbox");
  expect((await acceptGap(pr, "prod-shape", "--words", `2026-10-25 "Accept the gap" for PR 42`)).code).toBe(0);
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--words", `2026-10-25 "Accept the gap" for PR 43`)).rejects.toThrow("does not name example/product#43");
});

test("a refusal never reads as an acceptance: the quote must be the user's whole message", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  pr.chooseGap("prod-shape", "No sandbox", "Do not accept the gap.");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No sandbox");
  await expect(acceptGap(pr, "prod-shape", "--words", `2026-10-25 "accept the gap."`)).rejects.toThrow("Quote their whole answer");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow(`The user chose "Do not accept the gap.", which does not accept the gap`);
});

test("a standing rule the user narrows keeps only the kinds and the date its current command names", async () => {
  const pr = await checkout();
  const rule = "I accept each owed Prod shape gap and decide nothing else.";
  const guide = (kinds: string, until: string) => writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `- ${rule} \`hedge proof standing --kind ${kinds} --until ${until}\n  --rule "${rule}"\`\n`);
  guide("prod-shape,cross-version", "2026-11-26");
  expect((await pr.hedge("standing", "--kind", "prod-shape,cross-version", "--until", "2026-11-26", "--rule", rule)).code).toBe(0);
  expect(await standingFor(pr.home, "cross-version", new Date("2026-11-10T12:00:00Z"), "example/product")).toMatchObject({ until: "2026-11-26" });

  guide("prod-shape", "2026-11-05");
  expect(await standingFor(pr.home, "cross-version", new Date("2026-11-04T12:00:00Z"), "example/product")).toBeUndefined();
  expect(await standingFor(pr.home, "prod-shape", new Date("2026-11-04T12:00:00Z"), "example/product")).toMatchObject({ kind: "prod-shape" });
  expect(await standingFor(pr.home, "prod-shape", new Date("2026-11-10T12:00:00Z"), "example/product")).toBeUndefined();
});

test("a scoped standing rule accepts only in its repositories, and only while the user's command gives it that scope", async () => {
  const pr = await checkout();
  const rule = "Until 2026-11-26, in example/product, accept a live-run gap that only a billable run from main can prove.";
  const guide = (scope: string) => writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `- \`hedge proof standing --kind live-run --until 2026-11-26 ${scope}--rule "${rule}"\`\n`);
  guide("--repositories example/product ");
  for (const scope of [[], ["--repositories", "example/other"], ["--repositories", "someone/product"], ["--repositories", "example/product,example/other"]]) {
    await expect(pr.hedge("standing", "--kind", "live-run", "--until", "2026-11-26", ...scope, "--rule", rule)).rejects.toThrow("word for word");
  }
  expect((await pr.hedge("standing", "--kind", "live-run", "--until", "2026-11-26", "--repositories", "example/product", "--rule", rule)).code).toBe(0);
  const at = new Date("2026-11-18T12:00:00Z");
  expect(await standingFor(pr.home, "live-run", at, "example/product")).toMatchObject({ repositories: ["example/product"] });
  expect(await standingFor(pr.home, "live-run", at, "Example/PRODUCT")).toBeDefined();
  for (const other of ["example/other", "someone/product", "example/product-fork"]) expect(await standingFor(pr.home, "live-run", at, other)).toBeUndefined();

  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "live-run");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "only a billable run from main proves it");
  expect((await pr.hedge("gate")).output).toContain("accepted by standing rule until 2026-11-26 for example/product");

  const path = join(pr.home, ".local/state/hedge/proof/standing.json");
  const recorded = readFileSync(path, "utf8");
  writeFileSync(path, JSON.stringify(JSON.parse(recorded).map(({ repositories: _, ...rest }: Record<string, unknown>) => rest)));
  for (const repository of ["example/product", "example/other"]) expect(await standingFor(pr.home, "live-run", at, repository)).toBeUndefined();
  writeFileSync(path, recorded);
  guide("--repositories example/other ");
  expect(await standingFor(pr.home, "live-run", at, "example/product")).toBeUndefined();
  guide("");
  expect(await standingFor(pr.home, "live-run", at, "example/product")).toBeUndefined();
});

test("reuse of reused evidence points at the commit that holds the files", async () => {
  const pr = await checkout();
  const first = await pr.commit("feature.txt", "new\n");
  writeFileSync(join(pr.repository, "run.log"), "GET /feature 200\n");
  await pr.hedge("save", "--kind", "live-run", "run.log");
  const second = await pr.commit("feature.txt", "renamed\n");
  await pr.hedge("save", "--kind", "live-run", "--reuse-from", first, "--reason", "a rename");
  const third = await pr.commit("feature.txt", "renamed again\n");
  expect((await pr.hedge("save", "--kind", "live-run", "--reuse-from", second, "--reason", "another rename")).code).toBe(0);
  expect(JSON.parse(readFileSync(join(pr.pullRequest, `reused/live-run/${third}.json`), "utf8"))).toMatchObject({ from: first });
});

test("stray entries in reviews/ are ignored, and findings already in the round finish it", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  await pr.hedge("review-start", "--scope", "full");
  writeFileSync(join(pr.pullRequest, "reviews/notes.md"), "scratch\n");
  mkdirSync(join(pr.pullRequest, "reviews/briefs"));
  const findings = join(pr.pullRequest, "reviews/1/findings.md");
  writeFileSync(findings, "No findings.\n");

  expect((await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", findings)).code).toBe(0);
  markPanel(pr, "1");
  await pr.hedge("require", "--none", "--reason", "docs only");
  expect((await pr.hedge("gate")).code).toBe(0);

  await pr.commit("feature.txt", "fixed\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", head)).output).toContain(`"round":"final"`);
});

test("round 1 reviews the full diff and takes no base", async () => {
  const pr = await checkout();
  const base = await pr.commit("feature.txt", "new\n");
  await pr.commit("feature.txt", "more\n");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", base)).rejects.toThrow("Round 1 is --scope full");
  expect(existsSync(join(pr.pullRequest, "reviews/1"))).toBe(false);
});

test("the gate fails while a finding has no answer, and respond refuses answers that skip a finding", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await pr.hedge("review-start", "--scope", "full");
  writeFileSync(join(pr.repository, "findings.md"), "- major | feature.txt:1 | the greeting is wrong | anchor: new\n- low, feature.txt:1, a nit | anchor: new\n");
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  markPanel(pr, "1");
  await pr.commit("feature.txt", "fixed\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", head);
  await finishRound(pr, "2");

  const unanswered = await pr.hedge("gate");
  expect(unanswered.code).toBe(1);
  expect(unanswered.output).toContain("review: round 1 has unanswered findings 1, 2");
  expect(unanswered.output).toContain("review: round 2 has unanswered findings 1");

  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the greeting is right now.\n");
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("Answer findings 2");
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the greeting is right now.\n2. rejected: the nit names a test fixture.\n");
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  writeFileSync(join(pr.repository, "responses.md"), "1. Rejected: the finding repeats round 1.\n");
  await pr.hedge("respond", "--round", "2", "responses.md");
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("an accepted ci gap never waives a commit that is not the PR's head on GitHub", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.ci("none");
  await pr.hedge("gap", "--kind", "ci", "--reason", "Fork CI cannot create its GitHub App token");
  pr.chooseGap("ci", "Fork CI cannot create its GitHub App token");
  await acceptGap(pr, "ci");
  expect((await pr.hedge("gate")).code).toBe(0);

  pr.githubHead("b".repeat(40));
  const unpushed = await pr.hedge("gate");
  expect(unpushed.code).toBe(1);
  expect(unpushed.output).toContain("is not the PR's head on GitHub (bbbbbbb); push it");
});

test("the gate reads the checks and statuses of the commit itself, every page, and the PR head again before it passes", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.ci("none");
  pr.ci([{ name: "test", bucket: "pass" }], "c".repeat(40));
  const elsewhere = await pr.hedge("gate");
  expect(elsewhere.code).toBe(1);
  expect(elsewhere.output).toContain("ci: none");
  expect(pr.githubCalls()).toContainEqual(expect.stringMatching(new RegExp(`^api --paginate repos/example/product/commits/${head}/check-runs`)));
  expect(pr.githubCalls()).toContainEqual(expect.stringMatching(new RegExp(`^api --paginate repos/example/product/commits/${head}/statuses`)));

  pr.ci([{ name: "test", bucket: "pass" }], head);
  pr.statuses([{ context: "deploy", state: "failure" }, { context: "deploy", state: "success" }], head);
  expect((await pr.hedge("gate")).output).toContain("ci: red, failing: deploy");
  pr.statuses([{ context: "deploy", state: "success" }, { context: "deploy", state: "failure" }], head);
  expect((await pr.hedge("gate")).code).toBe(0);

  pr.githubHead(undefined, "d".repeat(40));
  const moved = await pr.hedge("gate");
  expect(moved.code).toBe(1);
  expect(moved.output).toContain("head: the PR head moved to ddddddd while the gate read CI");
});

test("respond and review-finish take the id of the final read review-start printed, so a retry never lands on a later read", async () => {
  const pr = await checkout();
  const reviewed = await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.commit("feature.txt", "fix 1\n");
  const first = JSON.parse((await pr.hedge("review-start", "--scope", "final", "--base", reviewed)).output);
  expect(first).toMatchObject({ round: "final", id: "final-1" });
  writeFileSync(join(pr.repository, "findings.md"), "- low, feature.txt:1, a nit | anchor: fix 1\n");
  await expect(pr.hedge("review-finish", "--round", "final", "--reviewer", "gpt-6.1-sol", "findings.md")).rejects.toThrow("final-<n>");
  await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");
  const fixed = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "fix 2\n");
  expect(JSON.parse((await pr.hedge("review-start", "--scope", "final", "--base", fixed)).output)).toMatchObject({ id: "final-2" });

  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the nit is gone.\n");
  expect((await pr.hedge("respond", "--round", "final-1", "responses.md")).output).toBe(join(pr.pullRequest, "reviews/final-1/responses.md"));
  expect(existsSync(join(pr.pullRequest, "reviews/final-2/responses.md"))).toBe(false);
});

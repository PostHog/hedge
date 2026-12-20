import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, hubAt, inMode, reviewJson, settings, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const criticalPaths = `## Critical path prefixes

Glob-style, relative to the repo root. These are the paths where a bug can drop, duplicate, misroute or stop messages or events.

\`\`\`
nodejs/src/cdp/consumers/**
nodejs/src/cdp/services/hog-executor.service*.ts
nodejs/src/cdp/services/hogflows/**
nodejs/src/cdp/utils.ts
products/workflows/backend/services/**
\`\`\`

Adjacent to the critical set. A change there can still alter what the critical code does:

- \`nodejs/src/cdp/templates/_destinations/** (other leaf destinations)\`
- \`products/cdp/backend/internal_events.py\`

> A quoted block of the list:
>
> \`\`\`
> services/billing/**
> \`\`\`

\`\`\`\`
services/ledger/**
\`\`\`
services/export/**
\`\`\`\`

Older notes, kept out of the list:

nodejs/src/cdp/templates/registry.ts
products/cdp/backend/internal_events.py
`;

const clean = (path: string) => `FINDINGS:\n(none)\nCOVERED: ${path}\n`;
const refusal = (run: Promise<unknown>) => run.then(() => "ran", (error: Error) => error.message);

async function pullRequestChanging(path: string, { tier = "non-critical", grade = "medium", list = true } = {}) {
  const pr = await checkout();
  inMode(pr, "full");
  if (list) {
    writeFileSync(join(pr.home, "critical-paths.md"), criticalPaths);
    pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.criticalPathFiles": "example/product=critical-paths.md" });
  }
  pr.pullRequestState({ body: graded(tier, grade) });
  mkdirSync(join(pr.repository, dirname(path)), { recursive: true });
  await pr.commit(path, "send\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", clean(path)) };
}

async function readTo(pr: Checkout, path: string, reads: number) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  let base = await pr.git("rev-parse", "HEAD");
  for (let read = 1; read < reads; read++) {
    await pr.commit(path, `send ${read}\n`);
    expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await pr.commit(path, "send past the cap\n");
  return ["review", "--scope", "final", "--base", base];
}

const highPanel = ["fresh-eyes", "correctness", "risk", "security"];
const lensesOf = (output: string) => reviewJson(output).lenses.map(({ name }: { name: string }) => name);
const level = async (pr: Checkout) => (await pr.hedge("level")).output.split("\n")[0]!;

test.each([
  ["a glob in the fenced block of the critical-path list", "nodejs/src/cdp/consumers/event-consumer.ts"],
  ["a starred file glob of the list", "nodejs/src/cdp/services/hog-executor.service.ts"],
  ["a glob in a fenced block inside a quote", "services/billing/charge.ts"],
  ["a glob after a shorter marker inside a longer fence", "services/export/run.ts"],
  ["a test file under a glob of the list", "nodejs/src/cdp/consumers/event-consumer.test.ts"],
  ["a production path segment that names a guard", "packs/guards/lib/merge.ts"],
  ["a production file name that names a token", "src/auth/refresh.ts"],
  ["a listed path whose name git quotes", "nodejs/src/cdp/consumers/évent-consumer.ts"],
  ["a production path in another case", "src/Auth/Refresh.ts"],
])("%s makes the PR a danger PR: one more read than its level and the high panel", async (_, path) => {
  const { pr } = await pullRequestChanging(path);
  expect(await level(pr)).toStartWith("Review level: medium with a danger read (");

  expect(lensesOf((await pr.hedge("review")).output)).toEqual(highPanel);
});

test.each([
  ["a path the list names only in its prose", "products/cdp/backend/internal_events.py"],
  ["a prose path with a note after it", "nodejs/src/cdp/templates/_destinations/slack.ts"],
  ["a test file whose name holds a danger word", "src/feature/token.test.ts"],
  ["a path outside the list with no danger word", "nodejs/src/cdp/templates/registry.ts"],
])("%s leaves the PR at its level", async (_, path) => {
  const { pr } = await pullRequestChanging(path);
  expect(await level(pr)).toStartWith("Review level: medium (");
  expect(lensesOf((await pr.hedge("review")).output)).toEqual(["correctness", "risk", "fresh-eyes"]);
});

test("a PR at Tier critical is a danger PR, also when its level is set lower", async () => {
  const { pr } = await pullRequestChanging("src/feature/greeting.ts", { tier: "critical", list: false });
  expect((await pr.hedge("level", "set", "medium", "--reason", "the intake sets medium")).code).toBe(0);
  expect(await level(pr)).toStartWith("Review level: medium with a danger read (");
});

test("a danger PR gets one more read than its level, and the refusal past it names the danger read", async () => {
  const path = "nodejs/src/cdp/consumers/event-consumer.ts";
  const { pr } = await pullRequestChanging(path);
  const next = await readTo(pr, path, 4);
  const refused = await refusal(pr.hedge(...next));
  expect(refused).toStartWith("The review budget of 4 reads at review level medium with a danger read is spent");
});

test("the pin keeps the danger the first read found, and a later commit cannot add or drop it", async () => {
  const { pr } = await pullRequestChanging("src/feature/greeting.ts");
  await readTo(pr, "src/feature/greeting.ts", 1);
  mkdirSync(join(pr.repository, "src/auth"), { recursive: true });
  await pr.commit("src/auth/token.ts", "token\n");
  expect(await level(pr)).toStartWith("Review level: medium (");
  expect(await level(pr)).toContain("pinned at the PR's first read");

  const danger = await pullRequestChanging("src/auth/token.ts");
  await readTo(danger.pr, "src/auth/token.ts", 1);
  expect(await level(danger.pr)).toStartWith("Review level: medium with a danger read (");
});

test("a list the setting names but that cannot be read stops the read and names the file", async () => {
  const { pr } = await pullRequestChanging("src/feature/greeting.ts");
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.criticalPathFiles": "example/product=missing.md" });
  expect(await refusal(pr.hedge("review"))).toContain("Cannot read the critical-path file");
});

test("a danger review checks the contract and asks for evidence of each control", async () => {
  const { pr, reviewer } = await pullRequestChanging("packs/guards/lib/merge.ts");
  expect(lensesOf((await pr.hedge("review")).output)).toEqual(highPanel);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const prompts = reviewer.prompts().map((prompt) => prompt.replace(/\s+/g, " "));
  const lens = (name: string) => prompts.find((prompt) => prompt.includes(`Lens: ${name} `));
  expect(lens("Correctness")).toContain("check accepted and rejected cases beyond the fixtures");
  expect(lens("Risk")).toContain("cite the expected control and the observed behavior");
  expect(lens("Security")).toContain("follow the same identity and permissions across each step");
  expect(lens("Security")).toContain("verify validation and encoding at the point of use");
  for (const name of ["Risk", "Security"]) {
    expect(lens(name)).toContain("report the missing evidence as a minor in FINDINGS");
    expect(lens(name)).toContain("name the operation and the outcome that lacks evidence");
  }
});

test("the help of review, review-start and level names what makes a danger PR and what it gets", async () => {
  const pr = await checkout();
  for (const command of ["review", "review-start", "level"]) {
    const help = (await pr.hedge(command, "--help")).output.replace(/\s+/g, " ");
    expect(help).toContain("A danger PR gets one more read than its level and the high panel");
    expect(help).toContain("the Tier is critical, a changed production file has a path segment with guard, scrub, redact, sanit, pars, auth, permission, secret, token, send, delete or purge in it, or a changed file matches a glob in a code block of the critical-path file");
    expect(help).toContain("The first read pins the danger read with the level");
  }
});

test("a rename of a danger file to a plain name keeps the PR a danger PR", async () => {
  const { pr } = await pullRequestChanging("src/auth/token.ts");
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(pr.repository, "src/feature"), { recursive: true });
  await pr.git("mv", "src/auth/token.ts", "src/feature/greeting.ts");
  await pr.git("commit", "-q", "-m", "Rename the token file");
  expect(await level(pr)).toStartWith("Review level: medium with a danger read (");
});

test("a first read from a subfolder, with diff.relative set, still sees the whole repository's changes", async () => {
  const { pr } = await pullRequestChanging("src/auth/refresh.ts");
  await pr.git("config", "diff.relative", "true");
  expect((await pr.hedgeIn(join(pr.repository, "src/auth"), "level")).output).toStartWith("Review level: medium with a danger read (");
});

test("a danger pin stays when a later commit takes the danger file out of the PR", async () => {
  const { pr } = await pullRequestChanging("src/auth/token.ts");
  await readTo(pr, "src/auth/token.ts", 1);
  await pr.git("rm", "-q", "src/auth/token.ts");
  await pr.commit("feature.ts", "plain\n");
  expect(await level(pr)).toStartWith("Review level: medium with a danger read (");
});

test("a danger read that another command pins while a review resolves the level fails the review and names the danger read", async () => {
  const { pr } = await pullRequestChanging("src/feature/greeting.ts");
  const hub = hubAt(pr);
  inMode(pr, "full");
  hub.state.afterRead = () => {
    const round = join(pr.pullRequest, "reviews/final-1");
    mkdirSync(round, { recursive: true });
    writeFileSync(join(round, "round.json"), JSON.stringify({ startedAt: "2026-10-25T11:00:00.000Z", pin: { level: "medium", source: "derived: merge-risk grade medium, Tier non-critical", danger: true } }));
    hub.state.afterRead = undefined;
  };
  expect(await refusal(pr.hedge("review"))).toStartWith("The review level of example/product#42 is medium with a danger read now: another command set or pinned it while this one resolved medium. Run this command again");
  expect(existsSync(join(pr.pullRequest, "reviews/1"))).toBe(false);
});

test("a danger PR at review level low gets the high panel, not the combined lens", async () => {
  const { pr } = await pullRequestChanging("src/auth/refresh.ts", { grade: "low" });
  expect(await level(pr)).toStartWith("Review level: low with a danger read (");
  expect(lensesOf((await pr.hedge("review")).output)).toEqual(highPanel);
});

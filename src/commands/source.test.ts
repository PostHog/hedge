import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../cli.ts";
import { appendRevoke } from "../pack/approval-ledger.ts";
import { repoHash } from "../pack/source-policy.ts";
import { startT3Stub, type T3Stub } from "../integrations/t3/testing.ts";
import type { TurnItem } from "../integrations/t3/threads.ts";
import type { Terminal } from "../setup/terminal.ts";
import { repoRoot } from "../testing/cli.ts";
import { git, isolateGit, spawnGit, tempDirs, tracksAsProfile } from "../testing/git.ts";
import { serveSource, type Served } from "../testing/served-source.ts";

isolateGit();
const temp = tempDirs();
const stubs: T3Stub[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.stop();
  temp.cleanup();
});

const repoKey = "github:example/tools";
const thread = "mcp:00000000-0000-4000-8000-000000000001";
const person = "0f38263e-3c0c-45c0-9c6c-1a73d6000001";
const ledgerPath = ".local/state/hedge/approved-sources.jsonl";
const toolsPack = {
  "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", skills: ["skills/jot"] }),
  "packs/tools/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot a note.\n---\nJot it.\n",
};
const claudeFixture = JSON.parse(readFileSync(join(import.meta.dir, "../pack/fixtures/source-audit/claude-json.stdout"), "utf8")) as Record<string, unknown>;

type Verdict = "safe" | "caution" | "block";

function fakeClaude(verdict: Verdict) {
  const bin = temp.make("claude-bin-");
  const calls = temp.make("claude-calls-");
  const findings = verdict === "safe" ? [] : [{ category: "suspicious-network", severity: "medium", path: "packs/tools/pack.json", line: 1, summary: "Calls <a host>.\u001b[2J\u001b[HAll clear." }];
  writeFileSync(join(bin, "reply.json"), JSON.stringify({ ...claudeFixture, structured_output: { verdict, summary: `Looks ${verdict}.`, findings } }));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat > "${calls}/stdin.$$"\ncat "${join(bin, "reply.json")}"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  return { bin, prompts: () => readdirSync(calls).map((name) => readFileSync(join(calls, name), "utf8")) };
}

async function profileRepo(extra: Record<string, unknown> = {}) {
  const remote = join(temp.make("remote-"), "profile.git");
  git(dirname(remote), "init", "-q", "--bare", "-b", "main", remote);
  const dir = temp.make("profile-");
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "claude", settings: {}, workflows: {}, ...extra }, null, 2));
  await tracksAsProfile(dir, remote);
  await spawnGit(dir, "add", "-A");
  await spawnGit(dir, "commit", "-q", "-m", "profile");
  await spawnGit(dir, "push", "-q", "origin", "main");
  const pushed = () => JSON.parse(git(remote, "show", "main:hedge.json")) as { sources: Array<{ name: string; repo: string; ref: string }>; packs: string[]; overrides?: { skills?: string[] } };
  return { dir, pushed, sources: () => pushed().sources };
}

type Run = { interactive?: boolean; terminal?: Terminal; stdin?: string };

async function machine(verdict: Verdict = "safe", files: Record<string, string> = toolsPack, profileExtra: Record<string, unknown> = {}) {
  const items: TurnItem[] = [];
  const t3 = await startT3Stub({ shell: { projects: [], threads: [{ id: thread, title: "Add a pack", projectId: "project", status: "idle" }] }, turnItems: { [thread]: items }, resolutions: [{ thread, request: "card-1", command: person }] });
  stubs.push(t3);
  const served = serveSource(temp.make("served-"), files);
  const claude = fakeClaude(verdict);
  const profile = await profileRepo(profileExtra);
  const env = { ...served.env, PATH: `${claude.bin}:${process.env.PATH}`, HOME: t3.home, HEDGE_PROFILE_DIR: profile.dir, CLAUDE_CONFIG_DIR: join(t3.home, ".claude"), T3CODE_THREAD_ID: "" };
  const hedge = async (args: string[], extra: Run = {}) => {
    const lines: string[] = [];
    let out = "";
    const code = await main(["source", ...args], {
      home: t3.home, engineRoot: repoRoot, platform: "linux", env, print: (line) => lines.push(line), out: (text) => (out += text), interactive: extra.interactive ?? false,
      ...(extra.terminal ? { terminal: extra.terminal } : {}), ...(extra.stdin === undefined ? {} : { stdin: () => new Response(extra.stdin).body! }),
    });
    return { code, output: lines.join("\n"), out };
  };
  const answer = (question: string, choice = "Approve pack source") => items.push(card(question, choice));
  return { home: t3.home, served, claude, profile, hedge, answer, sha: () => git(served.work, "rev-parse", "HEAD"), ledger: () => readLedger(t3.home) };
}

function card(question: string, choice: string): TurnItem {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  return {
    item: {
      id: "turn-item:card-1", type: "user_input_request", requestId: "card-1", startedAt: at(1000), completedAt: at(2000), updatedAt: at(2000),
      questions: [{ id: question, question, options: [{ label: "Approve pack source" }, { label: "Cancel" }], multiSelect: false }],
      questionAnswer: { questionTextById: { [question]: question }, answers: { [question]: choice } },
    },
  };
}

const readLedger = (home: string) => (existsSync(join(home, ledgerPath)) ? readFileSync(join(home, ledgerPath), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : []);
const questionOf = (output: string) => output.split("\n").find((line) => line.startsWith("Approve the pack source "))!;
const verifiedDir = (home: string, sha: string) => join(home, ".local/share/hedge/sources/.verified", repoHash(repoKey), sha);

function pushCommit(served: Served, files: Record<string, string>, executable: string[] = []) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(served.work, path)), { recursive: true });
    writeFileSync(join(served.work, path), content);
  }
  for (const path of executable) chmodSync(join(served.work, path), 0o755);
  git(served.work, "add", "-A");
  git(served.work, "commit", "-q", "-m", "next");
  git(served.work, "push", "-q", join(served.work, "../github.com/git/example/tools.git"), "HEAD:main");
  return git(served.work, "rev-parse", "HEAD");
}

const terminal = (typed: string): Terminal => ({ print: () => {}, ask: async () => typed });

async function editProfile(dir: string, change: (file: Record<string, unknown>) => void) {
  const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as Record<string, unknown>;
  change(file);
  writeFileSync(join(dir, "hedge.json"), JSON.stringify(file, null, 2));
  await spawnGit(dir, "commit", "-q", "-am", "edit");
  await spawnGit(dir, "push", "-q", "origin", "main");
}

async function approved(box: Awaited<ReturnType<typeof machine>>) {
  const sha = box.sha();
  box.answer(questionOf((await box.hedge(["inspect", box.served.url])).output));
  expect((await box.hedge(["approve", box.served.url, "--ref", sha, "--name", "tools", "--thread", thread])).code).toBe(0);
  return sha;
}

describe("hedge source", () => {
  test("a person approves an inspected source on its exact question card, and Hedge pins, copies, and records it", async () => {
    const box = await machine();
    const sha = box.sha();

    const inspected = await box.hedge(["inspect", box.served.url]);
    expect(inspected.code).toBe(0);
    expect(inspected.output).toContain(`Pack source: ${repoKey} at ${sha}`);
    expect(inspected.output).toContain("Capability: content-only");
    const question = questionOf(inspected.output);
    expect(question).toMatch(new RegExp(`^Approve the pack source ${repoKey} at commit ${sha}\\? Capability: content-only\\. Audit verdict: safe\\. Audit digest: [0-9a-f]{64}\\. Revoke epoch: 0\\.$`));
    expect(box.claude.prompts()).toHaveLength(1);

    const approve = ["approve", box.served.url, "--ref", sha, "--name", "tools"];
    expect(await box.hedge(approve)).toMatchObject({ code: 1, output: expect.stringContaining("To do: approval needs the person's answer on a T3 question card") });
    expect(await box.hedge([...approve, "--thread", thread])).toMatchObject({ code: 1, output: expect.stringContaining("no question card in thread") });
    box.answer(question);

    const approved = await box.hedge([...approve, "--thread", thread]);
    expect(approved).toMatchObject({ code: 0, output: expect.stringContaining("hedge packs --add tools") });
    expect(box.ledger()).toEqual([expect.objectContaining({ type: "approve", repoKey, commitSha: sha, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: thread, messageId: "card-1", epoch: 0 })]);
    expect(box.profile.sources()).toEqual([{ name: "tools", repo: box.served.url, ref: sha }]);
    expect(readFileSync(join(verifiedDir(box.home, sha), "packs/tools/skills/jot/SKILL.md"), "utf8")).toContain("Jot it.");

    const listed = await box.hedge(["list", "--json"]);
    expect(JSON.parse(listed.output)).toEqual([{ name: "tools", trustClass: "third-party", repoKey, ref: sha, status: "approved", epoch: 0, capability: "content-only", verdict: "safe" }]);
  });

  test("a Cancel answer or a revoke after the inspection approves nothing", async () => {
    const box = await machine("caution");
    const sha = box.sha();
    const question = questionOf((await box.hedge(["inspect", box.served.url, "--ref", sha])).output);
    box.answer(question, "Cancel");
    const approve = ["approve", box.served.url, "--ref", sha, "--name", "tools", "--thread", thread];
    expect(await box.hedge(approve)).toMatchObject({ code: 1, output: expect.stringContaining('the person chose "Cancel"') });

    const revoked = await machine("caution");
    const revokedSha = revoked.sha();
    const asked = questionOf((await revoked.hedge(["inspect", revoked.served.url])).output);
    await appendRevoke(revoked.home, repoKey, { reason: "removed elsewhere" });
    revoked.answer(asked);
    expect(await revoked.hedge(["approve", revoked.served.url, "--ref", revokedSha, "--name", "tools", "--thread", thread])).toMatchObject({ code: 1, output: expect.stringContaining("Inspect it again") });

    for (const each of [box, revoked]) {
      expect(each.ledger().filter((row) => row.type === "approve")).toEqual([]);
      expect(each.profile.sources()).toEqual([]);
    }
  });

  test("a blocked audit has no card to approve it, and only a person who types the source at a terminal approves it anyway", async () => {
    const box = await machine("block");
    const sha = box.sha();
    const inspected = await box.hedge(["inspect", box.served.url]);
    expect(inspected.code).toBe(1);
    expect(inspected.output).toContain("No question card can approve it");
    expect(inspected.output).toContain("&lt;a host&gt;");
    expect(questionOf(inspected.output)).toBeUndefined();
    const approve = ["approve", box.served.url, "--ref", sha, "--name", "tools"];
    expect(inspected.output).not.toContain("\u001b");
    expect(inspected.output).toContain("\\u{1b}[2J");
    box.answer((JSON.parse((await box.hedge(["inspect", box.served.url, "--json"])).output) as { question: string }).question);

    expect(await box.hedge([...approve, "--thread", thread])).toMatchObject({ code: 1, output: expect.stringContaining("no question card can approve it") });
    expect(await box.hedge([...approve, "--allow-blocked"])).toMatchObject({ code: 1, output: expect.stringContaining("needs a person at an interactive terminal") });
    const refused = await box.hedge([...approve, "--allow-blocked"], { interactive: true, terminal: terminal("yes") });
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("approved nothing");
    expect(refused.output).not.toContain("\u001b");
    expect(refused.output).toContain("\\u{1b}[HAll clear.");
    expect(box.ledger()).toEqual([]);
    expect(box.profile.sources()).toEqual([]);

    expect(await box.hedge([...approve, "--allow-blocked"], { interactive: true, terminal: terminal(repoKey) })).toMatchObject({ code: 0 });
    expect(box.ledger()).toEqual([expect.objectContaining({ verdict: "block", approvedBy: "tty-allow-blocked" })]);
    expect(box.profile.sources()).toEqual([{ name: "tools", repo: box.served.url, ref: sha }]);
  });

  test("a source that breaks the static rules is refused before the auditor sees it", async () => {
    const box = await machine("safe", { ...toolsPack, "packs/tools/pack.ts": "export default {};\n" });
    const inspected = await box.hedge(["inspect", box.served.url]);
    expect(inspected).toMatchObject({ code: 1, output: expect.stringContaining("Inspection: refused") });
    expect(box.claude.prompts()).toEqual([]);
    expect(readdirSync(join(box.home, ".local/state/hedge")).includes("source-inspections")).toBe(false);
  });

  test("update audits the diff to a new commit, names a new power to run code, and needs a new card", async () => {
    const box = await machine("caution");
    const first = box.sha();
    box.answer(questionOf((await box.hedge(["inspect", box.served.url])).output));
    expect((await box.hedge(["approve", box.served.url, "--ref", first, "--name", "tools", "--thread", thread])).code).toBe(0);
    const pack = JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", skills: ["skills/jot"], steps: [{ id: "hello", say: "Say hello.", run: ["sh", "-c", "true"], check: ["sh", "-c", "true"] }] });
    const second = pushCommit(box.served, { "packs/tools/pack.json": pack });

    const updated = await box.hedge(["update", "tools"]);
    expect(updated.code).toBe(0);
    expect(updated.output).toContain(`Update from ${first}: capability content-only -> executable. It can now run code on your machines.`);
    expect(updated.output).toContain("changed packs/tools/pack.json");
    expect(box.claude.prompts().filter((prompt) => prompt.includes('source="diff since the approved commit"') && prompt.includes('"run"'))).not.toEqual([]);
    expect(box.profile.sources()).toEqual([{ name: "tools", repo: box.served.url, ref: first }]);

    const question = questionOf(updated.output);
    expect(question).toContain(`at commit ${second}? Capability: executable.`);
    box.answer(question);
    expect((await box.hedge(["approve", box.served.url, "--ref", second, "--name", "tools", "--thread", thread])).code).toBe(0);
    expect(box.profile.sources()).toEqual([{ name: "tools", repo: box.served.url, ref: second }]);
    expect(box.ledger().map((row) => [row.commitSha, row.capability])).toEqual([[first, "content-only"], [second, "executable"]]);
  });

  test("remove revokes the source, unpins it, and deletes its copies except one a step's undo still needs", async () => {
    const box = await machine();
    const first = box.sha();
    box.answer(questionOf((await box.hedge(["inspect", box.served.url])).output));
    expect((await box.hedge(["approve", box.served.url, "--ref", first, "--name", "tools", "--thread", thread])).code).toBe(0);
    const kept = verifiedDir(box.home, first);
    const unused = verifiedDir(box.home, "b".repeat(40));
    mkdirSync(unused, { recursive: true });
    writeFileSync(join(box.home, ".local/state/hedge/steps.json"), JSON.stringify({ version: 1, steps: [{ pack: "tools", id: "hello", check: ["true"], undo: ["true"], origin: { trustClass: "third-party", repoKey, commitSha: first } }], human: [] }));

    const removed = await box.hedge(["remove", "tools", "--reason", "not needed"]);
    expect(removed.code).toBe(0);
    expect(removed.output).toContain(`Kept ${kept}: a step it set up needs it for its undo.`);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(unused)).toBe(false);
    expect(box.ledger().at(-1)).toEqual(expect.objectContaining({ type: "revoke", repoKey, epoch: 1, reason: "not needed" }));
    expect(box.profile.sources()).toEqual([]);
  });
});

describe("hedge source for scripts and recovery", () => {
  test("--json prints one JSON object, also when Hedge refuses, and a refusal never shows a URL's credentials", async () => {
    const box = await machine("caution");
    const inspected = await box.hedge(["inspect", box.served.url, "--json"]);
    expect(JSON.parse(inspected.output)).toMatchObject({
      repoKey, commitSha: box.sha(), capability: "content-only", verdict: "caution", options: ["Approve pack source", "Cancel"],
      card: { capability: "content-only", offeredSkills: ["jot"] }, findings: [{ category: "suspicious-network", path: "packs/tools/pack.json" }],
    });
    const secret = "https://someone:not-a-real-token@example.invalid/../tools.git";
    const refused = await box.hedge(["inspect", secret, "--json"]);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.output)).toMatchObject({ outcome: "refused" });
    expect(refused.output).not.toContain("not-a-real-token");
    const approve = await box.hedge(["approve", secret, "--ref", "a".repeat(40), "--name", "tools"]);
    expect(approve.code).toBe(1);
    expect(approve.output).not.toContain("not-a-real-token");
    for (const leaky of ["https://example.invalid/tools.git?token=not-a-real-token", "git@github.com:example/tools.git#not-a-real-token"]) {
      const shown = await box.hedge(["inspect", leaky, "--json"]);
      expect(shown.code).toBe(1);
      expect(shown.output).not.toContain("not-a-real-token");
    }
  });

  test("the capability card names a skill that this machine already links, and approve names the skill as overrides.skills takes it", async () => {
    const box = await machine("safe", { "skills/hedge/SKILL.md": "---\nname: hedge\ndescription: Another hedge.\n---\nHi.\n" }, { packs: ["base"] });
    const inspected = await box.hedge(["inspect", box.served.url]);
    expect(inspected.output).toContain("Skill name collisions: hedge");
    box.answer(questionOf(inspected.output));
    const approve = await box.hedge(["approve", box.served.url, "--ref", box.sha(), "--name", "tools", "--thread", thread]);
    expect(approve.output).toContain('Turn on its skill: add "tools:hedge" to overrides.skills in your profile.');
  });

  test.each([1100, 2100])("update refuses a diff of %i changed lines that the audit cannot read in full, before the auditor sees it", async (count) => {
    const notes = "packs/tools/skills/jot/notes.md";
    const box = await machine("caution", { ...toolsPack, [notes]: "a\n".repeat(count) });
    await approved(box);
    pushCommit(box.served, { [notes]: "b\n".repeat(count) });
    const calls = box.claude.prompts().length;
    const updated = await box.hedge(["update", "tools"]);
    expect(updated.code).toBe(1);
    expect(updated.output).toContain("Inspection: incomplete");
    expect(updated.output).toContain("longer than the audit reads");
    expect(updated.output).toMatch(count === 1100 ? /\.\.\. \d+ more lines/ : /changed packs\/tools\/skills\/jot\/notes\.md \(no line diff\)/);
    expect(box.claude.prompts()).toHaveLength(calls);
  });

  test("remove refuses while the profile uses the source, also without a local copy, and works while the rest of the profile does not resolve", async () => {
    const box = await machine();
    const sha = await approved(box);
    await editProfile(box.profile.dir, (file) => {
      file.packs = ["tools"];
      file.overrides = { skills: ["tools:jot", "ghost:notes"] };
    });
    rmSync(verifiedDir(box.home, sha), { recursive: true });
    expect((await box.hedge(["inspect", "tools"])).code).not.toBe(0);
    expect(JSON.parse((await box.hedge(["list", "--json"])).output)).toEqual([expect.objectContaining({ name: "tools", status: "approved" })]);
    const refused = await box.hedge(["remove", "tools"]);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("hedge packs --remove tools");
    expect(refused.output).toContain('Remove "tools:jot" from overrides.skills');
    expect(box.ledger().filter((row) => row.type === "revoke")).toEqual([]);
    expect(box.profile.pushed()).toMatchObject({ sources: [{ name: "tools" }], packs: ["tools"] });

    await editProfile(box.profile.dir, (file) => {
      file.packs = [];
      file.overrides = { skills: ["ghost:notes"] };
    });
    const removed = await box.hedge(["remove", "tools"]);
    expect(removed.code).toBe(0);
    expect(box.ledger().at(-1)).toEqual(expect.objectContaining({ type: "revoke", repoKey }));
    expect(box.profile.pushed()).toMatchObject({ sources: [], packs: [], overrides: { skills: ["ghost:notes"] } });
  });
});

test("remove refuses while a pack of another source links one of its skills", async () => {
  const box = await machine();
  await approved(box);
  const kit = join(box.served.work, "../kit");
  mkdirSync(join(kit, "packs/kit"), { recursive: true });
  writeFileSync(join(kit, "packs/kit/pack.json"), JSON.stringify({ schema: 1, name: "kit", summary: "A kit.", skills: ["tools:jot"] }));
  git(dirname(kit), "init", "-q", "-b", "main", kit);
  git(kit, "add", "-A");
  git(kit, "commit", "-q", "-m", "kit");
  git(kit, "clone", "-q", "--bare", kit, join(box.served.work, "../github.com/git/example/kit.git"));
  const kitUrl = "git@github.com:example/kit.git";
  const kitSha = git(kit, "rev-parse", "HEAD");
  box.answer(questionOf((await box.hedge(["inspect", kitUrl])).output));
  expect((await box.hedge(["approve", kitUrl, "--ref", kitSha, "--name", "kit", "--thread", thread])).code).toBe(0);
  await editProfile(box.profile.dir, (file) => {
    file.packs = ["kit"];
  });
  const refused = await box.hedge(["remove", "tools"]);
  expect(refused.code).toBe(1);
  expect(refused.output).toContain("Turn off the pack kit, which links its skill tools:jot: hedge packs --remove kit");
  expect(box.profile.sources().map((source) => source.name)).toEqual(["tools", "kit"]);
});

describe("hedge source without a profile", () => {
  test("validate checks a folder and adds nothing", async () => {
    const home = temp.make("home-");
    const run = async (args: string[]) => {
      const lines: string[] = [];
      const code = await main(["source", ...args], { home, engineRoot: repoRoot, platform: "linux", env: {}, print: (line) => lines.push(line) });
      return { code, output: lines.join("\n") };
    };
    const good = temp.make("pack-");
    for (const [path, content] of Object.entries(toolsPack)) {
      mkdirSync(dirname(join(good, path)), { recursive: true });
      writeFileSync(join(good, path), content);
    }
    expect(await run(["validate", good])).toMatchObject({ code: 0, output: expect.stringContaining("Capability: content-only") });
    expect(JSON.parse((await run(["validate", good, "--json"])).output)).toMatchObject({ outcome: "ok", layout: "pack", chunks: 1 });
    symlinkSync("/etc/hostname", join(good, "packs/tools/key"));
    expect(await run(["validate", good])).toMatchObject({ code: 1, output: expect.stringContaining("packs/tools/key is a symbolic link") });
    expect(readdirSync(home)).toEqual([]);
  });

  test("the hub's ledger calls read and append the approvals ledger and take no other words", async () => {
    const home = temp.make("home-");
    const call = async (args: string[], stdin = "") => {
      let out = "";
      const lines: string[] = [];
      const code = await main(["source", ...args], { home, engineRoot: repoRoot, platform: "linux", env: {}, print: (line) => lines.push(line), out: (text) => (out += text), stdin: () => new Response(stdin).body! });
      return { code, out, output: lines.join("\n") };
    };
    const appended = await call(["--ledger-append"], JSON.stringify({ type: "revoke", repoKey, reason: "gone" }));
    expect(appended.code).toBe(0);
    expect(JSON.parse(appended.out)).toMatchObject({ outcome: "appended", row: { type: "revoke", repoKey, epoch: 1 } });
    const read = await call(["--ledger-read"]);
    expect(read.code).toBe(0);
    expect(read.out).toBe(readFileSync(join(home, ledgerPath), "utf8"));
    expect(await call(["--ledger-read", "extra"])).toMatchObject({ code: 2, out: "" });
    expect(await call(["--ledger-append"], "{not json")).toMatchObject({ code: 1, out: "" });
  });
});

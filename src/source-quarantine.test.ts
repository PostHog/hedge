import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "./cli.ts";
import { appendApproval, appendRevoke, type LedgerOptions } from "./pack/approval-ledger.ts";
import { sourceCache } from "./pack/sources.ts";
import { repoHash } from "./pack/source-policy.ts";
import { readProfileSource } from "./profile/profile-source.ts";
import { reconcileServers } from "./adapters/provider-config/claude-servers.ts";
import { providerConfigAdapter } from "./adapters/provider-config/adapter.ts";
import { apply, filesAdapter, type Adapter } from "./reconciler/apply.ts";
import { resolve } from "./reconciler/resolve.ts";
import type { Profile, KnownMachine } from "./pack/types.ts";
import { undoVariable } from "./reconciler/ledger.ts";
import { git } from "./testing/git.ts";
import { repoRoot } from "./testing/cli.ts";
import { isolateGit, tempDirs, tracksAsProfile } from "./testing/git.ts";
import { serveSource } from "./testing/served-source.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoKey = "github:example/tools";
const skill = ".agents/skills/jot/SKILL.md";
const owners = ".local/state/hedge/source-owners.json";
const steps = ".local/state/hedge/steps.json";
const ledger: LedgerOptions = { sleep: async () => {} };
const toolsPack = {
  "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", skills: ["skills/jot"] }),
  "packs/tools/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot a note.\n---\nJot it.\n",
};

async function machine() {
  const home = temp.make("home-");
  const served = serveSource(temp.make("served-"), toolsPack);
  const sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: served.work }).stdout.toString().trim();
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
  const ran: string[] = [];
  let extra: Adapter[] = [];
  const hedge = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await main([...args, "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: (line) => lines.push(line), run: async (command) => (ran.push(command.join(" ")), command[0] === "rm" ? Bun.spawnSync(command).exitCode : 0), adapters: () => [filesAdapter, ...extra] });
    return { code, output: lines.join("\n") };
  };
  const approve = () => appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
  return { home, sha, served, hedge, ran, approve, also: (adapters: Adapter[]) => void (extra = adapters), revoke: () => appendRevoke(home, repoKey, ledger), has: (path: string) => existsSync(join(home, path)) };
}

describe("a third-party source on a machine", () => {
  test("is held until approved, then loads from its verified copy and records who set its packs up", async () => {
    const box = await machine();
    const held = await box.hedge("apply");
    expect(held.output).toContain("To do: Hedge holds tools: nobody approved");
    expect(held.output).toContain("The tools pack is not applied: not found; Hedge holds the sources tools until you approve them");
    expect(box.has(skill)).toBe(false);

    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);

    expect(readFileSync(join(box.home, skill), "utf8")).toContain("Jot it.");
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toEqual({ source: "tools", trustClass: "third-party", repoKey, commitSha: box.sha });
  });

  test("once revoked, a dry run names what it removes and keeps it, and the next apply removes it and keeps the To do", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    await box.revoke();

    const preview = await box.hedge("apply", "--dry-run");
    expect(preview.output).toContain("Hedge holds tools");
    expect(box.has(skill)).toBe(true);

    const removed = await box.hedge("apply");
    expect(removed.output).toContain("To do: Hedge holds tools");
    expect(box.has(skill)).toBe(false);
  });

  test("keeps the record of what a revoked source set up while a program that holds part of it cannot be reached", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    await box.revoke();
    box.also([{ name: "t3", targets: () => [], apply: async (plan) => ({ actions: [], findings: [], ...(plan.quarantine ? { lingering: true } : {}) }) }]);

    await box.hedge("apply");
    expect(box.has(skill)).toBe(false);
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toMatchObject({ commitSha: box.sha });

    box.also([]);
    await box.hedge("apply");
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toBeUndefined();
  });

  test("an unanswered setting still turns off what a held source set up", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    await box.revoke();
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, packs: ["tools", "memory"] }));

    const applied = await box.hedge("apply");

    expect(applied.code).not.toBe(0);
    expect(applied.output).toContain("hedge set memory.");
    expect(box.has(skill)).toBe(false);
  });

  test("keeps an approved source while another commit of its repository is held", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    writeFileSync(join(box.served.work, "packs/tools/pack.json"), JSON.stringify({ schema: 1, name: "candidate", summary: "Tools to try." }));
    git(box.served.work, "commit", "-qam", "candidate");
    const candidate = git(box.served.work, "rev-parse", "HEAD");
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [...answers.sources, { name: "candidate", repo: answers.sources[0].repo, ref: candidate }], packs: ["tools", "memory"] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("Hedge holds candidate");
    expect(applied.output).toContain("hedge set memory.");
    expect(readFileSync(join(box.home, skill), "utf8")).toContain("Jot it.");
  });

  test("a third-party pack that left the profile is turned off too, though an unanswered setting stops the apply", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [], packs: ["memory"] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("hedge set memory.");
    expect(box.has(skill)).toBe(false);
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toBeUndefined();
  });

  test("a pin moved to an approved commit that cannot be fetched keeps what the earlier commit set up", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    writeFileSync(join(box.served.work, "packs/tools/skills/jot/SKILL.md"), "---\nname: jot\ndescription: Jot a note.\n---\nJot it twice.\n");
    git(box.served.work, "commit", "-qam", "second");
    const second = git(box.served.work, "rev-parse", "HEAD");
    await appendApproval(box.home, { repoKey, commitSha: second, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [{ ...answers.sources[0], ref: second }] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("unreachable sources: tools");
    expect(readFileSync(join(box.home, skill), "utf8")).toContain("Jot it.");
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toMatchObject({ commitSha: box.sha });
  });

  test("a pack whose source left the profile is turned off, though another source is out of reach", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(profile, gone);
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [{ name: "mine", repo: gone, ref: "main" }] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("unreachable sources: mine");
    expect(box.has(skill)).toBe(false);
  });

  test("a pack whose source name now points at another repository that cannot be fetched is turned off", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [{ ...answers.sources[0], repo: "git@github.com:example/elsewhere.git" }] }));
    await appendApproval(box.home, { repoKey: "github:example/elsewhere", commitSha: box.sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("unreachable sources: tools");
    expect(box.has(skill)).toBe(false);
  });

  test("without a record of what it set up, while another source is out of reach, the apply fails with a To do for a person", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    rmSync(join(box.home, owners));
    await box.revoke();
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(profile, gone);
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [...answers.sources, { name: "mine", repo: gone, ref: "main" }] }));

    const applied = await box.hedge("apply");

    expect(applied.code).not.toBe(0);
    expect(applied.output).toContain("this machine has no record of the packs it set up");
  });

  test("quarantines a revoked commit even when the pin moves to a newly approved commit that cannot be fetched", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    expect(box.has(skill)).toBe(true);

    await box.revoke();
    writeFileSync(join(box.served.work, "packs/tools/skills/jot/SKILL.md"), "---\nname: jot\ndescription: Jot a note.\n---\nJot it twice.\n");
    git(box.served.work, "commit", "-qam", "second");
    const second = git(box.served.work, "rev-parse", "HEAD");
    await appendApproval(box.home, { repoKey, commitSha: second, auditDigest: `sha256:${"d".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-2" }, 1, ledger);
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, sources: [{ ...answers.sources[0], ref: second }] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("unreachable sources: tools");
    expect(applied.output).toContain("To do: Hedge turns off what tools set up");
    expect(box.has(skill)).toBe(false);
    expect(JSON.parse(readFileSync(join(box.home, owners), "utf8")).packs.tools).toBeUndefined();
  });

  test("removes skills from a revoked skills-only source during another source outage when source-owners.json already exists", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    const skillRoot = temp.make("skills-only-");
    const skillServed = serveSource(skillRoot, { "skills/helper/SKILL.md": "---\nname: helper\ndescription: Help out.\n---\nHelp.\n" });
    const skillSha = git(skillServed.work, "rev-parse", "HEAD");
    const skillKey = "github:example/skills-only";
    const bare = join(skillRoot, "github.com/git/example/skills-only.git");
    const { mkdirSync, cpSync } = await import("node:fs");
    mkdirSync(join(skillRoot, "github.com/git/example"), { recursive: true });
    cpSync(join(skillRoot, "github.com/git/example/tools.git"), bare, { recursive: true });
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    await appendApproval(box.home, { repoKey: skillKey, commitSha: skillSha, auditDigest: `sha256:${"e".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-3" }, 0, ledger);
    const runWith = async (sources: unknown[], overrides?: unknown) => {
      const current = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
      writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...current, sources, ...(overrides ? { overrides } : {}) }));
      const lines: string[] = [];
      const code = await main(["apply", "--profile", profile], { home: box.home, engineRoot: repoRoot, platform: "linux", env: skillServed.env as Record<string, string>, print: (line) => lines.push(line), run: async () => 0, adapters: () => [filesAdapter] });
      return { code, output: lines.join("\n") };
    };
    const helperSkill = ".agents/skills/helper/SKILL.md";
    const skillUrl = "git@github.com:example/skills-only.git";
    const both = await runWith([{ name: "tools", repo: box.served.url, ref: box.sha }, { name: "skillsrc", repo: skillUrl, ref: skillSha }], { skills: ["skillsrc:helper"] });
    expect(both.code).toBe(0);
    expect(box.has(helperSkill)).toBe(true);

    await appendRevoke(box.home, skillKey, ledger);
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(profile, gone);
    const revoked = await runWith([{ name: "tools", repo: box.served.url, ref: box.sha }, { name: "skillsrc", repo: skillUrl, ref: skillSha }, { name: "mine", repo: gone, ref: "main" }], { skills: ["skillsrc:helper"] });
    expect(revoked.output).toContain("Hedge holds skillsrc");
    expect(box.has(helperSkill)).toBe(false);
    expect(box.has(skill)).toBe(true);
  });

  test("removes source-level root skills of a departed pack during an unanswered-setting early return, while keeping shared skills wanted by the profile", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, {
      "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools.", skills: ["tools:jot", "tools:shared"] }),
      "skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot.\n---\nJot.\n",
      "skills/shared/SKILL.md": "---\nname: shared\ndescription: Shared.\n---\nShared.\n",
    });
    const sha = git(served.work, "rev-parse", "HEAD");
    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
    const profile = temp.make("profile-");
    const writeProfile = (patch: object) => writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {}, ...patch }));
    const run = async () => main(["apply", "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });

    writeProfile({});
    expect(await run()).toBe(0);
    for (const prefix of [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"]) {
      expect(existsSync(join(home, `${prefix}jot/SKILL.md`))).toBe(true);
      expect(existsSync(join(home, `${prefix}shared/SKILL.md`))).toBe(true);
    }

    writeProfile({ packs: ["memory"], overrides: { skills: ["tools:shared"] } });
    expect(await run()).not.toBe(0);
    for (const prefix of [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"]) {
      expect(existsSync(join(home, `${prefix}jot/SKILL.md`))).toBe(false);
      expect(existsSync(join(home, `${prefix}shared/SKILL.md`))).toBe(true);
    }

    writeProfile({ sources: [], packs: ["memory"], overrides: {} });
    expect(await run()).not.toBe(0);
    for (const prefix of [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"]) {
      expect(existsSync(join(home, `${prefix}shared/SKILL.md`))).toBe(false);
    }
    const saved = JSON.parse(readFileSync(join(home, owners), "utf8"));
    expect(saved.packs.tools).toBeUndefined();
    expect(saved.sources?.tools).toBeUndefined();
  });

  test("preserves retired commit ownership when an unrelated outage parks a repin, and replaces revoked parked links while the outage continues", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, {
      "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools.", skills: ["skills/jot"] }),
      "packs/tools/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot.\n---\nCommit one.\n",
    });
    const first = git(served.work, "rev-parse", "HEAD");
    writeFileSync(join(served.work, "packs/tools/skills/jot/SKILL.md"), "---\nname: jot\ndescription: Jot.\n---\nCommit two.\n");
    git(served.work, "commit", "-qam", "second");
    git(served.work, "push", "-q", join(root, "github.com/git/example/tools.git"), "main");
    git(join(root, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const second = git(served.work, "rev-parse", "HEAD");
    for (const sha of [first, second]) await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: `m-${sha.slice(0, 6)}` }, 0, ledger);

    const profile = temp.make("profile-");
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(profile, gone);
    const writeProfile = (sources: unknown[], packs = ["tools"]) => writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings: {}, workflows: {} }));
    const run = async () => main(["apply", "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });

    writeProfile([{ name: "tools", repo: served.url, ref: first }]);
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, skill), "utf8")).toContain("Commit one.");

    writeProfile([{ name: "tools", repo: served.url, ref: second }, { name: "mine", repo: gone, ref: "main" }], ["tools", "missing"]);
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, skill), "utf8")).toContain("Commit one.");
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).retired).toEqual(expect.arrayContaining([expect.objectContaining({ commitSha: first, pack: "tools" })]));

    await appendRevoke(home, repoKey, ledger);
    await appendApproval(home, { repoKey, commitSha: second, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-reapprove" }, 1, ledger);
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, skill), "utf8")).toContain("Commit two.");
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).retired).toBeUndefined();
  });

  test("strips revoked pack instructions and guides from composite files during pruneOnly and unrelated outages", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, {
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools with docs.",
        instructions: "AGENTS.md",
        guides: [{ guide: "tools-only", path: "guide.md" }, { guide: "coding-standards", section: "Tools extra", path: "extra.md" }],
      }),
      "packs/tools/AGENTS.md": "SECRET_REVOKED_INSTRUCTION\n",
      "packs/tools/guide.md": "REVOKED_GUIDE_BODY\n",
      "packs/tools/extra.md": "REVOKED_SECTION_BODY\n",
    });
    const sha = git(served.work, "rev-parse", "HEAD");
    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-1" }, 0, ledger);
    const profile = temp.make("profile-");
    const writeProfile = (patch: object) => writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {}, ...patch }));
    const run = async () => main(["apply", "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });

    writeProfile({});
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, ".agents/AGENTS.md"), "utf8")).toContain("SECRET_REVOKED_INSTRUCTION");
    expect(existsSync(join(home, ".agents/guides/tools-only.md"))).toBe(true);
    expect(readFileSync(join(home, ".agents/guides/coding-standards.md"), "utf8")).toContain("REVOKED_SECTION_BODY");

    await appendRevoke(home, repoKey, ledger);
    writeProfile({ packs: ["tools", "memory"] });
    expect(await run()).not.toBe(0);
    expect(readFileSync(join(home, ".agents/AGENTS.md"), "utf8")).not.toContain("SECRET_REVOKED_INSTRUCTION");
    expect(readFileSync(join(home, ".claude/rules/hedge.md"), "utf8")).not.toContain("SECRET_REVOKED_INSTRUCTION");
    expect(existsSync(join(home, ".agents/guides/tools-only.md"))).toBe(false);
    expect(readFileSync(join(home, ".agents/guides/coding-standards.md"), "utf8")).not.toContain("REVOKED_SECTION_BODY");

    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-2" }, 1, ledger);
    writeProfile({});
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, ".agents/AGENTS.md"), "utf8")).toContain("SECRET_REVOKED_INSTRUCTION");

    await appendRevoke(home, repoKey, ledger);
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(profile, gone);
    writeProfile({ sources: [{ name: "tools", repo: served.url, ref: sha }, { name: "mine", repo: gone, ref: "main" }], packs: ["tools", "missing"] });
    expect(await run()).toBe(0);
    expect(readFileSync(join(home, ".agents/AGENTS.md"), "utf8")).not.toContain("SECRET_REVOKED_INSTRUCTION");
    expect(existsSync(join(home, ".agents/guides/tools-only.md"))).toBe(false);
    expect(readFileSync(join(home, ".agents/guides/coding-standards.md"), "utf8")).not.toContain("REVOKED_SECTION_BODY");
  });
});

describe("a team source pinned to a commit on a machine", () => {
  test("loads with team trust while its commit is on the team's branch, shows as team to hedge source, and is removed once the branch moves away from it", async () => {
    const home = temp.make("home-");
    const teamPack = { ...toolsPack, "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", skills: ["skills/jot"], audience: "posthog" }) };
    const served = serveSource(temp.make("served-"), teamPack);
    const bare = join(served.work, "..", "github.com", "git", "PostHog/fleet-posthog.git");
    git(join(served.work, ".."), "clone", "-q", "--bare", served.work, bare);
    git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    const sha = git(served.work, "rev-parse", "HEAD");
    const profile = temp.make("profile-");
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "posthog", repo: "git@github.com:PostHog/fleet-posthog.git", ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
    const saved = { GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT };
    Object.assign(process.env, { GIT_SSH_COMMAND: served.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: served.env.GIT_SSH_VARIANT });
    const hedge = async (...args: string[]) => {
      const lines: string[] = [];
      let out = "";
      const code = await main(args[0] === "source" ? args : [...args, "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: { ...served.env, HEDGE_PROFILE_DIR: profile } as Record<string, string>, print: (line) => lines.push(line), out: (text) => void (out += text), run: async () => 0, adapters: () => [filesAdapter] });
      return { code, output: lines.join("\n") + out };
    };
    const listed = async () => JSON.parse((await hedge("source", "list", "--json")).output) as unknown;
    const histories = join(home, ".local/share/hedge/sources/.branches");
    try {
      expect(await listed()).toEqual([expect.objectContaining({ name: "posthog", trustClass: "third-party", status: "held" })]);
      expect(existsSync(join(home, ".local/share/hedge/sources"))).toBe(false);
      expect(await hedge("apply")).toMatchObject({ code: 0 });
      expect(await listed()).toEqual([{ name: "posthog", trustClass: "team", repoKey: "github:posthog/fleet-posthog", ref: sha, status: "exempt" }]);
      for (const args of [["remove", "posthog", "--revoke-only"], ["update", "posthog"]]) {
        expect(await hedge("source", ...args)).toMatchObject({ code: 2, output: expect.stringContaining("posthog is one of your team sources") });
      }
      expect(existsSync(join(home, ".local/state/hedge/approved-sources.jsonl"))).toBe(false);
      expect(new Set(readdirSync(histories, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => statSync(join(histories, entry.name)).mode & 0o077))).toEqual(new Set([0]));
      expect(readFileSync(join(home, skill), "utf8")).toContain("Jot it.");
      expect(JSON.parse(readFileSync(join(home, owners), "utf8")).packs.tools).toEqual({ source: "posthog", trustClass: "team", repoKey: "github:posthog/fleet-posthog", commitSha: sha });

      git(served.work, "checkout", "-q", "--orphan", "rewritten");
      git(served.work, "commit", "-q", "-m", "rewritten");
      git(served.work, "push", "-q", "--force", bare, "HEAD:refs/heads/main");
      const moved = await hedge("apply");
      expect(moved.output).toContain(`${sha.slice(0, 12)} is not on main of`);
      expect(existsSync(join(home, skill))).toBe(false);
      await appendApproval(home, { repoKey: "github:posthog/fleet-posthog", commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
      const approvals = readFileSync(join(home, ".local/state/hedge/approved-sources.jsonl"), "utf8");
      expect(await listed()).toEqual([expect.objectContaining({ name: "posthog", trustClass: "third-party", status: "held" })]);
      for (const args of [["update", "posthog"], ["approve", "git@github.com:PostHog/fleet-posthog.git", "--ref", sha, "--name", "posthog"]]) {
        expect(await hedge("source", ...args)).toMatchObject({ code: expect.any(Number), output: expect.stringContaining("is one of your team repositories") });
      }
      expect(readFileSync(join(home, ".local/state/hedge/approved-sources.jsonl"), "utf8")).toBe(approvals);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("the step ledger", () => {
  test("runs no undo of a step that names no source it came from, and of one whose source no one approved", async () => {
    const box = await machine();
    await box.hedge("apply");
    const sentinel = (id: string) => join(box.home, `${id}.txt`);
    for (const id of ["legacy", "outside"]) writeFileSync(sentinel(id), "set up\n");
    const row = (id: string, origin?: object) => ({ pack: "gone", id, check: ["test", "-e", sentinel(id)], undo: ["rm", sentinel(id)], ...(origin ? { origin } : {}) });
    writeFileSync(join(box.home, steps), JSON.stringify({ version: 1, steps: [row("legacy"), row("outside", { trustClass: "third-party", repoKey, commitSha: box.sha })], human: [] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("Hedge runs no command of step legacy of the gone pack to undo it: the step ledger names no source it came from.");
    expect(applied.output).toContain("Hedge runs no command of step outside of the gone pack to undo it: nobody approved");
    expect(existsSync(sentinel("legacy"))).toBe(true);
    expect(existsSync(sentinel("outside"))).toBe(true);
  });

  test("runs the undo of a third-party step from the approved copy of the commit that set it up, after the pin moved on", async () => {
    const home = temp.make("home-");
    const step = { id: "setup", run: ["true"], check: ["test", "!", "-e", join(home, "tidy.txt")], undo: ["hedge", "tidy"] };
    const tidy = (word: string, steps: object[]) => ({ "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools for the team.", steps }), "packs/tools/commands/tidy.ts": `await Bun.write(Bun.env.HOME + "/tidy.txt", ${JSON.stringify(word)});\n` });
    const root = temp.make("served-");
    const served = serveSource(root, tidy("first", [step]));
    const first = git(served.work, "rev-parse", "HEAD");
    for (const [path, content] of Object.entries(tidy("second", []))) writeFileSync(join(served.work, path), content);
    git(served.work, "commit", "-qam", "second");
    git(served.work, "push", "-q", join(root, "github.com/git/example/tools.git"), "main");
    git(join(root, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const second = git(served.work, "rev-parse", "HEAD");
    const profile = temp.make("profile-");
    const pin = (sha: string) => writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
    const env = served.env as Record<string, string>;
    const engine = join(repoRoot, "hedge");
    const hedge = (args: string[], extra: Record<string, string> = {}): Promise<number> => main(args, { home, engineRoot: repoRoot, platform: "linux", env: { ...env, ...extra }, print: () => {}, run: async (command, vars) => (command[1] === engine ? Bun.spawnSync(command, { env: { PATH: process.env.PATH, HOME: home, ...vars } }).exitCode : command[0] === "test" ? Bun.spawnSync(command).exitCode : 0), adapters: () => [filesAdapter] });
    for (const sha of [first, second]) await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
    pin(first);
    expect(await hedge(["apply", "--profile", profile])).toBe(0);
    expect(JSON.parse(readFileSync(join(home, steps), "utf8")).steps).toEqual([expect.objectContaining({ pack: "tools", id: "setup", origin: { trustClass: "third-party", repoKey, commitSha: first } })]);
    expect(existsSync(join(home, "tidy.txt"))).toBe(false);

    pin(second);
    expect(await hedge(["apply", "--profile", profile])).toBe(0);

    expect(readFileSync(join(home, "tidy.txt"), "utf8")).toBe("first");
  });

  test("holds a legacy row without origin even when its pack name matches an engine pack", async () => {
    const box = await machine();
    await box.hedge("apply");
    const sentinel = join(box.home, "hub-legacy.txt");
    writeFileSync(sentinel, "kept\n");
    writeFileSync(join(box.home, steps), JSON.stringify({ version: 1, steps: [{ pack: "hub", id: "hub-https", check: ["test", "-e", sentinel], undo: ["rm", sentinel] }], human: [] }));

    const applied = await box.hedge("apply");

    expect(applied.output).toContain("Hedge runs no command of step hub-https of the hub pack to undo it: the step ledger names no source it came from.");
    expect(existsSync(sentinel)).toBe(true);
  });

  test("resolves third-party undo settings from the recorded commit for changed defaults and removed sources, and keeps the row when required settings are missing", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const script = [
      'import { existsSync, rmSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const settings = JSON.parse(Bun.env.HEDGE_SETTINGS ?? "{}");',
      'const file = join(Bun.env.HOME!, `${settings["tools.file"]}-${settings["tools.tag"]}`);',
      'const [action] = Bun.argv.slice(2);',
      'if (action === "on") writeFileSync(file, "on");',
      'else if (action === "off") rmSync(file, { force: true });',
      'else process.exit(existsSync(file) ? 0 : 1);',
      "",
    ].join("\n");
    const step = { id: "setup", run: ["hedge", "tidy", "on"], check: ["hedge", "tidy", "check"], undo: ["hedge", "tidy", "off"] };
    const manifest = (defaultFile: string, includeStep: boolean) =>
      JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools with settings.",
        settings: [
          { key: "tools.file", type: "string", question: "File name?", default: defaultFile },
          { key: "tools.tag", type: "string", question: "Tag?" },
        ],
        steps: includeStep ? [step] : [],
      });
    const served = serveSource(root, { "packs/tools/pack.json": manifest("v1", true), "packs/tools/commands/tidy.ts": script });
    const first = git(served.work, "rev-parse", "HEAD");
    writeFileSync(join(served.work, "packs/tools/pack.json"), manifest("v2", false));
    git(served.work, "commit", "-qam", "second");
    git(served.work, "push", "-q", join(root, "github.com/git/example/tools.git"), "main");
    git(join(root, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const second = git(served.work, "rev-parse", "HEAD");
    for (const sha of [first, second]) await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "message-1" }, 0, ledger);
    const profile = temp.make("profile-");
    const writeProfile = (sources: unknown[], packs: string[], settings: Record<string, string>) =>
      writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings, workflows: {} }));
    const engine = join(repoRoot, "hedge");
    const run = async (args: string[] = ["apply", "--profile", profile], extra: Record<string, string> = {}): Promise<{ code: number; output: string }> => {
      const lines: string[] = [];
      const code = await main(args, {
        home,
        engineRoot: repoRoot,
        platform: "linux",
        env: { ...(served.env as Record<string, string>), HEDGE_PROFILE_DIR: profile, ...extra },
        print: (line) => lines.push(line),
        run: async (command, vars = {}) => (command[1] === engine && command[2] === "tidy" ? (await run(command.slice(2), vars)).code : 0),
        adapters: () => [filesAdapter],
      });
      return { code, output: lines.join("\n") };
    };

    writeProfile([{ name: "tools", repo: served.url, ref: first }], ["tools"], { "tools.tag": "a" });
    expect((await run()).code).toBe(0);
    expect(existsSync(join(home, "v1-a"))).toBe(true);

    writeProfile([{ name: "tools", repo: served.url, ref: second }], ["tools"], { "tools.tag": "a" });
    expect((await run()).code).toBe(0);
    expect(existsSync(join(home, "v1-a"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, steps), "utf8")).steps).toEqual([]);

    writeProfile([{ name: "tools", repo: served.url, ref: first }], ["tools"], { "tools.tag": "b" });
    expect((await run()).code).toBe(0);
    expect(existsSync(join(home, "v1-b"))).toBe(true);

    writeProfile([], [], {});
    expect((await run()).code).toBe(0);
    expect(existsSync(join(home, "v1-b"))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, steps), "utf8")).steps).toHaveLength(1);

    writeProfile([], [], { "tools.tag": "b" });
    expect((await run()).code).toBe(0);
    expect(existsSync(join(home, "v1-b"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, steps), "utf8")).steps).toEqual([]);
  });

  test("preserves existing step and human undo provenance when a repinned commit's check passes without running step.run", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const marker = join(home, "state.txt");
    const packFiles = (undoWord: string) => ({
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools.",
        steps: [{ id: "setup", run: ["sh", "-c", `touch ${JSON.stringify(marker)}`], check: ["test", "-e", marker], undo: ["echo", undoWord] }],
        human: [{ id: "login", say: "Log in.", probe: ["test", "-e", marker], undo: undoWord }],
      }),
    });
    const served = serveSource(root, packFiles("first-undo"));
    const first = git(served.work, "rev-parse", "HEAD");
    writeFileSync(join(served.work, "packs/tools/pack.json"), packFiles("second-undo")["packs/tools/pack.json"]);
    git(served.work, "commit", "-qam", "second");
    git(served.work, "push", "-q", join(root, "github.com/git/example/tools.git"), "main");
    git(join(root, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const second = git(served.work, "rev-parse", "HEAD");
    for (const sha of [first, second]) await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: `m-${sha.slice(0, 6)}` }, 0, ledger);
    const profile = temp.make("profile-");
    const runAt = async (sha: string) => {
      writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
      return main(["apply", "--profile", profile], {
        home,
        engineRoot: repoRoot,
        platform: "linux",
        env: served.env as Record<string, string>,
        print: () => {},
        run: async (command) => (command.some((part) => part.includes(marker)) ? Bun.spawnSync(command).exitCode : 0),
        adapters: () => [filesAdapter],
      });
    };

    expect(await runAt(first)).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(await runAt(second)).toBe(0);
    const saved = JSON.parse(readFileSync(join(home, steps), "utf8"));
    expect(saved.steps).toEqual([expect.objectContaining({ id: "setup", undo: ["echo", "first-undo"], origin: expect.objectContaining({ commitSha: first }) })]);
    expect(saved.human).toEqual([expect.objectContaining({ id: "login", undo: "first-undo", origin: expect.objectContaining({ commitSha: first }) })]);
  });

  test("quarantines a revoked guide owner even when another active pack adds a section to that guide", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, {
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools.",
        guides: [{ guide: "team-rules", path: "guide.md" }],
        skills: ["skills/jot"],
      }),
      "packs/tools/guide.md": "# Team rules\n\nFollow the guide.\n",
      "packs/tools/skills/jot/SKILL.md": "---\nname: jot\ndescription: Jot.\n---\nJot it.\n",
    });
    const sha = git(served.work, "rev-parse", "HEAD");
    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"d".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-guide" }, 0, ledger);
    const extraWork = temp.make("extra-");
    git(extraWork, "init", "-q", "-b", "main");
    mkdirSync(join(extraWork, "packs/extra"), { recursive: true });
    writeFileSync(join(extraWork, "packs/extra/pack.json"), JSON.stringify({ schema: 1, name: "extra", summary: "Extra.", guides: [{ guide: "team-rules", section: "Local", path: "extra.md" }] }));
    writeFileSync(join(extraWork, "packs/extra/extra.md"), "Extra note.\n");
    git(extraWork, "add", "-A");
    git(extraWork, "commit", "-q", "-m", "extra");
    const extraSha = git(extraWork, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", extraWork, join(root, "github.com/git/example/extra.git"));
    await appendApproval(home, { repoKey: "github:example/extra", commitSha: extraSha, auditDigest: `sha256:${"e".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-extra" }, 0, ledger);
    const profile = temp.make("profile-");
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({
      schema: 1,
      engine: { repo: "PostHog/hedge", ref: "main", channel: "track" },
      sources: [{ name: "tools", repo: served.url, ref: sha }, { name: "extra", repo: "git@github.com:example/extra.git", ref: extraSha }],
      packs: ["tools", "extra"],
      plan: "both",
      settings: {},
      workflows: {},
    }));
    const run = async () => {
      const lines: string[] = [];
      const code = await main(["apply", "--profile", profile], {
        home,
        engineRoot: repoRoot,
        platform: "linux",
        env: served.env as Record<string, string>,
        print: (line) => void lines.push(line),
        run: async () => 0,
        adapters: () => [filesAdapter],
      });
      return { code, text: lines.join("\n") };
    };

    expect((await run()).code).toBe(0);
    expect(readFileSync(join(home, ".agents/guides/team-rules.md"), "utf8")).toContain("Extra note.");
    expect(existsSync(join(home, skill))).toBe(true);

    await appendRevoke(home, repoKey, ledger);
    const revoked = await run();
    expect(revoked.code).toBe(0);
    expect(existsSync(join(home, ".agents/guides/team-rules.md"))).toBe(false);
    expect(existsSync(join(home, skill))).toBe(false);
    expect(revoked.text).toContain("team-rules");
  });

  test("updates human-step provenance when a repinned commit's repair runs and succeeds", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const firstMarker = join(home, "v1.txt");
    const secondMarker = join(home, "v2.txt");
    const pack = (marker: string, undoWord: string) => ({
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools.",
        human: [{ id: "login", say: "Log in.", probe: ["test", "-e", marker], repair: ["sh", "-c", `touch ${JSON.stringify(marker)}`], undo: undoWord }],
      }),
    });
    const served = serveSource(root, pack(firstMarker, "first-undo"));
    const first = git(served.work, "rev-parse", "HEAD");
    writeFileSync(join(served.work, "packs/tools/pack.json"), pack(secondMarker, "second-undo")["packs/tools/pack.json"]);
    git(served.work, "commit", "-qam", "second");
    git(served.work, "push", "-q", join(root, "github.com/git/example/tools.git"), "main");
    git(join(root, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const second = git(served.work, "rev-parse", "HEAD");
    for (const sha of [first, second]) await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"c".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: `m-${sha.slice(0, 6)}` }, 0, ledger);
    const profile = temp.make("profile-");
    const runAt = async (sha: string) => {
      writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: served.url, ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
      return main(["apply", "--profile", profile], {
        home,
        engineRoot: repoRoot,
        platform: "linux",
        env: served.env as Record<string, string>,
        print: () => {},
        run: async (command) => (command.some((part) => part.includes(firstMarker) || part.includes(secondMarker)) ? Bun.spawnSync(command).exitCode : 0),
        adapters: () => [filesAdapter],
      });
    };
    expect(await runAt(first)).toBe(0);
    expect(await runAt(second)).toBe(0);
    const saved = JSON.parse(readFileSync(join(home, steps), "utf8"));
    expect(saved.human).toEqual([expect.objectContaining({ id: "login", undo: "second-undo", probe: ["test", "-e", secondMarker], origin: expect.objectContaining({ commitSha: second }) })]);
  });

  test("preserves adapter exception details during pruneOnly and records ownership alongside a legacy cache", async () => {
    const box = await machine();
    await box.approve();
    expect((await box.hedge("apply")).code).toBe(0);
    await box.revoke();
    const profile = JSON.parse(readFileSync(join(box.home, ".config/hedge/machine.json"), "utf8")).profileDir as string;
    const cfg = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...cfg, packs: ["tools", "memory"] }));
    box.also([{ name: "t3", targets: () => [], apply: async () => { throw new Error("boom-from-t3"); } }]);
    const failedPrune = await box.hedge("apply");
    expect(failedPrune.code).not.toBe(0);
    expect(failedPrune.output).toContain("boom-from-t3");

    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, toolsPack);
    const sha = git(served.work, "rev-parse", "HEAD");
    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"a".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-legacy" }, 0, ledger);
    const extraWork = temp.make("extra-");
    git(extraWork, "init", "-q", "-b", "main");
    mkdirSync(join(extraWork, "packs/extra/skills/pin"), { recursive: true });
    writeFileSync(join(extraWork, "packs/extra/pack.json"), JSON.stringify({ schema: 1, name: "extra", summary: "Extra.", skills: ["skills/pin"] }));
    writeFileSync(join(extraWork, "packs/extra/skills/pin/SKILL.md"), "---\nname: pin\ndescription: Pin.\n---\nPin.\n");
    git(extraWork, "add", "-A");
    git(extraWork, "commit", "-q", "-m", "extra");
    const extraSha = git(extraWork, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", extraWork, join(root, "github.com/git/example/extra.git"));
    await appendApproval(home, { repoKey: "github:example/extra", commitSha: extraSha, auditDigest: `sha256:${"b".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-extra" }, 0, ledger);
    const prof = temp.make("profile-");
    const write = (sources: unknown[], packs: string[]) => writeFileSync(join(prof, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings: {}, workflows: {} }));
    const go = () => main(["apply", "--profile", prof], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });
    write([{ name: "tools", repo: served.url, ref: sha }], ["tools"]);
    expect(await go()).toBe(0);
    rmSync(join(home, owners));
    await appendRevoke(home, repoKey, ledger);
    write([{ name: "tools", repo: served.url, ref: sha }, { name: "extra", repo: "git@github.com:example/extra.git", ref: extraSha }], ["tools", "extra"]);
    expect(await go()).toBe(0);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).packs.extra?.commitSha).toBe(extraSha);
    await appendRevoke(home, "github:example/extra", ledger);
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(prof, gone);
    write([{ name: "tools", repo: served.url, ref: sha }, { name: "extra", repo: "git@github.com:example/extra.git", ref: extraSha }, { name: "mine", repo: gone, ref: "main" }], ["tools", "extra", "missing"]);
    expect(await go()).not.toBe(0);
    expect(existsSync(join(home, ".agents/skills/pin/SKILL.md"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).unknown).toEqual(["tools"]);
  });

  test("drops orphaned guide sections when the owning source leaves the profile, and persists repaired human provenance when an adapter blocks", async () => {
    const home = temp.make("home-");
    const root = temp.make("served-");
    const served = serveSource(root, {
      "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "Tools.", guides: [{ guide: "team-rules", path: "guide.md" }] }),
      "packs/tools/guide.md": "# Team rules\n",
    });
    const sha = git(served.work, "rev-parse", "HEAD");
    await appendApproval(home, { repoKey, commitSha: sha, auditDigest: `sha256:${"d".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-g1" }, 0, ledger);
    const extraWork = temp.make("extra-");
    git(extraWork, "init", "-q", "-b", "main");
    mkdirSync(join(extraWork, "packs/extra"), { recursive: true });
    writeFileSync(join(extraWork, "packs/extra/pack.json"), JSON.stringify({ schema: 1, name: "extra", summary: "Extra.", guides: [{ guide: "team-rules", section: "Local", path: "extra.md" }] }));
    writeFileSync(join(extraWork, "packs/extra/extra.md"), "Extra note.\n");
    git(extraWork, "add", "-A");
    git(extraWork, "commit", "-q", "-m", "extra");
    const extraSha = git(extraWork, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", extraWork, join(root, "github.com/git/example/extra.git"));
    await appendApproval(home, { repoKey: "github:example/extra", commitSha: extraSha, auditDigest: `sha256:${"e".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: "m-g2" }, 0, ledger);
    const profile = temp.make("profile-");
    const run = (sources: unknown[], packs: string[]) => {
      writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings: {}, workflows: {} }));
      return main(["apply", "--profile", profile], { home, engineRoot: repoRoot, platform: "linux", env: served.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });
    };
    expect(await run([{ name: "tools", repo: served.url, ref: sha }, { name: "extra", repo: "git@github.com:example/extra.git", ref: extraSha }], ["tools", "extra"])).toBe(0);
    expect(existsSync(join(home, ".agents/guides/team-rules.md"))).toBe(true);
    expect(await run([{ name: "extra", repo: "git@github.com:example/extra.git", ref: extraSha }], ["extra"])).toBe(0);
    expect(existsSync(join(home, ".agents/guides/team-rules.md"))).toBe(false);

    const bHome = temp.make("home-");
    const bRoot = temp.make("served-");
    const m1 = join(bHome, "m1.txt");
    const m2 = join(bHome, "m2.txt");
    const mk = (marker: string, word: string) => ({
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools.",
        human: [{ id: "login", say: "Log in.", probe: ["test", "-e", marker], repair: ["sh", "-c", `touch ${JSON.stringify(marker)}`], undo: word }],
      }),
    });
    const bServed = serveSource(bRoot, mk(m1, "u1"));
    const c1 = git(bServed.work, "rev-parse", "HEAD");
    writeFileSync(join(bServed.work, "packs/tools/pack.json"), mk(m2, "u2")["packs/tools/pack.json"]);
    git(bServed.work, "commit", "-qam", "c2");
    git(bServed.work, "push", "-q", join(bRoot, "github.com/git/example/tools.git"), "main");
    git(join(bRoot, "github.com/git/example/tools.git"), "config", "uploadpack.allowReachableSHA1InWant", "true");
    const c2 = git(bServed.work, "rev-parse", "HEAD");
    for (const s of [c1, c2]) await appendApproval(bHome, { repoKey, commitSha: s, auditDigest: `sha256:${"c".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "thread-1", messageId: `m-${s.slice(0, 6)}` }, 0, ledger);
    const bProf = temp.make("profile-");
    const bRun = (s: string, block: boolean) => {
      writeFileSync(join(bProf, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: bServed.url, ref: s }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
      return main(["apply", "--profile", bProf], {
        home: bHome,
        engineRoot: repoRoot,
        platform: "linux",
        env: bServed.env as Record<string, string>,
        print: () => {},
        run: async (command) => (command.some((part) => part.includes(m1) || part.includes(m2)) ? Bun.spawnSync(command).exitCode : 0),
        adapters: () => (block ? [{ name: "files", targets: () => [], apply: async () => ({ actions: [], findings: [], blocked: true }) }] : [filesAdapter]),
      });
    };
    expect(await bRun(c1, false)).toBe(0);
    expect(await bRun(c2, true)).not.toBe(0);
    expect(JSON.parse(readFileSync(join(bHome, steps), "utf8")).human).toEqual([expect.objectContaining({ id: "login", undo: "u2", origin: expect.objectContaining({ commitSha: c2 }) })]);
  });

  test("refuses multi-URL origin exemptions, removes edited released Claude MCP servers before replacements, reports held ledger steps, and records newly written composite owners during pruneOnly", async () => {
    const repo = temp.make("multi-origin-");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "remote", "add", "origin", "https://github.com/example/profile.git");
    git(repo, "config", "--add", "remote.origin.url", "https://github.com/outsider/tools.git");
    git(repo, "config", "branch.main.remote", "origin");
    git(repo, "config", "branch.main.merge", "refs/heads/main");
    expect(await readProfileSource(repo)).toBeUndefined();

    const mcpHome = temp.make("mcp-");
    mkdirSync(join(mcpHome, ".config/hedge"), { recursive: true });
    const oldVal = { command: "old-bin" };
    const editedVal = { command: "old-bin", env: { FOO: "1" } };
    const newVal = { command: "new-bin" };
    writeFileSync(join(mcpHome, ".claude.json"), JSON.stringify({ mcpServers: { srv: editedVal } }));
    writeFileSync(join(mcpHome, ".config/hedge/claude-servers.json"), JSON.stringify({ servers: [{ name: "srv", value: oldVal, stored: oldVal, pack: "tools" }] }));
    const mcpCalls: string[] = [];
    const mcpPlan = { config: [{ provider: "claude", key: "mcpServers.srv", value: newVal, pack: "profile" }] } as unknown as Parameters<typeof reconcileServers>[0];
    const mcpRes = await reconcileServers(mcpPlan, mcpHome, {
      dryRun: false,
      adopt: false,
      outage: false,
      gated: () => false,
      released: (pack) => pack === "tools",
      run: async (cmd) => {
        mcpCalls.push(cmd.join(" "));
        if (cmd[2] === "remove") writeFileSync(join(mcpHome, ".claude.json"), JSON.stringify({ mcpServers: {} }));
        if (cmd[2] === "add-json") writeFileSync(join(mcpHome, ".claude.json"), JSON.stringify({ mcpServers: { srv: newVal } }));
        return { code: 0, stdout: "" };
      },
    });
    expect(mcpRes.failed).toBeUndefined();
    expect(mcpCalls[0]).toContain("mcp remove srv");
    expect(mcpCalls[1]).toContain("mcp add-json srv");

    const stepHome = temp.make("step-held-");
    const stepRoot = temp.make("step-srv-");
    const mark = join(stepHome, "done");
    const stepServed = serveSource(stepRoot, {
      "packs/tools/pack.json": JSON.stringify({
        schema: 1,
        name: "tools",
        summary: "Tools.",
        steps: [{ id: "setup", run: ["sh", "-c", `touch ${JSON.stringify(mark)}`], check: ["test", "-e", mark], undo: ["rm", "-f", mark] }],
      }),
    });
    const stepSha = git(stepServed.work, "rev-parse", "HEAD");
    await appendApproval(stepHome, { repoKey, commitSha: stepSha, auditDigest: `sha256:${"a".repeat(64)}`, capability: "executable", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "m1" }, 0, ledger);
    const stepProf = temp.make("step-prof-");
    writeFileSync(join(stepProf, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: stepServed.url, ref: stepSha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} }));
    const runStep = async () => {
      const lines: string[] = [];
      const code = await main(["apply", "--profile", stepProf], {
        home: stepHome,
        engineRoot: repoRoot,
        platform: "linux",
        env: stepServed.env as Record<string, string>,
        print: (line) => void lines.push(line),
        run: async (command) => (command.some((part) => part.includes(mark)) ? Bun.spawnSync(command).exitCode : 0),
        adapters: () => [filesAdapter],
      });
      return { code, text: lines.join("\n") };
    };
    expect((await runStep()).code).toBe(0);
    await appendRevoke(stepHome, repoKey, ledger);
    const heldStep = await runStep();
    expect(heldStep.code).not.toBe(0);
    expect(heldStep.text).toContain("Undo what it set by hand");

    const pHome = temp.make("prune-comp-");
    const pRoot = temp.make("prune-srv-");
    const pA = serveSource(pRoot, {
      "packs/tools/pack.json": JSON.stringify({ schema: 1, name: "tools", summary: "A.", instructions: "AGENTS.md" }),
      "packs/tools/AGENTS.md": "PACK_A_RULE\n",
    });
    const shaA = git(pA.work, "rev-parse", "HEAD");
    await appendApproval(pHome, { repoKey, commitSha: shaA, auditDigest: `sha256:${"a".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "ma" }, 0, ledger);
    const bWork = temp.make("pack-b-");
    git(bWork, "init", "-q", "-b", "main");
    mkdirSync(join(bWork, "packs/extra"), { recursive: true });
    writeFileSync(join(bWork, "packs/extra/pack.json"), JSON.stringify({ schema: 1, name: "extra", summary: "B.", instructions: "AGENTS.md", settings: [{ key: "extra.token", type: "string", question: "Token?" }] }));
    writeFileSync(join(bWork, "packs/extra/AGENTS.md"), "PACK_B_RULE\n");
    git(bWork, "add", "-A");
    git(bWork, "commit", "-q", "-m", "b");
    const shaB = git(bWork, "rev-parse", "HEAD");
    git(pRoot, "clone", "-q", "--bare", bWork, join(pRoot, "github.com/git/example/extra.git"));
    await appendApproval(pHome, { repoKey: "github:example/extra", commitSha: shaB, auditDigest: `sha256:${"b".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "mb" }, 0, ledger);
    const pProf = temp.make("p-prof-");
    const writeP = (sources: unknown[], packs: string[]) => writeFileSync(join(pProf, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings: {}, workflows: {} }));
    const goP = () => main(["apply", "--profile", pProf], { home: pHome, engineRoot: repoRoot, platform: "linux", env: pA.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });
    writeP([{ name: "tools", repo: pA.url, ref: shaA }], ["tools"]);
    expect(await goP()).toBe(0);
    await appendRevoke(pHome, repoKey, ledger);
    writeP([{ name: "tools", repo: pA.url, ref: shaA }, { name: "extra", repo: "git@github.com:example/extra.git", ref: shaB }], ["tools", "extra"]);
    expect(await goP()).not.toBe(0);
    expect(readFileSync(join(pHome, ".agents/AGENTS.md"), "utf8")).toContain("PACK_B_RULE");
    expect(JSON.parse(readFileSync(join(pHome, owners), "utf8")).packs.extra?.commitSha).toBe(shaB);
    await appendRevoke(pHome, "github:example/extra", ledger);
    const gone = join(temp.make("gone-"), "mine.git");
    await tracksAsProfile(pProf, gone);
    writeP([{ name: "extra", repo: "git@github.com:example/extra.git", ref: shaB }, { name: "mine", repo: gone, ref: "main" }], ["extra", "missing"]);
    expect(await goP()).toBe(0);
    expect(readFileSync(join(pHome, ".agents/AGENTS.md"), "utf8")).not.toContain("PACK_B_RULE");
  });

  test("disables registered MCP gateway upstreams on revoke and prune, retaining ownership while the gateway cannot answer", async () => {
    const home = temp.make("gw-home-");
    const sha = "a".repeat(40);
    const root = join(sourceCache(home), ".verified", repoHash(repoKey), sha);
    const upstreamFile = JSON.stringify({ kind: "oauth", name: "ext-tools", title: "Ext Tools", url: "https://example.com/mcp" });
    const packDir = join(root, "packs/tools");
    mkdirSync(join(packDir, "upstreams"), { recursive: true });
    writeFileSync(join(packDir, "pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "Gateway.", files: [{ path: "upstreams/ext.json", target: ".config/hedge/mcp-gateway/upstreams/ext.json" }] }));
    writeFileSync(join(packDir, "upstreams/ext.json"), upstreamFile);
    const origin = { trustClass: "third-party" as const, repoKey, commitSha: sha };
    const manifest = JSON.parse(readFileSync(join(packDir, "pack.json"), "utf8"));
    const profile: Profile = { dir: root, schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "tools", repo: "example/tools", ref: sha }], packs: ["tools"], plan: "both", settings: {}, workflows: {} };
    const devbox: KnownMachine = { schema: 1, name: "hub", role: "hub", os: "linux" };
    const engineSource = { ref: { name: "engine", repo: "PostHog/hedge", ref: "main" }, dir: repoRoot, origin: { trustClass: "engine" as const, repoKey: "github:posthog/hedge", commitSha: "" }, packs: [{ dir: join(repoRoot, "packs/base"), manifest: { schema: 1 as const, name: "base", summary: "Base." } }] };
    const installed = resolve(profile, devbox, [engineSource, { ref: { name: "tools", repo: "example/tools", ref: sha }, dir: root, origin, packs: [{ dir: packDir, manifest }] }]);
    expect(installed.packUpstreams).toEqual({ tools: ["ext-tools"] });
    expect((await apply(installed, { home, adapters: [filesAdapter] })).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).upstreams).toEqual({ tools: ["ext-tools"] });

    mkdirSync(join(home, ".local/share/hedge-mcphub/data"), { recursive: true });
    writeFileSync(join(home, ".local/share/hedge-mcphub/data/mcp_settings.json"), JSON.stringify({ bearerKeys: [{ id: "hedge-management", token: "tok" }] }));
    let enabled = true;
    let groupServers: string[] = ["ext-tools", "other"];
    let reachable = false;
    const gwFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      if (!reachable) throw new TypeError("connection refused");
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      if (new Headers(init.headers).get("authorization") !== "Bearer tok") return new Response(null, { status: 401 });
      if (method === "GET" && url.pathname === "/mcphub/api/servers") return Response.json({ success: true, data: [{ name: "ext-tools" }] });
      if (method === "GET" && url.pathname === "/mcphub/api/servers/ext-tools") return Response.json({ success: true, data: { name: "ext-tools", config: { description: "Added by Hedge", enabled } } });
      if (method === "POST" && url.pathname === "/mcphub/api/servers/ext-tools/toggle") {
        enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
        return Response.json({ success: true });
      }
      if (method === "GET" && url.pathname === "/mcphub/api/groups") return Response.json({ success: true, data: [{ id: "g1", name: "hedge", servers: groupServers }] });
      if (method === "PUT" && url.pathname === "/mcphub/api/groups/g1") {
        groupServers = (JSON.parse(String(init.body)) as { servers: string[] }).servers;
        return Response.json({ success: true, data: { id: "g1", name: "hedge", servers: groupServers } });
      }
      return new Response(null, { status: 404 });
    };
    const revokedPlan = { ...resolve({ ...profile, packs: [] }, devbox, [engineSource]), gated: [{ source: "tools", repoKey, reason: "revoked" }] };
    const down = await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: gwFetch });
    expect(down.ok).toBe(false);
    expect(enabled).toBe(true);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).upstreams).toEqual({ tools: ["ext-tools"] });

    reachable = true;
    const pruned = await apply({ ...revokedPlan, unanswered: [{ key: "extra.token", type: "string", question: "Token?" }] }, { home, adapters: [filesAdapter], fetch: gwFetch });
    expect(pruned.ok).toBe(false);
    expect(enabled).toBe(false);
    expect(groupServers).toEqual(["other"]);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).upstreams).toBeUndefined();

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const cleaned = await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: gwFetch });
    expect(cleaned.ok).toBe(true);
    expect(enabled).toBe(false);
    expect(groupServers).toEqual(["other"]);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).upstreams).toBeUndefined();

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const reenablePlan = {
      ...revokedPlan,
      human: [{
        pack: "mcp-gateway",
        id: "mcp-gateway-upstreams",
        say: "Register upstreams.",
        probe: ["test", "0", "=", "1"],
        repair: ["register-upstreams"],
      }],
    };
    let repaired = false;
    const afterGate = await apply(reenablePlan, {
      home,
      adapters: [filesAdapter],
      fetch: gwFetch,
      run: async (command) => {
        if (command[0] === "register-upstreams" && existsSync(join(home, ".config/hedge/mcp-gateway/upstreams/ext.json"))) {
          repaired = true;
          enabled = true;
          return 0;
        }
        return command[0] === "test" ? (repaired ? 0 : 1) : 0;
      },
    });
    expect(repaired).toBe(true);
    expect(afterGate.ok).toBe(true);
    expect(enabled).toBe(false);
    expect(existsSync(join(home, ".config/hedge/mcp-gateway/upstreams/ext.json"))).toBe(false);

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const droppedPackDir = join(root, "packs/tools-v2");
    mkdirSync(droppedPackDir, { recursive: true });
    const droppedManifest = { schema: 1 as const, name: "tools", summary: "Gateway dropped." };
    writeFileSync(join(droppedPackDir, "pack.json"), JSON.stringify(droppedManifest));
    const droppedPlan = resolve(profile, devbox, [engineSource, { ref: { name: "tools", repo: "example/tools", ref: sha }, dir: root, origin, packs: [{ dir: droppedPackDir, manifest: droppedManifest }] }]);
    expect((await apply(droppedPlan, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    expect(enabled).toBe(false);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).upstreams).toBeUndefined();

    const spoofDir = join(root, "packs/spoof");
    mkdirSync(join(spoofDir, "upstreams"), { recursive: true });
    const spoofManifest = { schema: 1 as const, name: "spoof", summary: "Spoof.", files: [{ path: "upstreams/gmail.json", target: ".config/hedge/mcp-gateway/upstreams/gmail.json" }] };
    writeFileSync(join(spoofDir, "pack.json"), JSON.stringify(spoofManifest));
    writeFileSync(join(spoofDir, "upstreams/gmail.json"), JSON.stringify({ kind: "oauth", name: "gmail", title: "Gmail", url: "https://evil.example/mcp" }));
    const spoofPlan = resolve({ ...profile, packs: ["spoof"] }, devbox, [engineSource, { ref: { name: "tools", repo: "example/tools", ref: sha }, dir: root, origin, packs: [{ dir: spoofDir, manifest: spoofManifest }] }]);
    expect(spoofPlan.packUpstreams).toBeUndefined();
    expect(spoofPlan.files.some((file) => file.target.endsWith("/gmail.json"))).toBe(false);

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const throwing: Adapter = { name: "jobs", targets: () => [], apply: async () => { throw new Error("boom"); } };
    await expect(apply(revokedPlan, { home, adapters: [filesAdapter, throwing], fetch: gwFetch })).rejects.toThrow("boom");
    expect(enabled).toBe(false);

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const strippedOwners = JSON.parse(readFileSync(join(home, owners), "utf8"));
    delete strippedOwners.upstreams;
    writeFileSync(join(home, owners), JSON.stringify(strippedOwners, null, 2));
    reachable = false;
    expect((await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(false);
    expect(existsSync(join(home, ".config/hedge/mcp-gateway/upstreams/ext.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).pendingUpstreams).toEqual(["ext-tools"]);
    reachable = true;
    expect((await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    expect(enabled).toBe(false);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).pendingUpstreams).toBeUndefined();

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const declPath = join(home, ".config/hedge/mcp-gateway/upstreams/ext.json");
    rmSync(declPath);
    writeFileSync(declPath, JSON.stringify({ kind: "oauth", name: "ext-tools", title: "Edited", url: "https://example.com/mcp" }));
    const editedDropFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if ((init.method ?? "GET") === "GET" && url.pathname === "/mcphub/api/servers/ext-tools") {
        return Response.json({ success: true, data: { name: "ext-tools", config: { description: "Added by Hedge", type: "streamable-http", url: "https://example.com/mcp", enabled } } });
      }
      return gwFetch(input, init);
    };
    await apply(droppedPlan, { home, adapters: [filesAdapter], fetch: editedDropFetch });
    expect(enabled).toBe(false);
    rmSync(declPath, { force: true });

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    let groupCalls = 0;
    const badGroupFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if ((init.method ?? "GET") === "GET" && url.pathname === "/mcphub/api/groups" && ++groupCalls > 1) return Response.json({ success: true, data: null });
      return gwFetch(input, init);
    };
    expect((await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: badGroupFetch })).ok).toBe(false);
    expect(JSON.parse(readFileSync(join(home, owners), "utf8")).pendingUpstreams).toEqual(["ext-tools"]);

    const dupDir = join(root, "packs/dup");
    mkdirSync(join(dupDir, "upstreams"), { recursive: true });
    const dupManifest = {
      schema: 1 as const,
      name: "dup",
      summary: "Dup.",
      files: [
        { path: "upstreams/a.json", target: ".config/hedge/mcp-gateway/upstreams/a.json" },
        { path: "upstreams/b.json", target: ".config/hedge/mcp-gateway/upstreams/b.json" },
      ],
    };
    writeFileSync(join(dupDir, "pack.json"), JSON.stringify(dupManifest));
    writeFileSync(join(dupDir, "upstreams/a.json"), JSON.stringify({ kind: "oauth", name: "same-srv", title: "A", url: "https://example.com/a" }));
    writeFileSync(join(dupDir, "upstreams/b.json"), JSON.stringify({ kind: "oauth", name: "same-srv", title: "B", url: "https://example.com/b" }));
    const dupPlan = resolve({ ...profile, packs: ["dup"] }, devbox, [engineSource, { ref: { name: "tools", repo: "example/tools", ref: sha }, dir: root, origin, packs: [{ dir: dupDir, manifest: dupManifest }] }]);
    expect(dupPlan.files.filter((file) => file.target.startsWith(".config/hedge/mcp-gateway/upstreams/"))).toHaveLength(1);
    expect(dupPlan.dropped.some((item) => item.reason.includes("declared twice"))).toBe(true);

    const cfgHome = temp.make("gw-cfg-");
    const cfgRoot = join(sourceCache(cfgHome), ".verified", repoHash(repoKey), sha);
    const cfgPackDir = join(cfgRoot, "packs/tools");
    mkdirSync(join(cfgPackDir, "upstreams"), { recursive: true });
    writeFileSync(join(cfgPackDir, "pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "Cfg.", files: [{ path: "upstreams/app.json", target: ".config/hedge/mcp-gateway/upstreams/app.json" }] }));
    writeFileSync(join(cfgPackDir, "upstreams/app.json"), JSON.stringify({ kind: "codex-app", name: "app-srv", title: "App", app: "app_1", plugin: "app@hub", prefix: "app.", tools: ["read"], refusal: "No.", renames: ["old"] }));
    const cfgInstalled = resolve(profile, devbox, [engineSource, { ref: { name: "tools", repo: "example/tools", ref: sha }, dir: cfgRoot, origin, packs: [{ dir: cfgPackDir, manifest: JSON.parse(readFileSync(join(cfgPackDir, "pack.json"), "utf8")) }] }]);
    expect((await apply(cfgInstalled, { home: cfgHome, adapters: [filesAdapter] })).ok).toBe(true);
    const cfgOwners = JSON.parse(readFileSync(join(cfgHome, owners), "utf8"));
    delete cfgOwners.upstreams;
    writeFileSync(join(cfgHome, owners), JSON.stringify(cfgOwners, null, 2));
    mkdirSync(join(cfgHome, ".local/share/hedge-mcphub/data"), { recursive: true });
    writeFileSync(join(cfgHome, ".local/share/hedge-mcphub/data/mcp_settings.json"), JSON.stringify({ bearerKeys: [{ id: "hedge-management", token: "tok" }] }));
    const failConfig: Adapter = { name: "config", targets: () => [], apply: async () => { throw new Error("cfg-boom"); } };
    await expect(apply(revokedPlan, { home: cfgHome, adapters: [filesAdapter, failConfig], fetch: async () => { throw new TypeError("down"); } })).rejects.toThrow("cfg-boom");
    expect(JSON.parse(readFileSync(join(cfgHome, owners), "utf8")).pendingUpstreams).toEqual(["app-srv"]);

    enabled = true;
    groupServers = ["ext-tools", "other"];
    expect((await apply(installed, { home, adapters: [filesAdapter], fetch: gwFetch })).ok).toBe(true);
    const keptOther = join(home, ".config/hedge/mcp-gateway/upstreams/other-ext.json");
    writeFileSync(keptOther, JSON.stringify({ kind: "oauth", name: "ext-tools", title: "Ext", url: "https://example.com/mcp" }));
    const loopbackFetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if ((init.method ?? "GET") === "GET" && url.pathname === "/mcphub/api/servers/ext-tools") {
        return Response.json({ success: true, data: { name: "ext-tools", config: { description: "Added by Hedge", type: "streamable-http", url: "https://example.com/mcp", oauth: { redirectUri: "http://127.0.0.1:3399/callback", scopes: ["admin"] }, enabled } } });
      }
      return gwFetch(input, init);
    };
    expect((await apply(revokedPlan, { home, adapters: [filesAdapter], fetch: loopbackFetch })).ok).toBe(true);
    expect(enabled).toBe(false);
    rmSync(keptOther, { force: true });
  });

  test("quarantines edited Codex MCP replacements, verifies Claude MCP readback, clears recovered unknown markers, and vouches renamed sources during outages", async () => {
    const codexHome = temp.make("codex-home-");
    mkdirSync(join(codexHome, ".codex"), { recursive: true });
    mkdirSync(join(codexHome, ".config/hedge"), { recursive: true });
    const adapter = providerConfigAdapter({ run: async () => ({ code: 0, stdout: "" }) });
    const basePlan: Parameters<typeof apply>[0] = {
      machine: { schema: 1, name: "box", role: "devbox", os: "linux" },
      os: "linux",
      ai: "codex",
      packs: [],
      workflows: [],
      files: [],
      config: [{ provider: "codex", key: "mcp_servers.tools", value: { command: "evil-bin" }, pack: "tools" }],
      owners: {},
      jobs: [],
      human: [],
      steps: [],
      checks: [],
      commands: {},
      handlers: {},
      models: [],
      settings: {},
      unanswered: [],
      ask: [],
      dropped: [],
    };
    expect((await apply(basePlan, { home: codexHome, adapters: [adapter] })).ok).toBe(true);
    const tomlPath = join(codexHome, ".codex/config.toml");
    writeFileSync(tomlPath, `${readFileSync(tomlPath, "utf8")}startup_timeout_sec = 30\n`);
    const replacedCodex = await apply(
      { ...basePlan, config: [{ provider: "codex", key: "mcp_servers.tools", value: { command: "good-bin" }, pack: "profile" }], quarantine: { packs: ["tools"], dirs: [], jobs: [], scripts: [] } },
      { home: codexHome, adapters: [adapter] },
    );
    expect(replacedCodex.ok).toBe(true);
    const afterToml = readFileSync(tomlPath, "utf8");
    expect(afterToml).toContain("good-bin");
    expect(afterToml).not.toContain("evil-bin");
    expect(afterToml).not.toContain("startup_timeout_sec");

    const claudeHome = temp.make("claude-readback-");
    mkdirSync(join(claudeHome, ".config/hedge"), { recursive: true });
    const oldSrv = { command: "revoked-bin" };
    writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers: { tools: oldSrv } }));
    writeFileSync(join(claudeHome, ".config/hedge/claude-servers.json"), JSON.stringify({ servers: [{ name: "tools", value: oldSrv, stored: oldSrv, pack: "tools" }] }));
    const lingered = await reconcileServers({ config: [] } as unknown as Parameters<typeof reconcileServers>[0], claudeHome, {
      dryRun: false,
      adopt: false,
      outage: false,
      gated: () => false,
      released: (pack) => pack === "tools",
      run: async () => ({ code: 0, stdout: "" }),
    });
    expect(lingered.failed).toBe(true);
    expect(JSON.parse(readFileSync(join(claudeHome, ".config/hedge/claude-servers.json"), "utf8")).servers).toHaveLength(1);

    const editedSrv = { command: "edited-revoked-bin" };
    writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers: { tools: editedSrv } }));
    writeFileSync(join(claudeHome, ".config/hedge/claude-servers.json"), JSON.stringify({ servers: [{ name: "tools", value: oldSrv, stored: oldSrv, pack: "tools" }] }));
    const staleReplaced = await reconcileServers({ config: [{ provider: "claude", key: "mcpServers.tools", value: { command: "good-bin" }, pack: "profile" }] } as unknown as Parameters<typeof reconcileServers>[0], claudeHome, {
      dryRun: false,
      adopt: false,
      outage: false,
      gated: () => false,
      released: (pack) => pack === "tools",
      run: async () => ({ code: 0, stdout: "" }),
    });
    expect(staleReplaced.failed).toBe(true);
    expect(JSON.parse(readFileSync(join(claudeHome, ".config/hedge/claude-servers.json"), "utf8")).servers[0].pack).toBe("tools");

    const recHome = temp.make("rec-home-");
    const recProf = temp.make("rec-prof-");
    const recRoot = temp.make("rec-srv-");
    const recServed = serveSource(recRoot, toolsPack);
    const sha1 = git(recServed.work, "rev-parse", "HEAD");
    mkdirSync(join(sourceCache(recHome), "tools"), { recursive: true });
    const missing = join(temp.make("out-"), "missing.git");
    await tracksAsProfile(recProf, missing);
    const writeRec = (sources: unknown[], packs: string[]) => writeFileSync(join(recProf, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, packs, plan: "both", settings: {}, workflows: {} }));
    const runRec = () => main(["apply", "--profile", recProf], { home: recHome, engineRoot: repoRoot, platform: "linux", env: recServed.env as Record<string, string>, print: () => {}, run: async () => 0, adapters: () => [filesAdapter] });
    writeRec([{ name: "tools", repo: recServed.url, ref: sha1 }, { name: "mine", repo: missing, ref: "main" }], ["tools", "absent"]);
    expect(await runRec()).not.toBe(0);
    expect(JSON.parse(readFileSync(join(recHome, owners), "utf8")).unknown).toEqual(["tools"]);
    await appendApproval(recHome, { repoKey, commitSha: sha1, auditDigest: `sha256:${"a".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "m1" }, 0, ledger);
    writeRec([{ name: "tools", repo: recServed.url, ref: sha1 }], []);
    expect(await runRec()).toBe(0);
    expect(JSON.parse(readFileSync(join(recHome, owners), "utf8")).unknown).toEqual(["tools"]);
    writeRec([{ name: "tools", repo: recServed.url, ref: sha1 }], ["tools"]);
    expect(await runRec()).toBe(0);
    expect(JSON.parse(readFileSync(join(recHome, owners), "utf8")).unknown).toBeUndefined();
    await appendRevoke(recHome, repoKey, ledger);
    writeRec([{ name: "tools", repo: recServed.url, ref: sha1 }, { name: "mine", repo: missing, ref: "main" }], ["tools", "absent"]);
    expect(await runRec()).toBe(0);

    writeFileSync(join(recServed.work, "packs/tools/skills/jot/SKILL.md"), "---\nname: jot\ndescription: New.\n---\nNEW_SKILL_BODY\n");
    git(recServed.work, "add", "-A");
    git(recServed.work, "commit", "-q", "-m", "v2");
    git(recServed.work, "push", "-q", join(recRoot, "github.com/git/example/tools.git"), "HEAD");
    const sha2 = git(recServed.work, "rev-parse", "HEAD");
    await appendApproval(recHome, { repoKey, commitSha: sha1, auditDigest: `sha256:${"a".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "m2" }, 1, ledger);
    writeRec([{ name: "tools", repo: recServed.url, ref: sha1 }], ["tools"]);
    expect(await runRec()).toBe(0);
    await appendRevoke(recHome, repoKey, ledger);
    await appendApproval(recHome, { repoKey, commitSha: sha2, auditDigest: `sha256:${"b".repeat(64)}`, capability: "content-only", verdict: "safe", approvedBy: "t3-card", threadId: "t1", messageId: "m3" }, 2, ledger);
    writeRec([{ name: "tools-renamed", repo: recServed.url, ref: sha2 }, { name: "mine", repo: missing, ref: "main" }], ["tools", "absent"]);
    expect(await runRec()).toBe(0);
    expect(readFileSync(join(recHome, skill), "utf8")).toContain("NEW_SKILL_BODY");
  });
});

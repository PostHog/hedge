import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "./cli.ts";
import { appendApproval, appendRevoke, type LedgerOptions } from "./pack/approval-ledger.ts";
import { filesAdapter, type Adapter } from "./reconciler/apply.ts";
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
});

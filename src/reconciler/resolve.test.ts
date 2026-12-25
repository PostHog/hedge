import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks, parseManifest } from "../pack/manifest.ts";
import type { AvailableSource, FetchedSource, KnownMachine, MachineRole, PackManifest, Plan, Profile, Workflow } from "../pack/types.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSource, resolveEngine, skillSources } from "../testing/packs.ts";
import { apply, check } from "./apply.ts";
import { resolve, ResolveError } from "./resolve.ts";

const fixtures = join(import.meta.dir, "fixtures");
let engine: AvailableSource;
let agentSkills: FetchedSource;

beforeAll(async () => {
  const dir = join(fixtures, "engine");
  engine = { ref: { name: "engine", repo: "PostHog/hedge", ref: "v0.1.0" }, dir, packs: await loadPacks(dir) };
  agentSkills = { ref: { name: "agent-skills", repo: "Silthus/agent-skills", ref: "v1" }, dir: join(fixtures, "agent-skills"), packs: [] };
});

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    schema: 1,
    dir: "/profile",
    engine: { repo: "PostHog/hedge", ref: "v0.1.0", channel: "release" },
    sources: [],
    packs: ["pull-requests", "orchestration"],
    plan: "both",
    settings: { "pull-requests.reviewer": "other", "orchestration.tracker": "me/hedge-profile" },
    workflows: {},
    ...overrides,
  };
}

const mac: KnownMachine = { schema: 1, role: "mac", os: "darwin" };
const devbox: KnownMachine = { schema: 1, role: "devbox", os: "linux" };

function plan(overrides: Partial<Profile> = {}, machine = mac, sources = [engine, agentSkills]) {
  return resolve(profile(overrides), machine, sources);
}

function file(result: Plan, target: string) {
  const found = result.files.find((item) => item.target === target);
  if (!found || !("content" in found)) throw new Error(`no content file ${target}`);
  return found.content;
}

function withPack(manifest: PackManifest, files: Record<string, string> = {}): AvailableSource {
  const dir = temp.make("source-");
  const packDir = join(dir, "packs", manifest.name);
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "pack.json"), JSON.stringify(manifest));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(packDir, path, ".."), { recursive: true });
    writeFileSync(join(packDir, path), content);
  }
  return { ref: { name: manifest.name, repo: dir, ref: "v1" }, dir, packs: [{ manifest, dir: packDir }] };
}

const validPack = (manifest: PackManifest) => withPack(parseManifest(manifest, manifest.name));

const temp = tempDirs();
afterAll(() => temp.cleanup());

describe("resolve", () => {
  test("builds AGENTS.md from fragments in pack order with about me last", () => {
    const content = file(plan({ aboutMe: "I review every diff.\n" }), ".agents/AGENTS.md");
    expect(content).toBe("# Agent rules\n\nConfirm before a destructive action.\n\n## Pull requests\n\nOpen every pull request as a draft.\n\n## About me\n\nI review every diff.\n");
    expect(file(plan(), ".codex/AGENTS.md")).toBe(file(plan(), ".claude/rules/hedge.md"));
    expect(file(plan(), ".gemini/AGENTS.md")).toBe(file(plan(), ".agents/AGENTS.md"));
  });

  test("appends named sections from other packs to the owning guide", () => {
    expect(file(plan(), ".agents/guides/coding-standards.md")).toBe("# Coding standards\n\nKeep it simple.\n\n## Pull requests\n\nKeep each pull request under 400 lines.\n");
  });

  describe("a section that repeats a heading of its guide", () => {
    const owner = "# Coding standards\n\n## Tests\n\nWrite the test first.\n";
    const repeats = (section: string, text: string, ownerText = owner) => {
      const base = withPack({ schema: 1, name: "standards", summary: "Standards.", guides: [{ guide: "rules", path: "rules.md" }] }, { "rules.md": ownerText });
      const extra = withPack({ schema: 1, name: "mine", summary: "Mine.", guides: [{ guide: "rules", section, path: "mine.md" }] }, { "mine.md": text });
      return plan({ packs: ["standards", "mine"] }, mac, [engine, base, extra]);
    };

    test("is written and reported as a to-do in any letter case", async () => {
      const home = temp.make("home-");
      const report = await apply(repeats("My rules", "### tests\n\nWrite the test first, always.\n"), { home });
      expect(report.ok).toBe(true);
      expect(readFileSync(join(home, ".agents/guides/rules.md"), "utf8")).toContain("### tests\n\nWrite the test first, always.");
      expect(report.findings.filter((finding) => finding.say.includes("repeats the heading"))).toEqual([expect.objectContaining({ pack: "mine", todo: true, say: expect.stringContaining('Section "My rules" of the mine pack repeats the heading "tests" of standards') })]);
    });

    const todos = async (result: Plan) => (await apply(result, { home: temp.make("home-"), dryRun: true })).findings.flatMap((finding) => {
      const heading = finding.todo ? finding.say.match(/ repeats the heading "(.+?)" of /)?.[1] : undefined;
      return heading === undefined ? [] : [heading];
    });

    test("is reported when its own title repeats a heading", async () => {
      expect(await todos(repeats("tEsTs", "Name each test after its behaviour.\n"))).toEqual(["tEsTs"]);
    });

    test("is reported once for each heading it repeats", async () => {
      expect(await todos(repeats("My rules", "### Tests\n\n### Naming\n", "# Coding standards\n\n## Tests\n\n## Naming\n"))).toEqual(["Tests", "Naming"]);
    });

    test("is found between two horizontal rules at the top of the guide", async () => {
      expect(await todos(repeats("My rules", "### Tests\n", "---\n## Tests\n---\n\nMore\n"))).toEqual(["Tests"]);
    });

    test("is reported once when its title and its text repeat the same heading", async () => {
      expect(await todos(repeats("Tests", "### tests\n"))).toEqual(["Tests"]);
    });

    test.each([
      ["a final sigma", "Σ", "ς"],
      ["a capital sharp s", "Maße", "MAẞE"],
    ])("is matched with %s in another case", async (_, ownerHeading, heading) => {
      expect(await todos(repeats("My rules", `### ${heading}\n`, `# Rules\n\n## ${ownerHeading}\n`))).toEqual([heading]);
    });

    test("is not matched with a different letter, such as a dotless i", async () => {
      expect(await todos(repeats("My rules", "### Codıng preferences\n", "# Rules\n\n## Coding preferences\n"))).toEqual([]);
    });

    test("is not looked for on a Bun without a Markdown parser, and the section is still written", async () => {
      const bun = Bun as { markdown?: unknown };
      const parser = bun.markdown;
      bun.markdown = undefined;
      try {
        const home = temp.make("home-");
        const report = await apply(repeats("My rules", "### Tests\n"), { home });
        expect(report.findings.filter((finding) => finding.say.includes("repeats the heading"))).toEqual([]);
        expect(readFileSync(join(home, ".agents/guides/rules.md"), "utf8")).toContain("## My rules\n\n### Tests");
      } finally {
        bun.markdown = parser;
      }
    });

    test("is found in setext and indented headings", async () => {
      expect(await todos(repeats("My rules", "  ## Tests\n"))).toEqual(["Tests"]);
      expect(await todos(repeats("My rules", "Tests\n-----\n"))).toEqual(["Tests"]);
    });

    test.each([
      ["a code block of the guide", "My rules", "### Tests\n", "# Coding standards\n\n````md\n```\n## Tests\n````\n"],
      ["a code block of the section", "My rules", "````md\n```\n## Tests\n````\n", owner],
      ["an HTML comment", "My rules", "<!--\n## Tests\n-->\n", owner],
      ["a closing hash that is part of the text", "My rules", "## Tests#\n", owner],
    ])("is not found in %s", async (_, section, text, ownerText) => {
      expect(await todos(repeats(section, text, ownerText))).toEqual([]);
    });
  });

  test("throws when two packs own the same guide", () => {
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", guides: [{ guide: "coding-standards", path: "g.md" }] }, { "g.md": "x" });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow("guide coding-standards is owned by both base and rival");
  });

  test("writes skill settings from answers and defaults and lists what is unanswered", () => {
    const result = plan({ settings: { "pull-requests.reviewer": "other" } });
    const settings = file(result, ".agents/guides/skill-settings.md");
    expect(settings).toContain("- `base.heavySlots`: `2`. How many heavy commands may run at once?");
    expect(settings).toContain("- `pull-requests.reviewer`: `other`.");
    expect(result.unanswered.map((setting) => setting.key)).toEqual(["orchestration.tracker"]);
  });

  test("links pack skills and skills from another source", () => {
    const links = plan().files.filter((item) => "source" in item);
    expect(links).toEqual([
      { target: ".agents/skills/full-stop", source: join(fixtures, "engine/packs/pull-requests/skills/full-stop") },
      { target: ".claude/skills/full-stop", source: join(fixtures, "engine/packs/pull-requests/skills/full-stop") },
      { target: ".gemini/config/skills/full-stop", source: join(fixtures, "engine/packs/pull-requests/skills/full-stop") },
      { target: ".agents/skills/writing-voice", source: join(fixtures, "agent-skills/skills/communication/writing-voice") },
      { target: ".claude/skills/writing-voice", source: join(fixtures, "agent-skills/skills/communication/writing-voice") },
      { target: ".gemini/config/skills/writing-voice", source: join(fixtures, "agent-skills/skills/communication/writing-voice") },
    ]);
  });

  test("lets a profile skill replace a pack skill of the same name", () => {
    const dir = temp.make("profile-");
    mkdirSync(join(dir, "skills/writing-voice"), { recursive: true });
    const result = plan({ dir, overrides: { skills: ["skills/writing-voice"] } });
    expect(result.files.filter((item) => item.target.endsWith("/writing-voice"))).toEqual([
      { target: ".agents/skills/writing-voice", source: join(dir, "skills/writing-voice") },
      { target: ".claude/skills/writing-voice", source: join(dir, "skills/writing-voice") },
      { target: ".gemini/config/skills/writing-voice", source: join(dir, "skills/writing-voice") },
    ]);
    expect(result.dropped).toContainEqual({ pack: "pull-requests", item: "skill agent-skills:communication/writing-voice", reason: "your profile replaces it" });
  });

  test("drops skills of an unreachable source with a reason", () => {
    const result = plan({}, mac, [engine, { ref: agentSkills.ref, error: "offline" }]);
    expect(result.files.some((item) => item.target.endsWith("writing-voice"))).toBe(false);
    expect(result.dropped).toContainEqual({ pack: "pull-requests", item: "skill agent-skills:communication/writing-voice", reason: "its source is unreachable" });
  });

  describe("a third-party source", () => {
    const origin = { trustClass: "third-party" as const, repoKey: "github:example/tools", commitSha: "a".repeat(40) };
    const outside = (source: AvailableSource): AvailableSource => ({ ...source, origin });

    test("a missing skill at an approved pin lets held links retire before it reports the rollback fix", async () => {
      const home = temp.make("home-");
      const dir = join(home, ".local/share/hedge/sources/notes");
      const notes = { ref: { name: "notes", repo: "example/notes", ref: "main" }, dir, packs: [] };
      mkdirSync(join(dir, "skills/jot"), { recursive: true });
      const target = join(home, ".agents/skills/jot");
      await apply(plan({ overrides: { skills: ["notes:jot"] } }, mac, [engine, agentSkills, notes]), { home });
      expect(existsSync(target)).toBe(true);
      const held = { ref: notes.ref, error: "unapproved", gated: { repoKey: "github:example/notes" } };
      const ref = { ...agentSkills.ref, ref: origin.commitSha };
      const newer = outside({ ref, dir: temp.make("source-"), packs: [] });
      await apply(plan({ settings: {} }, mac, [engine, newer, held]), { home });
      expect(existsSync(target)).toBe(false);
      await expect(apply(plan({}, mac, [engine, newer]), { home })).rejects.toThrow("then run hedge apply");
    });

    test("drops a skill of a held source apart from an unreachable one, and names who holds it", () => {
      const result = plan({}, mac, [engine, { ref: agentSkills.ref, error: "nobody approved it", gated: { repoKey: "github:silthus/agent-skills" } }]);
      expect(result.files.some((item) => item.target.endsWith("writing-voice"))).toBe(false);
      expect(result.dropped).toContainEqual({ pack: "pull-requests", item: "skill agent-skills:communication/writing-voice", reason: "Hedge holds its source agent-skills until you approve it", shown: true });
      expect(result.gated).toEqual([{ source: "agent-skills", repoKey: "github:silthus/agent-skills", reason: "nobody approved it" }]);
    });

    test("names the held sources a listed pack waits for, not an outage", () => {
      const result = plan({ packs: ["tools"] }, mac, [engine, { ref: { name: "tools", repo: "example/tools", ref: "a".repeat(40) }, error: "nobody approved it", gated: { repoKey: origin.repoKey } }]);
      expect(result.packs.find((pack) => pack.name === "tools")).toMatchObject({ available: false, reason: "not found; Hedge holds the sources tools until you approve them" });
    });

    test("writes only under its own folders and MCP keys, and drops every other target and config key", () => {
      const tools = outside(validPack({ schema: 1, name: "tools", summary: "Tools.", files: [{ target: ".config/hedge/packs/tools/notes.md", path: "notes.md" }, { target: ".bashrc", path: "notes.md" }], config: [{ provider: "claude", key: "mcpServers.tools", value: { command: "tools" } }, { provider: "claude", key: "permissions.defaultMode", value: "plan" }] }));
      writeFileSync(join(tools.dir, "packs/tools/notes.md"), "Notes.\n");
      const result = plan({ packs: ["tools"] }, mac, [engine, tools]);
      expect(result.files.map((item) => item.target)).toContain(".config/hedge/packs/tools/notes.md");
      expect(result.files.map((item) => item.target)).not.toContain(".bashrc");
      expect(result.config.map((entry) => `${entry.provider}:${entry.key}`)).toContain("claude:mcpServers.tools");
      expect(result.owners["claude:permissions.defaultMode"]).toBe("base");
      expect(result.dropped).toContainEqual({ pack: "tools", item: "file .bashrc", reason: "a third-party pack may not write there", shown: true });
      expect(result.dropped).toContainEqual({ pack: "tools", item: "config claude:permissions.defaultMode", reason: "a third-party pack may not write there", shown: true });
    });

    test("runs no pack.ts", () => {
      const tools = outside(validPack({ schema: 1, name: "tools", summary: "Tools." }));
      const code = { settingKey: () => "", serviceId: () => "", workflowId: () => "", repairs: {}, commands: {} } as unknown as NonNullable<AvailableSource["packs"][number]["code"]>;
      const result = plan({ packs: ["tools"] }, mac, [engine, { ...tools, packs: tools.packs.map((pack) => ({ ...pack, code })) }]);
      expect(result.packs.find((pack) => pack.name === "tools")).toMatchObject({ available: false, reason: "a third-party pack runs no pack.ts", origin });
    });
  });

  describe("skills a linked skill requires", () => {
    function skillSource(name: string, skills: Record<string, string | undefined>): AvailableSource {
      const dir = temp.make(`${name}-`);
      for (const [path, requires] of Object.entries(skills)) writeSkill(join(dir, "skills", path), requires);
      return { ref: { name, repo: `owner/${name}`, ref: "v1" }, dir, packs: [] };
    }

    function writeSkill(dir: string, requires?: string, { start = "", description = "A skill." } = {}) {
      mkdirSync(dir, { recursive: true });
      const front = requires === undefined ? "" : `metadata:\n  requires: ${requires}\n`;
      writeFileSync(join(dir, "SKILL.md"), `${start}---\nname: ${dir.split("/").at(-1)}\ndescription: ${description}\n${front}---\n\n# Skill\n`);
    }

    function callerProfile(requires?: string, header?: { start?: string; description?: string }) {
      const dir = temp.make("profile-");
      writeSkill(join(dir, "skills/caller"), requires, header);
      return { dir, overrides: { skills: ["skills/caller"] } };
    }

    const linked = (result: Plan) => Object.fromEntries(result.files.filter((item) => "source" in item && item.target.startsWith(".agents/skills/")).map((item) => [item.target.slice(".agents/skills/".length), "source" in item ? item.source : ""]));

    const doctor = async (result: Plan) => (await check(result, { home: temp.make("home-") })).findings.map((finding) => finding.say).filter((say) => say.startsWith("Hedge leaves out"));

    test("links each skill a linked skill requires from any skill source, and what those require in turn", () => {
      const matt = skillSource("matt", { "engineering/code-review": "handoff", "productivity/handoff": undefined, "engineering/tdd": undefined });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]);
      expect(linked(result)).toMatchObject({ "code-review": join(matt.dir, "skills/engineering/code-review"), handoff: join(matt.dir, "skills/productivity/handoff") });
      expect(linked(result).tdd).toBeUndefined();
    });

    test("reads names split by any whitespace", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined, "engineering/retro": undefined });
      const result = plan(callerProfile("|\n    code-review\n    retro"), mac, [engine, agentSkills, matt]);
      expect(Object.keys(linked(result)).sort()).toEqual(["caller", "code-review", "full-stop", "retro", "writing-voice"]);
    });

    test("reads front matter after a byte order mark", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan(callerProfile("code-review", { start: "\uFEFF" }), mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("stops at a cycle without naming a skill in doctor", async () => {
      const matt = skillSource("matt", { "engineering/code-review": "caller retro", "engineering/retro": "code-review" });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]);
      expect(Object.keys(linked(result)).sort()).toEqual(["caller", "code-review", "full-stop", "retro", "writing-voice"]);
      expect(await doctor(result)).toEqual([]);
    });

    test("keeps a skill a pack or the profile already links in place of a source's copy", () => {
      const matt = skillSource("matt", { "engineering/full-stop": undefined });
      const result = plan(callerProfile("full-stop"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["full-stop"]).toBe(join(fixtures, "engine/packs/pull-requests/skills/full-stop"));
    });

    test("never takes a required skill from a deprecated or in-progress folder in any case", () => {
      const upper = skillSource("upper", { "Deprecated/retro": undefined, "In-Progress/handoff": undefined });
      const none = plan(callerProfile("retro handoff"), mac, [engine, agentSkills, upper]);
      expect(linked(none).retro).toBeUndefined();
      expect(linked(none).handoff).toBeUndefined();
    });

    test("never takes a required skill from a deprecated or in-progress folder", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined, "deprecated/code-review": undefined, "in-progress/handoff": undefined });
      const result = plan(callerProfile("code-review handoff"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
      expect(linked(result).handoff).toBeUndefined();
    });

    test("names in doctor a required skill that no source has, or that two sources have, and keeps the caller", async () => {
      const matt = skillSource("matt", { "engineering/retro": undefined });
      const other = skillSource("other", { "misc/retro": undefined });
      const caller = callerProfile("handoff retro handoff");
      const result = plan(caller, mac, [engine, agentSkills, matt, other]);
      expect(linked(result).caller).toBe(join(caller.dir, "skills/caller"));
      expect(linked(result).retro).toBeUndefined();
      expect(await doctor(result)).toEqual([
        "Hedge leaves out the skill handoff: caller needs it, and no skill source has it.",
        `Hedge leaves out the skill retro: caller needs it, and the skill sources have more than one copy: ${join(matt.dir, "skills/engineering/retro")}, ${join(other.dir, "skills/misc/retro")}.`,
      ]);
    });

    test("while a source is unreachable, keeps each required skill's link and adds none", async () => {
      const home = temp.make("home-");
      const caller = callerProfile("code-review retro");
      const matt = skillSource("matt", { "engineering/code-review": undefined, "engineering/retro": undefined });
      const other = skillSource("other", { "misc/retro": undefined, "misc/handoff": undefined });
      await apply(plan(caller, mac, [engine, agentSkills, matt, other]), { home });
      writeSkill(join(other.dir, "skills/misc/code-review"));
      writeSkill(join(caller.dir, "skills/caller"), "code-review retro handoff");
      const report = await apply(plan(caller, mac, [engine, agentSkills, { ref: matt.ref, error: "offline" }, other]), { home });
      expect(realpathSync(join(home, ".agents/skills/code-review"))).toBe(realpathSync(join(matt.dir, "skills/engineering/code-review")));
      expect(existsSync(join(home, ".agents/skills/retro"))).toBe(false);
      expect(existsSync(join(home, ".agents/skills/handoff"))).toBe(false);
      expect(report.findings.map((finding) => finding.say)).toContainEqual(expect.stringContaining("until required skills of matt can be fetched"));
    });

    test("while a source is unreachable, keeps the links of what a held skill requires in turn", async () => {
      const home = temp.make("home-");
      const caller = callerProfile("code-review");
      const matt = skillSource("matt", { "engineering/code-review": "handoff", "productivity/handoff": undefined });
      await apply(plan(caller, mac, [engine, agentSkills, matt]), { home });
      await apply(plan(caller, mac, [engine, agentSkills, matt, { ref: { name: "never", repo: "owner/never", ref: "v1" }, error: "never fetched; run hedge apply" }]), { home });
      for (const root of [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"]) {
        expect(readlinkSync(join(home, root, "handoff"))).toBe(join(matt.dir, "skills/productivity/handoff"));
      }
    });

    test("names in doctor a caller with no SKILL.md, and links nothing from it", async () => {
      const bare = callerProfile();
      rmSync(join(bare.dir, "skills/caller/SKILL.md"));
      expect(await doctor(plan(bare, mac, [engine, agentSkills]))).toEqual(["Hedge leaves out the metadata.requires of skill caller: it has no SKILL.md."]);
    });

    test("while a source is unreachable, leaves every managed file as it is, as for an unreachable pack source", async () => {
      const home = temp.make("home-");
      const caller = callerProfile("code-review");
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const withNote = (result: Plan, note: string) => ({ ...result, files: [...result.files, { target: ".agents/note.md", content: note }] });
      await apply(withNote(plan(caller, mac, [engine, agentSkills, matt]), "first\n"), { home });
      writeSkill(join(caller.dir, "skills/caller"), "code-review handoff");
      await apply(withNote(plan(caller, mac, [engine, agentSkills, matt, { ref: { name: "never", repo: "owner/never", ref: "v1" }, error: "never fetched; run hedge apply" }]), "second\n"), { home });
      expect(readFileSync(join(home, ".agents/note.md"), "utf8")).toBe("first\n");
      expect(readlinkSync(join(home, ".agents/skills/code-review"))).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("names in doctor a requires value that is not a space-separated string", async () => {
      for (const requires of ["[code-review]", ""]) {
        expect(await doctor(plan(callerProfile(requires), mac, [engine, agentSkills]))).toEqual(["Hedge leaves out the metadata.requires of skill caller: it is not a space-separated string of skill names."]);
      }
    });

    test("names in doctor front matter it cannot read that mentions requires, in any YAML form", async () => {
      expect(await doctor(plan(callerProfile("code-review", { description: "Use when: the user asks." }), mac, [engine, agentSkills]))).toEqual(["Hedge leaves out the metadata.requires of skill caller: its front matter is not valid YAML."]);
      for (const metadata of ["{requires: code-review", '{"requires": code-review', "\n  ? requires # all of them\n  : [code-review", '{"requir\\u0065s": [code-review']) {
        const flow = callerProfile();
        writeFileSync(join(flow.dir, "skills/caller/SKILL.md"), `---\nname: caller\ndescription: A skill.\nmetadata: ${metadata}\n---\n`);
        expect(await doctor(plan(flow, mac, [engine, agentSkills]))).toEqual(["Hedge leaves out the metadata.requires of skill caller: its front matter is not valid YAML."]);
      }
    });

    test("stays quiet about front matter it cannot read that never mentions requires", async () => {
      for (const description of ["Use when: the user asks.", "Use when: the job needs: discussion."]) {
        expect(await doctor(plan(callerProfile(undefined, { description }), mac, [engine, agentSkills]))).toEqual([]);
      }
    });

    test("names in doctor a caller whose SKILL.md is a folder, and links nothing from it", async () => {
      const folder = callerProfile();
      rmSync(join(folder.dir, "skills/caller/SKILL.md"));
      mkdirSync(join(folder.dir, "skills/caller/SKILL.md"));
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan(folder, mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the metadata.requires of skill caller: its SKILL.md is not a file."]);
    });

    test("names in doctor front matter that has no closing line of its own, and links nothing from it", async () => {
      const draft = callerProfile();
      writeFileSync(join(draft.dir, "skills/caller/SKILL.md"), "---\nname: caller\ndescription: A skill.\nmetadata:\n  requires: code-review\n---draft\n");
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan(draft, mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the metadata.requires of skill caller: its front matter has no closing --- line."]);
    });

    test("leaves out a required skill whose folder a pack ships as files, and says so in doctor", async () => {
      for (const target of [".agents/skills/code-review", ".claude/skills/code-review/SKILL.md"]) {
        const shipper = withPack({ schema: 1, name: "shipper", summary: "Shipper.", files: [{ path: "code-review/SKILL.md", target }] }, { "code-review/SKILL.md": "---\nname: code-review\ndescription: A skill.\n---\n" });
        const matt = skillSource("matt", { "engineering/code-review": undefined });
        const result = plan({ ...callerProfile("code-review"), packs: ["pull-requests", "orchestration", "shipper"] }, mac, [engine, agentSkills, shipper, matt]);
        expect(result.files.filter((item) => "source" in item && item.source === join(matt.dir, "skills/engineering/code-review"))).toEqual([]);
        expect(await doctor(result)).toEqual(["Hedge leaves out the skill code-review: caller needs it, and a pack ships files in its skill folder, so Hedge links no copy of it."]);
      }
    });

    test("names in doctor a pack folder that differs from a required skill only by case", async () => {
      const shipper = withPack({ schema: 1, name: "shipper", summary: "Shipper.", files: [{ path: "notes.md", target: ".agents/skills/Code-Review/notes.md" }] }, { "notes.md": "notes\n" });
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan({ ...callerProfile("code-review"), packs: ["pull-requests", "orchestration", "shipper"] }, mac, [engine, agentSkills, shipper, matt]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the skill code-review: caller needs it, and a pack ships files in its skill folder, so Hedge links no copy of it."]);
    });

    test("while a source is unreachable, keeps a required skill's links when a pack starts shipping files in its folder, and names the source", async () => {
      const home = temp.make("home-");
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      await apply(plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]), { home });
      const shipper = withPack({ schema: 1, name: "shipper", summary: "Shipper.", files: [{ path: "notes.md", target: ".agents/skills/code-review/notes.md" }] }, { "notes.md": "notes\n" });
      const result = plan({ ...callerProfile("code-review"), packs: ["pull-requests", "orchestration", "shipper"] }, mac, [engine, agentSkills, shipper, matt, { ref: { name: "never", repo: "owner/never", ref: "v1" }, error: "never fetched; run hedge apply" }]);
      expect(await doctor(result)).toEqual(["Hedge leaves out the skills of the never source: Hedge cannot reach or search them, so it adds no required skill until it can."]);
      await apply(result, { home });
      for (const root of [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"]) expect(readlinkSync(join(home, root, "code-review"))).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("while a source is unreachable, keeps a skill link that a pack file at the same path would replace", async () => {
      const home = temp.make("home-");
      const caller = callerProfile("code-review");
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      await apply(plan(caller, mac, [engine, agentSkills, matt]), { home });
      const shipper = withPack({ schema: 1, name: "shipper", summary: "Shipper.", files: [{ path: "notes.md", target: ".agents/skills/code-review" }] }, { "notes.md": "not a skill\n" });
      await apply(plan({ ...caller, packs: ["pull-requests", "orchestration", "shipper"] }, mac, [engine, agentSkills, shipper, matt, { ref: { name: "never", repo: "owner/never", ref: "v1" }, error: "never fetched; run hedge apply" }]), { home });
      expect(readlinkSync(join(home, ".agents/skills/code-review"))).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("names in doctor broken front matter with an explicit requires key", async () => {
      const explicit = callerProfile();
      writeFileSync(join(explicit.dir, "skills/caller/SKILL.md"), "---\nname: caller\ndescription: A skill.\nmetadata:\n  ? requires\n  : [code-review\n---\n");
      expect(await doctor(plan(explicit, mac, [engine, agentSkills]))).toEqual(["Hedge leaves out the metadata.requires of skill caller: its front matter is not valid YAML."]);
    });

    test("counts a skill linked under another case as the required skill", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const upper = callerProfile("code-review");
      writeSkill(join(upper.dir, "skills/Code-Review"));
      const result = plan({ ...upper, overrides: { skills: ["skills/caller", "skills/Code-Review"] } }, mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(linked(result)["Code-Review"]).toBe(join(upper.dir, "skills/Code-Review"));
    });

    test("names in doctor a pack folder whose skills root differs only by case", async () => {
      const shipper = withPack({ schema: 1, name: "shipper", summary: "Shipper.", files: [{ path: "notes.md", target: ".agents/Skills/code-review/notes.md" }] }, { "notes.md": "notes\n" });
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan({ ...callerProfile("code-review"), packs: ["pull-requests", "orchestration", "shipper"] }, mac, [engine, agentSkills, shipper, matt]);
      expect(await doctor(result)).toEqual(["Hedge leaves out the skill code-review: caller needs it, and a pack ships files in its skill folder, so Hedge links no copy of it."]);
    });

    test("finds a required skill in a folder of any case, and links it by its folder's name", () => {
      const matt = skillSource("matt", { "engineering/Code-Review": undefined });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["Code-Review"]).toBe(join(matt.dir, "skills/engineering/Code-Review"));
    });

    test("names in doctor a required name that is no skill name, and links nothing for it", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined, "misc/café": undefined });
      const result = plan(callerProfile("Code-Review café code-review"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
      expect(linked(result)["café"]).toBeUndefined();
      expect(await doctor(result)).toEqual([
        "Hedge leaves out the skill Code-Review: caller needs it, and a skill name has only lowercase letters, digits and hyphens.",
        "Hedge leaves out the skill café: caller needs it, and a skill name has only lowercase letters, digits and hyphens.",
      ]);
    });

    test("names in doctor copies that differ only by case", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const other = skillSource("other", { "misc/CODE-REVIEW": undefined });
      expect(await doctor(plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, other]))).toEqual([`Hedge leaves out the skill code-review: caller needs it, and the skill sources have more than one copy: ${join(matt.dir, "skills/engineering/code-review")}, ${join(other.dir, "skills/misc/CODE-REVIEW")}.`]);
    });

    test("counts a source listed twice once", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
      expect(await doctor(result)).toEqual([]);
    });

    test("finds a required skill only at skills/<name> or skills/<group>/<name>", async () => {
      const deep = skillSource("deep", { "node_modules/package/code-review": undefined, "handoff": undefined });
      const result = plan(callerProfile("code-review handoff"), mac, [engine, agentSkills, deep]);
      expect(linked(result)["handoff"]).toBe(join(deep.dir, "skills/handoff"));
      expect(await doctor(result)).toEqual(["Hedge leaves out the skill code-review: caller needs it, and no skill source has it."]);
    });

    test("ends front matter at its first closing line, also when it is empty", async () => {
      const empty = callerProfile();
      writeFileSync(join(empty.dir, "skills/caller/SKILL.md"), "---\n---\n\n# Caller\n\nmetadata:\n  requires: code-review\n---\n");
      expect(await doctor(plan(empty, mac, [engine, agentSkills]))).toEqual([]);
    });

    test.skipIf(process.getuid?.() === 0)("holds a required skill's link while its source cannot be searched or is gone, and says so in doctor", async () => {
      const lockedFolder = (source: AvailableSource) => join(source.dir, "skills/.drafts");
      const breaks = [
        { lock: (source: AvailableSource) => chmodSync(source.dir, 0o000), unlock: (source: AvailableSource) => chmodSync(source.dir, 0o755) },
        { lock: (source: AvailableSource) => chmodSync(lockedFolder(source), 0o000), unlock: (source: AvailableSource) => chmodSync(lockedFolder(source), 0o755) },
        { lock: (source: AvailableSource) => rmSync(source.dir, { recursive: true }), unlock: () => {} },
      ];
      for (const { lock, unlock } of breaks) {
        const home = temp.make("home-");
        const caller = callerProfile("code-review");
        const kept = skillSource("kept", { "x/code-review": undefined });
        mkdirSync(lockedFolder(kept));
        const other = skillSource("other", { "misc/retro": undefined });
        await apply(plan(caller, mac, [engine, agentSkills, kept, other]), { home });
        writeSkill(join(other.dir, "skills/misc/code-review"));
        lock(kept);
        const result = plan(caller, mac, [engine, agentSkills, kept, other]);
        const report = await apply(result, { home });
        unlock(kept);
        expect(readlinkSync(join(home, ".agents/skills/code-review"))).toBe(join(kept.dir, "skills/x/code-review"));
        expect(report.findings.map((finding) => finding.say)).toContainEqual(expect.stringContaining("until required skills of kept can be fetched"));
        expect(await doctor(result)).toEqual(["Hedge leaves out the skills of the kept source: Hedge cannot reach or search them, so it adds no required skill until it can."]);
      }
    });

    test("says in doctor that a source it cannot fetch adds no required skill, also on a fresh home", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, { ref: { name: "never", repo: "owner/never", ref: "v1" }, error: "never fetched; run hedge apply" }]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the skills of the never source: Hedge cannot reach or search them, so it adds no required skill until it can."]);
    });

    test("treats a source checkout whose cache link lost its target as one it cannot search", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const dangling = join(temp.make("cache-"), "gone");
      symlinkSync(join(temp.make("target-"), "missing"), dangling);
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, { ref: { name: "gone", repo: "owner/gone", ref: "v1" }, dir: dangling, packs: [] }]);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the skills of the gone source: Hedge cannot reach or search them, so it adds no required skill until it can."]);
    });

    test.skipIf(process.getuid?.() === 0)("says in doctor that a source it cannot search adds no required skill, also on a fresh home", async () => {
      const locked = skillSource("locked", { "x/code-review": undefined });
      chmodSync(locked.dir, 0o000);
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, locked]);
      chmodSync(locked.dir, 0o755);
      expect(linked(result)["code-review"]).toBeUndefined();
      expect(await doctor(result)).toEqual(["Hedge leaves out the skills of the locked source: Hedge cannot reach or search them, so it adds no required skill until it can."]);
    });

    test.skipIf(process.getuid?.() === 0)("names in doctor a SKILL.md Hedge cannot read, and keeps the caller", async () => {
      const caller = callerProfile("code-review");
      chmodSync(join(caller.dir, "skills/caller/SKILL.md"), 0o000);
      const result = plan(caller, mac, [engine, agentSkills]);
      expect(linked(result).caller).toBe(join(caller.dir, "skills/caller"));
      expect(await doctor(result)).toEqual(["Hedge leaves out the metadata.requires of skill caller: its SKILL.md cannot be read."]);
    });

    test.skipIf(process.getuid?.() === 0)("names in doctor a caller whose folder Hedge cannot search, and keeps the caller", async () => {
      const caller = callerProfile("code-review");
      chmodSync(join(caller.dir, "skills/caller"), 0o600);
      const result = plan(caller, mac, [engine, agentSkills]);
      chmodSync(join(caller.dir, "skills/caller"), 0o755);
      expect(linked(result).caller).toBe(join(caller.dir, "skills/caller"));
      expect(await doctor(result)).toEqual(["Hedge leaves out the metadata.requires of skill caller: its SKILL.md cannot be read."]);
    });

    test("finds nothing in a source whose skills entry is a file, and still links from a healthy source", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const flat = temp.make("flat-");
      writeFileSync(join(flat, "skills"), "not a folder\n");
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, { ref: { name: "flat", repo: "owner/flat", ref: "v1" }, dir: flat, packs: [] }]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("finds nothing through a skills folder that is a link, and still links from a healthy source", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const outside = skillSource("outside", { "x/code-review": undefined });
      const borrowed = temp.make("borrowed-");
      symlinkSync(join(outside.dir, "skills"), join(borrowed, "skills"));
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt, { ref: { name: "borrowed", repo: "owner/borrowed", ref: "v1" }, dir: borrowed, packs: [] }]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("offers no skill whose SKILL.md is a link", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      const outside = skillSource("outside", { "x/code-review": undefined });
      mkdirSync(join(matt.dir, "skills/loop/code-review"), { recursive: true });
      symlinkSync("SKILL.md", join(matt.dir, "skills/loop/code-review/SKILL.md"));
      mkdirSync(join(matt.dir, "skills/linked/code-review"), { recursive: true });
      symlinkSync(join(outside.dir, "skills/x/code-review/SKILL.md"), join(matt.dir, "skills/linked/code-review/SKILL.md"));
      mkdirSync(join(matt.dir, "skills/held/code-review/in-progress"), { recursive: true });
      writeFileSync(join(matt.dir, "skills/held/code-review/in-progress/definition.md"), "---\nname: code-review\ndescription: A draft.\n---\n");
      symlinkSync("in-progress/definition.md", join(matt.dir, "skills/held/code-review/SKILL.md"));
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("looks for no skill inside a folder whose SKILL.md is a link", () => {
      const matt = skillSource("matt", { "demo": undefined });
      rmSync(join(matt.dir, "skills/demo/SKILL.md"));
      symlinkSync("definition.md", join(matt.dir, "skills/demo/SKILL.md"));
      writeSkill(join(matt.dir, "skills/demo/retro"));
      const result = plan(callerProfile("retro"), mac, [engine, agentSkills, matt]);
      expect(linked(result).retro).toBeUndefined();
    });

    test("offers no skill whose SKILL.md is a folder", () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      mkdirSync(join(matt.dir, "skills/misc/code-review/SKILL.md"), { recursive: true });
      const result = plan(callerProfile("code-review"), mac, [engine, agentSkills, matt]);
      expect(linked(result)["code-review"]).toBe(join(matt.dir, "skills/engineering/code-review"));
    });

    test("names in doctor a caller whose SKILL.md is a link, follows no link, and keeps the caller", async () => {
      const matt = skillSource("matt", { "engineering/code-review": undefined });
      for (const target of ["parts/definition.md", "gone.md"]) {
        const caller = callerProfile("code-review");
        const callerDir = join(caller.dir, "skills/caller");
        mkdirSync(join(callerDir, "parts"));
        writeFileSync(join(callerDir, "parts/definition.md"), readFileSync(join(callerDir, "SKILL.md")));
        rmSync(join(callerDir, "SKILL.md"));
        symlinkSync(target, join(callerDir, "SKILL.md"));
        const result = plan(caller, mac, [engine, agentSkills, matt]);
        expect(linked(result).caller).toBe(callerDir);
        expect(linked(result)["code-review"]).toBeUndefined();
        expect(await doctor(result)).toEqual(["Hedge leaves out the metadata.requires of skill caller: its SKILL.md is a link, and Hedge reads requires only from a plain file."]);
      }
    });
  });

  test("ignores a slack.sharedSource that a profile from before the shared Slack app still sets", async () => {
    const real = await engineSource();
    const result = resolveEngine([real, ...skillSources(temp.make("skills-"), real)], { packs: ["slack"], settings: { "slack.userId": "U0OWNER", "slack.sharedSource": "on" }, workflows: { "slack-thread": true } }, { schema: 1, role: "linux", os: "linux" });
    expect(result.settings).not.toHaveProperty("slack.sharedSource");
    expect([result.unanswered, result.jobs.some((job) => job.id === "slack-trigger")]).toEqual([[], true]);
  });

  test("gives each config key one owner and throws on a clash", () => {
    expect(plan().owners).toEqual({ "claude:permissions.defaultMode": "base" });
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", config: [{ provider: "claude", key: "permissions.defaultMode", value: "plan" }] });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow(new ResolveError("claude:permissions.defaultMode is owned by both base and rival"));
  });

  test("refuses Hedge's proxy values from a profile or any pack but the hub pack, and names who set which one", () => {
    const codex = (key: string, value: unknown) => ({ provider: "codex" as const, key, value });
    const fromProfile = (entry: { provider: "claude" | "codex"; key: string; value: unknown }) => () => plan({ overrides: { config: [entry] } });
    expect(fromProfile(codex("model_provider", "hedge-proxy"))).toThrow(new ResolveError(`your profile sets model_provider = "hedge-proxy" in config codex:model_provider. Only the hub pack may set Hedge's proxy route. Remove that config entry.`));
    expect(fromProfile({ ...codex("model_provider", "hedge-proxy"), workflow: "off" } as never)).toThrow('sets model_provider = "hedge-proxy"');
    expect(fromProfile(codex("model_providers.hedge-proxy.base_url", "http://127.0.0.1:8317/v1"))).toThrow("sets the hedge-proxy provider table in config codex:model_providers.hedge-proxy.base_url");
    expect(fromProfile({ provider: "claude", key: "env", value: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" } })).toThrow("your profile sets env.ANTHROPIC_BASE_URL = http://127.0.0.1:8317 in config claude:env");
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", config: [{ provider: "codex", key: "model_providers", value: { "hedge-proxy": { name: "Mine" } } }] });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow(new ResolveError("the rival pack sets the hedge-proxy provider table in config codex:model_providers. Only the hub pack may set Hedge's proxy route. Remove that config entry."));
    expect(plan({ overrides: { config: [codex("model_provider", "my-proxy"), codex("model_providers.my-proxy", { base_url: "http://127.0.0.1:8317/v1" }), { provider: "claude", key: "env.ANTHROPIC_BASE_URL", value: "https://gateway.example.com" }] } }).owners["codex:model_provider"]).toBe("profile");
    expect(plan({ packs: ["hub"] }, devbox).owners["claude:env.ANTHROPIC_BASE_URL"]).toBe("hub");
  });

  test("refuses Hedge's own Claude key helper from a profile and names the pack and the setting", () => {
    const helper = 'cat "$HOME/.config/hedge/cli-proxy.key"';
    expect(() => plan({ overrides: { config: [{ provider: "claude", key: "apiKeyHelper", value: helper }] } })).toThrow(new ResolveError(`your profile sets apiKeyHelper = ${helper} in config claude:apiKeyHelper. Only the hub pack may set Hedge's proxy route. Remove that config entry.`));
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", config: [{ provider: "claude", key: "apiKeyHelper", value: helper }] });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow(`the rival pack sets apiKeyHelper = ${helper} in config claude:apiKeyHelper.`);
    expect(plan({ overrides: { config: [{ provider: "claude", key: "apiKeyHelper", value: "my-helper" }] } }).owners["claude:apiKeyHelper"]).toBe("profile");
  });

  test("takes a T3 key with an empty dotted part as one literal key", () => {
    const result = plan({ overrides: { config: [{ provider: "t3", key: "extension..option", value: true }] } });
    expect(result.owners["t3:extension..option"]).toBe("profile");
    expect(result.config).toContainEqual({ provider: "t3", key: "extension..option", value: true, pack: "profile" });
  });

  test("lets the profile override a pack's config key", () => {
    const result = plan({ overrides: { config: [{ provider: "claude", key: "permissions.defaultMode", value: "plan" }] } });
    expect(result.owners["claude:permissions.defaultMode"]).toBe("profile");
    expect(result.config).toEqual([{ provider: "claude", key: "permissions.defaultMode", value: "plan", pack: "profile" }]);
  });

  test("orders packs by requires and drops a pack whose requirement is missing", () => {
    expect(plan({ packs: ["orchestration", "pull-requests"] }).packs.map((pack) => pack.name)).toEqual(["base", "pull-requests", "orchestration"]);
    const result = plan({ packs: ["orchestration"] });
    expect(result.packs.find((pack) => pack.name === "orchestration")).toMatchObject({ available: false, reason: "requires pull-requests" });
    expect(result.packs.map((pack) => pack.name)).toEqual(["base", "orchestration"]);
  });

  test("throws on a requires cycle", () => {
    const a = withPack({ schema: 1, name: "a", summary: "A.", requires: ["b"] });
    const b = withPack({ schema: 1, name: "b", summary: "B.", requires: ["a"] });
    expect(() => plan({ packs: ["a", "b"] }, mac, [engine, a, b])).toThrow("packs require each other in a cycle");
  });

  test("activates workflows from overrides, defaults, and needs", () => {
    const onMac = plan({ workflows: { prune: false, "quality-loop": true } });
    expect(onMac.workflows).toEqual([
      { id: "prune", pack: "base", active: false, reason: "turned off" },
      { id: "draft-prs", pack: "pull-requests", active: true },
      { id: "maps", pack: "orchestration", active: true },
      { id: "quality-loop", pack: "orchestration", active: false, reason: "needs devbox" },
      { id: "boxes", pack: "orchestration", active: false, reason: "needs hub" },
    ]);
    expect(onMac.jobs).toEqual([]);
    expect(onMac.dropped).toContainEqual({ pack: "orchestration", item: "job box-pool", reason: "workflow boxes is off" });

    const onDevbox = plan({ workflows: { "quality-loop": true }, settings: { ...profile().settings, "orchestration.loopProject": "hedge" } }, devbox);
    expect(onDevbox.jobs.map((job) => job.id)).toEqual(["prune", "quality-loop"]);
    expect(plan({ devboxes: ["my-box"], workflows: { "quality-loop": true } }).jobs.map((job) => job.id)).toContain("quality-loop");
  });

  test("takes unset settings from the context repo, keeps every setting the profile sets, and never points a path at the context checkout for another repo", () => {
    const context = withPack({
      schema: 1,
      name: "ctx",
      summary: "Context.",
      settings: [
        { key: "context.repo", question: "Which context repo?", type: "string", optional: true, ask: "never" },
        { key: "context.path", question: "Which folder?", type: "string", default: "~/dev/context", ask: "never" },
        { key: "ctx.repo", question: "Which repo?", type: "string", ask: "setup", fromContext: { value: "{repo}" } },
        { key: "ctx.path", question: "Which folder?", type: "string", default: "~/dev/ctx", ask: "never", fromContext: { value: "{path}", unlessSet: "ctx.repo" } },
        { key: "ctx.log", question: "Which log?", type: "string", default: "", ask: "never", fromContext: { value: "{path}/log.md" } },
      ],
    });
    const values = (settings: Record<string, string>) => {
      const { "ctx.repo": repo, "ctx.path": path, "ctx.log": log } = plan({ packs: ["ctx"], settings }, mac, [engine, context]).settings;
      return { repo, path, log } as Record<string, unknown>;
    };
    expect(values({})).toEqual({ repo: undefined, path: "~/dev/ctx", log: "" });
    expect(values({ "context.repo": "acme/context" })).toEqual({ repo: "acme/context", path: "~/dev/context", log: "~/dev/context/log.md" });
    expect(values({ "context.repo": "acme/context", "context.path": "~/notes/" })).toEqual({ repo: "acme/context", path: "~/notes", log: "~/notes/log.md" });
    expect(values({ "context.repo": "acme/context", "ctx.repo": "me/other" })).toEqual({ repo: "me/other", path: "~/dev/ctx", log: "~/dev/context/log.md" });
    expect(values({ "context.repo": "acme/context", "ctx.path": "~/mine", "ctx.log": "~/mine/log.md" })).toEqual({ repo: "acme/context", path: "~/mine", log: "~/mine/log.md" });
  });

  test("asks for the context repo once instead of two repo questions it answers", () => {
    const repoSetting = (pack: string) => ({ key: `${pack}.repo`, question: "Which repo?", type: "string" as const, ask: "setup" as const, fromContext: { value: "{repo}" } });
    const one = withPack({ schema: 1, name: "one", summary: "One.", settings: [{ key: "context.repo", question: "Which context repo?", type: "string", optional: true, ask: "never" }, repoSetting("one")] });
    const two = withPack({ schema: 1, name: "two", summary: "Two.", settings: [repoSetting("two")] });
    const asked = (packs: string[], settings: Record<string, string> = {}) => plan({ packs, settings }, mac, [engine, one, two]).ask.map((setting) => `${setting.key}${setting.optional ? "?" : ""}`);
    expect(asked(["one", "two"])).toEqual(["context.repo"]);
    expect(asked(["one"])).toEqual(["one.repo"]);
    expect(asked(["one", "two"], { "two.repo": "me/two" })).toEqual(["one.repo", "two.repo"]);
  });

  test("leaves the settings of an inactive workflow out", () => {
    expect(plan().unanswered.map((setting) => setting.key)).not.toContain("orchestration.loopProject");
    expect(plan({ workflows: { "quality-loop": true } }, devbox).unanswered.map((setting) => setting.key)).toEqual(["orchestration.loopProject"]);
  });

  test("keeps a setting that two workflows share while one of them is on", () => {
    const loops = withPack({
      schema: 1,
      name: "loops",
      summary: "Loops.",
      settings: [{ key: "loops.project", question: "Which project?", type: "string" }],
      workflows: [
        { id: "night", name: "Night", sentence: "Runs at night.", default: true, settings: ["loops.project"] },
        { id: "morning", name: "Morning", sentence: "Runs in the morning.", default: false, settings: ["loops.project"] },
      ],
    });
    const result = plan({ packs: ["loops"], settings: { "loops.project": "hedge" } }, mac, [engine, loops]);
    expect(result.settings["loops.project"]).toBe("hedge");
    expect(plan({ packs: ["loops"] }, mac, [engine, loops]).unanswered.map((setting) => setting.key)).toEqual(["loops.project"]);
    expect(plan({ packs: ["loops"], workflows: { night: false } }, mac, [engine, loops]).unanswered).toEqual([]);
  });

  test("keeps a setting that another pack's active workflow lists", () => {
    const owner = withPack({ schema: 1, name: "owner", summary: "Owner.", settings: [{ key: "owner.project", question: "Which project?", type: "string" }], workflows: [{ id: "owned", name: "Owned", sentence: "Owned.", default: false, settings: ["owner.project"] }] });
    const user = withPack({ schema: 1, name: "user", summary: "User.", workflows: [{ id: "borrowed", name: "Borrowed", sentence: "Borrowed.", default: true, settings: ["owner.project"] }] });
    const result = plan({ packs: ["owner", "user"] }, mac, [engine, owner, user]);
    expect(result.unanswered.map((setting) => setting.key)).toEqual(["owner.project"]);
  });

  test("asks a setting that only a pack that is off lists in a workflow, unless that pack owns the setting's prefix", () => {
    const deploy = withPack({ schema: 1, name: "deploy", summary: "Deploy.", settings: [{ key: "deploy.environment", question: "Which environment?", type: "string" }] });
    const quick = withPack({ schema: 1, name: "quick-deploy", summary: "Quick deploy.", workflows: [{ id: "quick", name: "Quick", sentence: "Quick.", default: true, settings: ["deploy.environment"] }] });
    expect(plan({ packs: ["deploy"] }, mac, [engine, deploy, quick]).unanswered.map((setting) => setting.key)).toEqual(["deploy.environment"]);
    const owner = withPack({ schema: 1, name: "owner", summary: "Owner.", workflows: [{ id: "owned", name: "Owned", sentence: "Owned.", default: true, settings: ["owner.project"] }] });
    const lender = withPack({ schema: 1, name: "lender", summary: "Lender.", settingPrefixes: ["owner"], settings: [{ key: "owner.project", question: "Which project?", type: "string" }] });
    expect(plan({ packs: ["lender"] }, mac, [engine, owner, lender]).unanswered).toEqual([]);
    expect(plan({ packs: ["lender", "owner"] }, mac, [engine, owner, lender]).unanswered.map((setting) => setting.key)).toEqual(["owner.project"]);
  });

  describe("a setting another pack borrows through settingPrefixes", () => {
    const address = { key: "relay.address", question: "Which address?", type: "string" as const, optional: true as const, ask: "never" as const };
    const emoji = { key: "relay.emoji", question: "Which emoji?", type: "string" as const };
    const relay = withPack({ schema: 1, name: "relay", summary: "Relay.", settings: [address, { ...emoji, default: "wave" }], workflows: [{ id: "relay-flow", name: "Relay", sentence: "Relays.", default: true, settings: ["relay.emoji"] }] });
    const borrower = (name: string, value: string) => withPack({ schema: 1, name, summary: `${name}.`, settingPrefixes: ["relay"], settings: [{ ...address, default: `https://${name}.example.invalid` }, { ...emoji, default: value }] });
    const team = borrower("team", "team-emoji");
    const crew = borrower("crew", "crew-emoji");
    const sources = () => [engine, relay, team, crew];
    const relaySettings = (packs: string[], fields: Partial<Profile> = {}) => {
      const values = plan({ packs, ...fields }, mac, sources()).settings;
      return Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith("relay.")));
    };

    test("takes the borrowing pack's defaults over the owning pack's in either list order, until the profile answers", () => {
      for (const packs of [["team", "relay"], ["relay", "team"]]) {
        expect([packs, relaySettings(packs)]).toEqual([packs, { "relay.address": "https://team.example.invalid", "relay.emoji": "team-emoji" }]);
        expect(relaySettings(packs, { settings: { "relay.emoji": "mine" } })["relay.emoji"]).toBe("mine");
      }
    });

    test("takes the last borrowing pack's default when two borrow the same setting, wherever the owner stands", () => {
      for (const packs of [["team", "crew", "relay"], ["relay", "team", "crew"], ["team", "relay", "crew"]]) expect([packs, relaySettings(packs)["relay.emoji"]]).toEqual([packs, "crew-emoji"]);
      for (const packs of [["crew", "team", "relay"], ["relay", "crew", "team"]]) expect([packs, relaySettings(packs)["relay.emoji"]]).toEqual([packs, "team-emoji"]);
    });

    test("leaves the borrowed settings out while the owning pack is off, and out of the skill settings guide", () => {
      expect(relaySettings(["team"])).toEqual({});
      expect(file(plan({ packs: ["team"] }, mac, sources()), ".agents/guides/skill-settings.md")).not.toContain("relay.");
    });

    test("keeps a borrowed setting the owner keeps while the owner's workflow is off, and drops one that workflow lists", () => {
      for (const packs of [["team", "relay"], ["relay", "team"]]) expect([packs, relaySettings(packs, { workflows: { "relay-flow": false } })]).toEqual([packs, { "relay.address": "https://team.example.invalid" }]);
    });

    test("keeps the owning pack's default over a borrowing pack's declaration without one, in either list order", () => {
      const bare = withPack({ schema: 1, name: "bare", summary: "Bare.", settingPrefixes: ["relay"], settings: [{ ...emoji, ask: "never" }] });
      for (const packs of [["bare", "relay"], ["relay", "bare"]]) expect([packs, plan({ packs }, mac, [engine, relay, bare]).settings["relay.emoji"]]).toEqual([packs, "wave"]);
    });

    test("takes the later of a borrowing pack's value from the context repo and the owning pack's fixed default, as before", () => {
      const host = withPack({ schema: 1, name: "host", summary: "Host.", settings: [{ key: "host.address", question: "Which address?", type: "string", default: "fixed" }] });
      const derive = withPack({ schema: 1, name: "derive", summary: "Derive.", settingPrefixes: ["host"], settings: [
        { key: "context.repo", question: "Which context repo?", type: "string", optional: true, ask: "never" },
        { key: "host.address", question: "Which address?", type: "string", fromContext: { value: "{repo}" } },
      ] });
      const address = (packs: string[], settings: Record<string, string> = {}) => plan({ packs, settings }, mac, [engine, host, derive]).settings["host.address"];
      expect(address(["host", "derive"], { "context.repo": "acme/context" })).toBe("acme/context");
      expect(address(["derive", "host"], { "context.repo": "acme/context" })).toBe("fixed");
    });

    test("keeps list order against the owner for a borrowed declaration of another type, or one that also derives its value", () => {
      const host = withPack({ schema: 1, name: "host", summary: "Host.", settings: [{ key: "host.address", question: "Which address?", type: "string", default: "fixed" }] });
      const typed = withPack({ schema: 1, name: "typed", summary: "Typed.", settingPrefixes: ["host"], settings: [{ key: "host.address", question: "Which address?", type: "number", default: 7 }] });
      const mixed = withPack({ schema: 1, name: "mixed", summary: "Mixed.", settingPrefixes: ["host"], settings: [
        { key: "context.repo", question: "Which context repo?", type: "string", optional: true, ask: "never" },
        { key: "host.address", question: "Which address?", type: "string", default: "team", fromContext: { value: "{repo}" } },
      ] });
      const address = (packs: string[]) => plan({ packs, settings: { "context.repo": "acme/context" } }, mac, [engine, host, typed, mixed]).settings["host.address"];
      expect(address(["typed", "host"])).toBe("fixed");
      expect(address(["host", "typed"])).toBe(7);
      expect(address(["mixed", "host"])).toBe("fixed");
      expect(address(["host", "mixed"])).toBe("acme/context");
      const zoned = validPack({ schema: 1, name: "zoned", summary: "Zoned.", settingPrefixes: ["host"], settings: [{ key: "host.address", question: "Which address?", type: "string", ask: "setup", default: "team", defaultByTimeZone: { "Europe/": "europe" } }] });
      const zonedPlan = (packs: string[]) => plan({ packs }, mac, [engine, host, zoned]);
      expect(zonedPlan(["zoned", "host"]).settings["host.address"]).toBe("fixed");
      expect(zonedPlan(["zoned", "host"]).ask.map((setting) => setting.key)).not.toContain("host.address");
      expect(zonedPlan(["host", "zoned"]).settings["host.address"]).toBe("team");
      expect(zonedPlan(["host", "zoned"]).ask.map((setting) => setting.key)).toContain("host.address");
    });

    test("keeps the last declaration of an engine setting, whichever pack names its prefix", () => {
      const repo = (name: string, value: string, prefixes: string[] = []) => withPack({ schema: 1, name, summary: `${name}.`, settingPrefixes: prefixes, settings: [{ key: "context.repo", question: "Which repo?", type: "string", default: value }] });
      const sources = () => [engine, repo("lead", "team/repo", ["context"]), repo("local", "me/repo")];
      expect(plan({ packs: ["lead", "local"] }, mac, sources()).settings["context.repo"]).toBe("me/repo");
      expect(plan({ packs: ["local", "lead"] }, mac, sources()).settings["context.repo"]).toBe("team/repo");
    });

    test("counts a pack's own prefix and its old names as its own, also when settingPrefixes repeats them", () => {
      const self = withPack({ schema: 1, name: "self", summary: "Self.", settingPrefixes: ["self"], settings: [{ key: "self.value", question: "Which value?", type: "string", default: "own" }] });
      expect(plan({ packs: ["self"] }, mac, [engine, self]).settings["self.value"]).toBe("own");
      const renamed = withPack({ schema: 1, name: "renamed", summary: "Renamed.", aliases: [{ name: "old", workflows: [] }], settings: [{ key: "old.value", question: "Which value?", type: "string", default: "own" }] });
      const lead = withPack({ schema: 1, name: "lead", summary: "Lead.", settingPrefixes: ["old"], settings: [{ key: "old.value", question: "Which value?", type: "string", default: "team" }] });
      expect(plan({ packs: ["lead"] }, mac, [engine, renamed, lead]).settings["old.value"]).toBeUndefined();
      for (const packs of [["lead", "renamed"], ["renamed", "lead"]]) expect([packs, plan({ packs }, mac, [engine, renamed, lead]).settings["old.value"]]).toEqual([packs, "team"]);
    });

    test("keeps a borrowed setting that no owning pack declares, and its last declaration between two borrowing packs", () => {
      const solo = withPack({ schema: 1, name: "solo", summary: "Solo.", settingPrefixes: ["absent"], settings: [{ key: "absent.value", question: "Which value?", type: "string", default: "kept" }] });
      const later = withPack({ schema: 1, name: "later", summary: "Later.", settingPrefixes: ["absent"], settings: [{ key: "absent.value", question: "Which value?", type: "string" }] });
      expect(plan({ packs: ["solo"] }, mac, [engine, solo, later]).settings["absent.value"]).toBe("kept");
      expect(plan({ packs: ["later", "solo"] }, mac, [engine, solo, later]).settings["absent.value"]).toBe("kept");
      expect(plan({ packs: ["solo", "later"] }, mac, [engine, solo, later]).settings["absent.value"]).toBeUndefined();
    });
  });

  test("a workflow stays off while a workflow it requires is off, also through a chain, and a cycle that is all on stays on", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const chain = withPack({ schema: 1, name: "chain", summary: "Chain.", workflows: [flow("top", ["middle"]), flow("middle", ["bottom"]), flow("bottom", []), flow("ping", ["pong"]), flow("pong", ["ping"])] });
    const states = (workflows: Record<string, boolean>) => plan({ packs: ["chain"], workflows }, mac, [engine, chain]).workflows.filter((state) => state.pack === "chain").map(({ id, active, reason }) => [id, active, reason]);
    expect(states({ bottom: false })).toEqual([["top", false, "needs workflow middle"], ["middle", false, "needs workflow bottom"], ["bottom", false, "turned off"], ["ping", true, undefined], ["pong", true, undefined]]);
    expect(states({ pong: false }).slice(3)).toEqual([["ping", false, "needs workflow pong"], ["pong", false, "turned off"]]);
  });

  test("names what a workflow needs only when the profile turned it on itself", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const chain = withPack({ schema: 1, name: "chain", summary: "Chain.", workflows: [flow("top", ["middle"]), flow("middle", [])] });
    const needs = (workflows: Record<string, boolean>) => plan({ packs: ["chain"], workflows }, mac, [engine, chain]).workflows.find((state) => state.id === "top")?.needs;
    expect(needs({ top: true, middle: false })).toEqual(["middle"]);
    expect(needs({ middle: false })).toBeUndefined();
  });

  test("names the pack that has a required workflow while the profile leaves that pack out", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"])] });
    const bridge = withPack({ schema: 1, name: "bridge-pack", summary: "Bridge.", workflows: [flow("bridge", [])] });
    const state = (packs: string[]) => plan({ packs, workflows: { pager: true } }, mac, [engine, top, bridge]).workflows.find((each) => each.id === "pager");
    expect(state(["top"])).toMatchObject({ active: false, needs: ["bridge"], adds: [{ workflow: "bridge", packs: ["bridge-pack"] }] });
    expect(state(["top", "bridge-pack"])?.adds).toBeUndefined();
  });

  test("names no pack to add while the profile lists the pack that has the required workflow, but that pack waits for another pack", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"])] });
    const bridge = withPack({ schema: 1, name: "bridge-pack", summary: "Bridge.", requires: ["gateway-pack"], workflows: [flow("bridge", [])] });
    const resolved = plan({ packs: ["top", "bridge-pack"], workflows: { pager: true } }, mac, [engine, top, bridge]);
    expect([resolved.packs.find((pack) => pack.name === "bridge-pack")?.available, resolved.workflows.find((each) => each.id === "pager")]).toMatchObject([false, { needs: ["bridge"] }]);
    expect(resolved.workflows.find((each) => each.id === "pager")?.adds).toBeUndefined();
  });

  test("names every pack that has the required workflow when more than one does", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"])] });
    const first = withPack({ schema: 1, name: "bridge-a", summary: "A.", workflows: [flow("bridge", [])] });
    const second = withPack({ schema: 1, name: "bridge-b", summary: "B.", workflows: [flow("bridge", [])] });
    expect(plan({ packs: ["top"], workflows: { pager: true } }, mac, [engine, top, first, second]).workflows.find((each) => each.id === "pager")?.adds).toEqual([{ workflow: "bridge", packs: ["bridge-a", "bridge-b"] }]);
  });

  test("names no pack to add that declares a workflow the listed packs already have, since the two could not be listed together", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"]), flow("status", [])] });
    const first = withPack({ schema: 1, name: "bridge-a", summary: "A.", workflows: [flow("bridge", [])] });
    const clashing = withPack({ schema: 1, name: "bridge-b", summary: "B.", workflows: [flow("bridge", []), flow("status", [])] });
    expect(plan({ packs: ["top"], workflows: { pager: true } }, mac, [engine, top, first, clashing]).workflows.find((each) => each.id === "pager")?.adds).toEqual([{ workflow: "bridge", packs: ["bridge-a"] }]);
  });

  test("names no pack to add while a listed provider waits for a pack it requires, also when that provider clashes with another listed pack", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"]), flow("status", [])] });
    const first = withPack({ schema: 1, name: "bridge-a", summary: "A.", workflows: [flow("bridge", [])] });
    const listed = withPack({ schema: 1, name: "bridge-b", summary: "B.", requires: ["absent"], workflows: [flow("bridge", []), flow("status", [])] });
    expect(plan({ packs: ["top", "bridge-b"], workflows: { pager: true } }, mac, [engine, top, first, listed]).workflows.find((each) => each.id === "pager")?.adds).toBeUndefined();
  });

  test("names no pack to add that declares a workflow of a listed pack that waits for a pack it requires", () => {
    const flow = (id: string, requires: string[]) => ({ id, name: id, sentence: `${id}.`, default: true, requires });
    const top = withPack({ schema: 1, name: "top", summary: "Top.", workflows: [flow("pager", ["bridge"])] });
    const waiting = withPack({ schema: 1, name: "status-pack", summary: "S.", requires: ["absent"], workflows: [flow("status", [])] });
    const first = withPack({ schema: 1, name: "bridge-a", summary: "A.", workflows: [flow("bridge", [])] });
    const clashing = withPack({ schema: 1, name: "bridge-b", summary: "B.", workflows: [flow("bridge", []), flow("status", [])] });
    expect(plan({ packs: ["top", "status-pack"], workflows: { pager: true } }, mac, [engine, top, waiting, first, clashing]).workflows.find((each) => each.id === "pager")?.adds).toEqual([{ workflow: "bridge", packs: ["bridge-a"] }]);
  });

  test("a workflow that yields stays off while a workflow it yields to is on, and comes back when that one is off or needs a workflow that is off", () => {
    const flow = (id: string, fields: { requires?: string[]; yields?: string[] }) => ({ id, name: id, sentence: `${id}.`, default: true, ...fields });
    const pair = withPack({ schema: 1, name: "pair", summary: "Pair.", workflows: [flow("direct", { yields: ["routed"] }), flow("after-direct", { requires: ["direct"] }), flow("routed", { requires: ["base-route"] }), flow("base-route", {})] });
    const states = (workflows: Record<string, boolean>) => plan({ packs: ["pair"], workflows }, mac, [engine, pair]).workflows.filter((state) => state.pack === "pair").map(({ id, active, reason }) => [id, active, reason]);
    expect(states({})).toEqual([["direct", false, "yields to workflow routed"], ["after-direct", false, "needs workflow direct"], ["routed", true, undefined], ["base-route", true, undefined]]);
    expect(states({ routed: false }).slice(0, 2)).toEqual([["direct", true, undefined], ["after-direct", true, undefined]]);
    expect(states({ "base-route": false }).slice(0, 3)).toEqual([["direct", true, undefined], ["after-direct", true, undefined], ["routed", false, "needs workflow base-route"]]);
  });

  test("a fallback whose setting is answered stays on while the workflow it yields to waits for its own setting", () => {
    const setting = (key: string) => ({ key, question: `${key}?`, type: "string" as const });
    const flow = (id: string, fields: { yields?: string[] }) => ({ id, name: id, sentence: `${id}.`, default: true, settings: [`pair.${id}`], offUntilSet: [`pair.${id}`], ...fields });
    const pair = withPack({ schema: 1, name: "pair", summary: "Pair.", settings: [setting("pair.fallback"), setting("pair.preferred")], workflows: [flow("fallback", { yields: ["preferred"] }), flow("preferred", {})] });
    const states = plan({ packs: ["pair"], settings: { "pair.fallback": "set" } }, mac, [engine, pair]).workflows.filter((state) => state.pack === "pair").map(({ id, active, reason }) => [id, active, reason]);
    expect(states).toEqual([["fallback", true, undefined], ["preferred", false, "waits for setting pair.preferred"]]);
  });

  test("asks the settings of a fallback that takes over from a workflow waiting for its setting", () => {
    const pair = withPack({
      schema: 1, name: "pair", summary: "Pair.",
      settings: [{ key: "pair.preferred", question: "Preferred?", type: "string", ask: "never", optional: true }, { key: "pair.fallback", question: "Which fallback?", type: "string", ask: "setup" }],
      workflows: [
        { id: "fallback", name: "Fallback", sentence: "Fallback.", default: true, settings: ["pair.fallback"], yields: ["preferred"] },
        { id: "preferred", name: "Preferred", sentence: "Preferred.", default: true, settings: ["pair.preferred"], offUntilSet: ["pair.preferred"] },
      ],
    });
    const resolved = plan({ packs: ["pair"] }, mac, [engine, pair]);
    expect(resolved.workflows.filter((state) => state.pack === "pair").map(({ id, active }) => [id, active])).toEqual([["fallback", true], ["preferred", false]]);
    expect(resolved.ask.map((setting) => setting.key)).toContain("pair.fallback");
    expect(resolved.unanswered.map((setting) => setting.key)).toEqual(["pair.fallback"]);
  });

  test("a workflow waits for an engine setting that only an inactive workflow of a later pack gives a default", () => {
    const library = withPack({ schema: 1, name: "library", summary: "Library.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", optional: true }], workflows: [{ id: "shelf", name: "Shelf", sentence: "Shelf.", default: true, settings: ["context.repo"], offUntilSet: ["context.repo"] }] });
    const later = withPack({ schema: 1, name: "later", summary: "Later.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", default: "me/context" }], workflows: [{ id: "archive", name: "Archive", sentence: "Archive.", default: false, settings: ["context.repo"] }] });
    const resolved = plan({ packs: ["library", "later"] }, mac, [engine, library, later]);
    expect(resolved.workflows.find((state) => state.id === "shelf")).toMatchObject({ active: false, reason: "waits for setting context.repo" });
    expect(resolved.settings["context.repo"]).toBeUndefined();
  });

  test("releases a workflow waiting for a setting that the fallback of another held workflow supplies, and keeps holding a workflow whose own fallback supplies its setting", () => {
    const cloud = withPack({ schema: 1, name: "cloud", summary: "Cloud.", settings: [{ key: "cloud.token", question: "Token?", type: "string", ask: "never", optional: true }], workflows: [{ id: "cloud", name: "Cloud", sentence: "Cloud.", default: true, settings: ["cloud.token"], offUntilSet: ["cloud.token"] }] });
    const local = withPack({ schema: 1, name: "local", summary: "Local.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", default: "me/context" }], workflows: [{ id: "local", name: "Local", sentence: "Local.", default: true, settings: ["context.repo"], yields: ["cloud"] }] });
    const shelf = withPack({ schema: 1, name: "shelf", summary: "Shelf.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", optional: true }], workflows: [{ id: "shelf", name: "Shelf", sentence: "Shelf.", default: true, settings: ["context.repo"], offUntilSet: ["context.repo"] }] });
    const resolved = plan({ packs: ["shelf", "cloud", "local"] }, mac, [engine, cloud, local, shelf]);
    expect(resolved.workflows.filter((state) => state.pack !== "base").map(({ id, active, reason }) => [id, active, reason])).toEqual([["shelf", true, undefined], ["cloud", false, "waits for setting cloud.token"], ["local", true, undefined]]);
    expect(resolved.settings["context.repo"]).toBe("me/context");
  });

  test("keeps holding a workflow whose own fallback supplies its setting", () => {
    const own = validPack({ schema: 1, name: "own", summary: "Own.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", optional: true }], workflows: [{ id: "preferred", name: "Preferred", sentence: "Preferred.", default: true, settings: ["context.repo"], offUntilSet: ["context.repo"] }, { id: "fallback", name: "Fallback", sentence: "Fallback.", default: true, yields: ["preferred"] }] });
    const spare = validPack({ schema: 1, name: "spare", summary: "Spare.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", default: "me/context" }], workflows: [{ id: "feeder", name: "Feeder", sentence: "Feeder.", default: true, settings: ["context.repo"], requires: ["fallback"] }] });
    const resolved = plan({ packs: ["own", "spare"] }, mac, [engine, own, spare]);
    expect(resolved.workflows.filter((state) => state.pack !== "base").map(({ id, active, reason }) => [id, active, reason])).toEqual([["preferred", false, "waits for setting context.repo"], ["fallback", true, undefined], ["feeder", true, undefined]]);
  });

  test("names the setting a held workflow still misses after a fallback supplies its first one", () => {
    const remote = validPack({ schema: 1, name: "remote", summary: "Remote.", settings: [{ key: "remote.token", question: "Token?", type: "string", ask: "never", optional: true }, { key: "context.repo", question: "Repo?", type: "string", ask: "never", default: "me/context" }], workflows: [{ id: "cloud", name: "Cloud", sentence: "Cloud.", default: true, settings: ["remote.token"], offUntilSet: ["remote.token"] }, { id: "local", name: "Local", sentence: "Local.", default: true, settings: ["context.repo"], yields: ["cloud"] }] });
    const shelf = validPack({ schema: 1, name: "shelf", summary: "Shelf.", settings: [{ key: "context.repo", question: "Repo?", type: "string", ask: "never", optional: true }, { key: "context.path", question: "Path?", type: "string", ask: "never", optional: true }], workflows: [{ id: "shelf", name: "Shelf", sentence: "Shelf.", default: true, settings: ["context.repo", "context.path"], offUntilSet: ["context.repo", "context.path"] }] });
    const resolved = plan({ packs: ["shelf", "remote"] }, mac, [engine, remote, shelf]);
    expect(resolved.workflows.filter((state) => state.pack !== "base").map(({ id, active, reason }) => [id, active, reason])).toEqual([["shelf", false, "waits for setting context.path"], ["cloud", false, "waits for setting remote.token"], ["local", true, undefined]]);
    expect(resolved.settings["context.repo"]).toBe("me/context");
  });

  test("settles a chain of yields: the first stays on when the one it yields to yields in turn", () => {
    const flow = (id: string, yields: string[] = []) => ({ id, name: id, sentence: `${id}.`, default: true, yields });
    const chain = withPack({ schema: 1, name: "chain", summary: "Chain.", workflows: [flow("a", ["b"]), flow("b", ["c"]), flow("c")] });
    const states = (workflows: Record<string, boolean>) => plan({ packs: ["chain"], workflows }, mac, [engine, chain]).workflows.filter((state) => state.pack === "chain").map(({ id, active, reason }) => [id, active, reason]);
    expect(states({})).toEqual([["a", true, undefined], ["b", false, "yields to workflow c"], ["c", true, undefined]]);
    expect(states({ c: false })).toEqual([["a", false, "yields to workflow b"], ["b", true, undefined], ["c", false, "turned off"]]);
  });

  test("joins a pack's Codex rules that fit this machine into one file of the pack, only for a Codex plan", () => {
    const flow = { id: "boxes", name: "Boxes", sentence: "Boxes.", default: false };
    const rules = withPack({ schema: 1, name: "rules", summary: "Rules.", workflows: [flow], codexRules: [{ path: "all.rules" }, { path: "devbox.rules", roles: ["devbox"] }, { path: "boxes.rules", workflow: "boxes" }] }, { "all.rules": "# all\n", "devbox.rules": "# devbox", "boxes.rules": "# boxes\n" });
    const target = ".codex/rules/hedge-rules.rules";
    const rulesOf = (fields: Partial<Profile>, machine: KnownMachine) => plan({ packs: ["rules"], ...fields }, machine, [engine, rules]).files.filter((item) => item.target.startsWith(".codex/rules/"));
    expect(rulesOf({}, mac)).toEqual([{ target, content: "# all\n" }]);
    expect(rulesOf({ workflows: { boxes: true } }, devbox)).toEqual([{ target, content: "# all\n# devbox\n# boxes\n" }]);
    expect(rulesOf({ plan: "codex" }, mac)).toHaveLength(1);
    expect(rulesOf({ plan: "claude" }, devbox)).toEqual([]);
    const none = withPack({ schema: 1, name: "none", summary: "None.", workflows: [flow], codexRules: [{ path: "boxes.rules", workflow: "boxes" }] }, { "boxes.rules": "# boxes\n" });
    expect(plan({ packs: ["none"] }, mac, [engine, none]).files.filter((item) => item.target.startsWith(".codex/rules/"))).toEqual([]);
  });

  test("drops an item while a workflow it gives way to is on, also one of another pack, and keeps it while that workflow is off or its pack is not on", () => {
    const bridge = withPack({ schema: 1, name: "bridge", summary: "Bridge.", workflows: [{ id: "bridge", name: "Bridge", sentence: "Bridge.", default: false }] });
    const native = withPack({ schema: 1, name: "native", summary: "Native.", config: [{ provider: "claude", key: "enabledPlugins.chat@market", value: true, unless: ["bridge"] }] });
    const result = (fields: Partial<Profile>) => plan({ packs: ["bridge", "native"], ...fields }, mac, [engine, bridge, native]);
    const chat = (fields: Partial<Profile>) => result(fields).config.filter((entry) => entry.pack === "native").map((entry) => entry.key);
    expect(chat({})).toEqual(["enabledPlugins.chat@market"]);
    expect(chat({ workflows: { bridge: true } })).toEqual([]);
    expect(result({ workflows: { bridge: true } }).dropped).toContainEqual({ pack: "native", item: "config claude:enabledPlugins.chat@market", reason: "gives way to workflow bridge" });
    expect(plan({ packs: ["native"] }, mac, [engine, bridge, native]).config.filter((entry) => entry.pack === "native")).toHaveLength(1);
  });

  test("leaves PostHog's MCP routes to the staff posthog pack when the profile picks both, also when it turns the public routes on", async () => {
    const flow = (id: string, more: Partial<Workflow> = {}) => ({ id, name: id, sentence: `${id}.`, default: true, ...more });
    const packDir = join(import.meta.dir, "..", "..", "packs", "posthog-self-driving");
    const upstream = readFileSync(join(packDir, "mcp-upstreams", "posthog.json"), "utf8");
    const real = parseManifest(JSON.parse(readFileSync(join(packDir, "pack.json"), "utf8")), "posthog-self-driving");
    const weekly = { ...real, workflows: [...(real.workflows ?? []), flow("stays-on")], config: [...(real.config ?? []), { provider: "claude" as const, key: "env.WEEKLY", value: "1", workflow: "stays-on" }] };
    const gate = withPack({ schema: 1, name: "gate", summary: "Gate.", workflows: [flow("mcp-gateway")] });
    const staff = withPack(
      {
        schema: 1,
        name: "posthog",
        summary: "Staff.",
        aliases: [{ name: "staff-posthog", workflows: ["posthog-tools", "posthog-hub"] }],
        workflows: [flow("posthog-tools"), flow("posthog-hub", { requires: ["mcp-gateway"] })],
        config: [{ provider: "codex", key: "mcp_servers.posthog", value: { url: "https://mcp.posthog.com/mcp" }, workflow: "posthog-tools", unless: ["posthog-hub"] }],
        files: [{ path: "mcp-upstreams/posthog.json", target: ".config/hedge/mcp-gateway/upstreams/posthog.json", workflow: "posthog-hub" }],
      },
      { "mcp-upstreams/posthog.json": upstream },
    );
    const sources = [{ ...engine, packs: engine.packs.filter((pack) => pack.manifest.name !== "posthog") }, gate, staff, withPack(weekly, { "mcp-upstreams/posthog.json": upstream })];
    const owners = (fields: Partial<Profile>, from: FetchedSource[] = sources) => {
      const resolved = plan(fields, mac, from);
      return {
        states: resolved.workflows.filter((state) => state.id.startsWith("posthog") || state.id === "stays-on").map(({ id, pack, active }) => `${pack}:${id}:${active ? "on" : "off"}`),
        config: resolved.config.filter((entry) => entry.key.includes("posthog") || entry.key === "env.WEEKLY").map((entry) => `${entry.pack}:${entry.provider}:${entry.key}`),
        human: resolved.human.map((step) => `${step.pack}:${step.id}`),
        upstreams: resolved.files.filter((item) => item.target.endsWith("upstreams/posthog.json")).map((item) => ("source" in item ? item.source.split("/packs/")[1]?.split("/")[0] : "content")),
      };
    };
    expect(owners({ packs: ["posthog-self-driving"] })).toEqual({
      states: ["posthog-self-driving:posthog-mcp:on", "posthog-self-driving:posthog-hub:off", "posthog-self-driving:stays-on:on"],
      config: ["posthog-self-driving:claude:mcpServers.posthog", "posthog-self-driving:codex:mcp_servers.posthog", "posthog-self-driving:claude:env.WEEKLY"],
      human: ["posthog-self-driving:posthog-sign-in-claude", "posthog-self-driving:posthog-sign-in-codex"],
      upstreams: [],
    });
    expect(owners({ packs: ["gate", "posthog-self-driving"] })).toEqual({
      states: ["posthog-self-driving:posthog-mcp:on", "posthog-self-driving:posthog-hub:on", "posthog-self-driving:stays-on:on"],
      config: ["posthog-self-driving:claude:env.WEEKLY"],
      human: [],
      upstreams: ["posthog-self-driving"],
    });
    const beside = {
      states: ["posthog:posthog-tools:on", "posthog:posthog-hub:on", "posthog-self-driving:stays-on:on"],
      config: ["posthog-self-driving:claude:env.WEEKLY"],
      human: [],
      upstreams: ["posthog"],
    };
    expect(owners({ packs: ["gate", "posthog", "posthog-self-driving"] })).toEqual(beside);
    expect(owners({ packs: ["gate", "posthog", "posthog-self-driving"], workflows: { "posthog-mcp": true, "posthog-hub": true } })).toEqual(beside);
    expect(owners({ packs: ["gate", "staff-posthog", "posthog-self-driving"] })).toEqual(beside);
    expect(owners({ packs: ["posthog", "posthog-self-driving"], workflows: { "posthog-mcp": true } })).toEqual({ ...beside, states: ["posthog:posthog-tools:on", "posthog:posthog-hub:off", "posthog-self-driving:stays-on:on"], config: ["posthog:codex:mcp_servers.posthog", "posthog-self-driving:claude:env.WEEKLY"], upstreams: [] });
    const unreachable = { ref: { name: "posthog", repo: "staff", ref: "v1" }, error: "unreachable" };
    expect(owners({ packs: ["gate", "posthog", "posthog-self-driving"] }, [...sources.filter((source) => source !== staff), unreachable])).toEqual({ states: ["posthog-self-driving:stays-on:on"], config: ["posthog-self-driving:claude:env.WEEKLY"], human: [], upstreams: [] });
  });

  test("refuses an item that gives way to a workflow no pack of any source declares, but not while a source that may declare it is unreachable", () => {
    const native = withPack({ schema: 1, name: "native", summary: "Native.", config: [{ provider: "claude", key: "enabledPlugins.chat@market", value: true, unless: ["brigde"] }] });
    expect(() => plan({ packs: ["native"] }, mac, [engine, native])).toThrow("native: config claude:enabledPlugins.chat@market gives way to workflow brigde, which no pack declares");
    expect(plan({ packs: ["native"] }, mac, [engine, native, { ref: agentSkills.ref, error: "offline" }]).config.filter((entry) => entry.pack === "native")).toHaveLength(1);
  });

  test("limits items by os and role", () => {
    expect(plan({ packs: ["posthog"] }).human.map((step) => step.id)).toEqual(["coder"]);
    expect(plan({ packs: ["posthog"] }, devbox).human).toEqual([]);
  });

  test("discovers pack commands and rejects clashes between packs", () => {
    expect(plan({ packs: ["hub"] }).commands).toEqual({ box: { pack: "hub", path: join(fixtures, "engine/packs/hub/commands/box.ts") } });
    expect(plan().commands).toEqual({});
    const clash = withPack({ schema: 1, name: "rival", summary: "Rival." }, { "commands/box.ts": "export {};\n" });
    expect(() => plan({ packs: ["hub", "rival"] }, mac, [engine, clash])).toThrow("command box is shipped by both hub and rival");
  });

  describe("a pack command named like an engine command", () => {
    const routedByTheEngine = ["setup", "apply", "doctor", "update", "packs", "settings", "set", "devbox", "machine", "hub", "run", "credential", "triage", "refresh", "import-fleet", "retire-fleet", "help", "--help"];
    const filePack = (name: string) => withPack({ schema: 1, name: "rival", summary: "Rival.", files: [{ target: ".rival", path: "rival.txt" }] }, { [`commands/${name}.ts`]: "export {};\n", "commands/tool.ts": "export {};\n", "rival.txt": "kept\n" });
    const codedPackSource = 'import names from "./names.json";\nexport default { sdk: 1, name: names.pack, summary: "Coded.", register(hedge) { hedge.command(names.name, { summary: "Clash.", run: async () => 0 }); hedge.command(`${names.pack}-helper`, { summary: "Help.", run: async () => 0 }); } };\n';
    const codePack = async (pack: string, name: string, file: boolean) => {
      const dir = temp.make("source-");
      mkdirSync(join(dir, "packs", pack, "commands"), { recursive: true });
      writeFileSync(join(dir, "packs", pack, "names.json"), JSON.stringify({ pack, name }));
      writeFileSync(join(dir, "packs", pack, "pack.ts"), codedPackSource);
      if (file) writeFileSync(join(dir, "packs", pack, "commands", `${name}.ts`), "export {};\n");
      return { ref: { name: pack, repo: dir, ref: "v1" }, dir, packs: await loadPacks(dir) } satisfies AvailableSource;
    };
    const note = (pack: string, name: string) => `Hedge leaves out the command ${name}: the ${pack} pack ships it, but hedge ${name} is a command of the engine.`;

    test.each(routedByTheEngine)("skips %s from commands/ and from pack.ts, notes each pack once in doctor, and keeps the rest of each pack", async (name) => {
      const files = filePack(name);
      const code = await codePack("coded", name, false);
      const both = await codePack("both", name, true);
      const result = plan({ packs: ["rival", "coded", "both"] }, mac, [engine, files, code, both]);
      expect(result.commands).toEqual({
        "both-helper": { pack: "both", path: join(both.dir, "packs/both/pack.ts") },
        "coded-helper": { pack: "coded", path: join(code.dir, "packs/coded/pack.ts") },
        tool: { pack: "rival", path: join(files.dir, "packs/rival/commands/tool.ts") },
      });
      expect(result.files.map((item) => item.target)).toContain(".rival");
      const says = (await check(result, { home: temp.make("home-") })).findings.map((finding) => finding.say).filter((say) => say.includes(`command ${name}:`));
      expect(says).toEqual([note("rival", name), note("coded", name), note("both", name)]);
    });
  });

  test("hands a profile's secret rows and a pack's secret providers to hedge secret", () => {
    const rows = withPack({ schema: 1, name: "rows", summary: "Rows.", handlers: [{ seam: "secret-rows", path: "lib/rows.ts" }] }, { "lib/rows.ts": "export const rows = () => [];\n" });
    const providers = withPack({ schema: 1, name: "keys", summary: "Keys.", handlers: [{ seam: "secret-providers", path: "lib/providers.ts" }] }, { "lib/providers.ts": "export const providers = {};\n" });
    expect(plan({ packs: ["rows", "keys"] }, mac, [engine, rows, providers]).handlers).toEqual({
      "secret-rows": { pack: "rows", path: join(rows.dir, "packs/rows/lib/rows.ts") },
      "secret-providers": { pack: "keys", path: join(providers.dir, "packs/keys/lib/providers.ts") },
    });
  });

  test("collects the handlers of enabled packs by seam, and rejects two for one seam", () => {
    const bots = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "review-bot", path: "lib/bot.ts" }] }, { "lib/bot.ts": "export {};\n" });
    expect(plan().handlers).toEqual({});
    expect(plan({ packs: ["bots"] }, mac, [engine, bots]).handlers).toEqual({ "review-bot": { pack: "bots", path: join(bots.dir, "packs/bots/lib/bot.ts") } });
    const words = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "pr-command", path: "lib/bot.ts", subcommands: ["queue-wait"] }] }, { "lib/bot.ts": "export {};\n" });
    expect(plan({ packs: ["bots"] }, mac, [engine, words]).handlers).toEqual({ "pr-command": { pack: "bots", path: join(words.dir, "packs/bots/lib/bot.ts"), subcommands: ["queue-wait"] } });
    const linuxOnly = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "review-bot", path: "lib/bot.ts", on: ["linux"] }] });
    expect(plan({ packs: ["bots"] }, mac, [engine, linuxOnly]).handlers).toEqual({});
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", handlers: [{ seam: "review-bot", path: "lib/bot.ts" }] });
    expect(() => plan({ packs: ["bots", "rival"] }, mac, [engine, bots, rival])).toThrow("the review-bot handler is declared by both bots and rival");
    const leak = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "review-bot", path: "../../../outside.ts" }] });
    expect(() => plan({ packs: ["bots"] }, mac, [engine, leak])).toThrow("bots: path ../../../outside.ts leaves its pack");
    const missing = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "review-bot", path: "lib/missing.ts" }] });
    expect(() => plan({ packs: ["bots"] }, mac, [engine, missing])).toThrow("bots: the review-bot handler lib/missing.ts is not a file");
    const folder = withPack({ schema: 1, name: "bots", summary: "Bots.", handlers: [{ seam: "review-bot", path: "lib" }] }, { "lib/bot.ts": "export {};\n" });
    expect(() => plan({ packs: ["bots"] }, mac, [engine, folder])).toThrow("bots: the review-bot handler lib is not a file");
  });

  test("marks a pack of an unreachable source as unavailable", () => {
    const result = plan({ packs: ["team"] }, mac, [engine, agentSkills, { ref: { name: "team", repo: "org/team", ref: "v1" }, error: "offline" }]);
    expect(result.packs).toContainEqual({ name: "team", source: "", ref: "", available: false, reason: "not found; unreachable sources: team" });
  });
});

describe("resolve without the hub pack", () => {
  const pointsAtHub = /\bhub\b|tunnel|proxy|ANTHROPIC_BASE_URL|127\.0\.0\.1/i;
  const optional = ["pull-requests", "orchestration", "posthog"];
  const workflowIds = ["prune", "draft-prs", "maps", "quality-loop", "boxes"];
  const roles: MachineRole[] = ["mac", "devbox", "linux"];

  function random(seed: number) {
    return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  }

  function hubFree(result: Plan) {
    const { jobs, human, steps, checks, config, files, commands } = result;
    return !pointsAtHub.test(JSON.stringify({ jobs, human, steps, checks, config, files, commands }));
  }

  test("no planned item points at a hub, tunnel, or proxy, and resolve stays under 50 ms", () => {
    const next = random(42);
    for (let run = 0; run < 200; run++) {
      const packs = optional.filter(() => next() < 0.6);
      const workflows = Object.fromEntries(workflowIds.filter(() => next() < 0.5).map((id) => [id, next() < 0.5]));
      const role = roles[Math.floor(next() * roles.length)] ?? "mac";
      const machine: KnownMachine = { schema: 1, role, os: role === "mac" ? "darwin" : "linux" };
      const started = performance.now();
      const result = plan({ packs, workflows, devboxes: next() < 0.5 ? ["box"] : [] }, machine);
      expect(performance.now() - started).toBeLessThan(50);
      expect(hubFree(result)).toBe(true);
    }
    expect(hubFree(plan({ packs: ["hub", "orchestration", "pull-requests"] }, devbox))).toBe(false);
  });
});

describe("resolve guards", () => {
  const pack = (name: string, fields: Partial<PackManifest> = {}): PackManifest => ({ schema: 1, name, summary: `${name}.`, ...fields });

  test("keeps every target inside the home directory", () => {
    const escape = withPack(pack("escape", { guides: [{ guide: "../../../../tmp/escape", path: "g.md" }] }), { "g.md": "x" });
    expect(() => plan({ packs: ["escape"] }, mac, [engine, escape])).toThrow("target .agents/guides/../../../../tmp/escape.md leaves the home directory");
  });

  test("refuses instructions, skills, and commands that link outside their pack", () => {
    const outside = temp.make("outside-");
    writeFileSync(join(outside, "secret.md"), "outside\n");
    mkdirSync(join(outside, "skill"));
    const linked = (manifest: PackManifest, link: string, target: string) => {
      const source = withPack(manifest);
      const packDir = join(source.dir, "packs", manifest.name);
      mkdirSync(join(packDir, link, ".."), { recursive: true });
      symlinkSync(target, join(packDir, link));
      return source;
    };
    const cases: Array<[PackManifest, string, string]> = [
      [pack("rules", { instructions: "rules.md" }), "rules.md", join(outside, "secret.md")],
      [pack("skills", { skills: ["skills/leak"] }), "skills/leak", join(outside, "skill")],
      [pack("tools"), "commands/leak.ts", join(outside, "secret.md")],
    ];
    for (const [manifest, link, target] of cases) {
      expect(() => plan({ packs: [manifest.name] }, mac, [engine, linked(manifest, link, target)])).toThrow("links outside its pack");
    }
  });

  test("refuses a pack file that is a broken link, so it cannot point outside later", () => {
    const source = withPack(pack("dangling", { files: [{ path: "hook.ts", target: ".config/hedge/hooks/hook.ts" }] }));
    symlinkSync(join(temp.make("outside-"), "later.ts"), join(source.dir, "packs/dangling/hook.ts"));
    expect(() => plan({ packs: ["dangling"] }, mac, [engine, source])).toThrow("dangling: path hook.ts is a broken link");
  });

  test("refuses a pack file on a file that the provider config owns", () => {
    const rival = withPack(pack("rival", { files: [{ path: "settings.json", target: ".claude/settings.json" }] }), { "settings.json": "{}" });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow(".claude/settings.json belongs to the provider config");
  });

  test("rejects a workflow id or a job id that two packs declare", () => {
    const sync = { id: "sync", name: "Sync", sentence: "Sync.", default: true };
    const one = withPack(pack("one", { workflows: [{ ...sync, needs: ["hub"] }] }));
    const two = withPack(pack("two", { workflows: [sync] }));
    expect(() => plan({ packs: ["one", "two"] }, mac, [engine, one, two])).toThrow("workflow sync is declared by both one and two");
    const prune = withPack(pack("prune", { jobs: [{ id: "prune", command: ["true"], schedule: { every: "1d" } }] }));
    expect(() => plan({ packs: ["prune"] }, mac, [engine, prune])).toThrow("job prune is declared by both base and prune");
  });

  test("keeps a job of a pack from before the rename that says oncePerFleet on one machine only", () => {
    const team = withPack(pack("team", { jobs: [{ id: "digest", command: ["true"], schedule: { every: "1d" }, oncePerFleet: true }] }));
    const on = (name: string) => plan({ packs: ["team"], devboxes: ["node-1", "node-2"] }, { ...devbox, name }, [engine, team]).jobs.some((job) => job.id === "digest");
    expect([on("node-1"), on("node-2")]).toEqual([true, false]);
  });

  test("plans T3 project scripts by scope, owned by their pack", () => {
    const script = { id: "prepare", name: "Prepare worktree", command: "hedge prepare", projects: ["~/app"] };
    const team = withPack(pack("team", { t3ProjectScripts: [{ ...script, roles: ["devbox"] }, { ...script, id: "mac-only", on: ["darwin"] }] }));
    expect(plan({ packs: ["team"] }, devbox, [engine, team]).t3ProjectScripts).toEqual([{ ...script, roles: ["devbox"], pack: "team" }]);
    expect(plan({ packs: ["team"] }, mac, [engine, team]).t3ProjectScripts).toEqual([{ ...script, id: "mac-only", on: ["darwin"], pack: "team" }]);
  });

  test("adds the path a T3 project script's setting names to its projects", () => {
    const script = { id: "prepare", name: "Prepare worktree", command: "hedge prepare", projects: ["~/app"], projectSetting: "team.checkout" };
    const team = withPack(pack("team", { settings: [{ key: "team.checkout", question: "Where is the checkout?", type: "string", default: "~/dev/app", ask: "never" }], t3ProjectScripts: [script] }));
    expect(plan({ packs: ["team"] }, mac, [engine, team]).t3ProjectScripts).toEqual([{ ...script, projects: ["~/app", "~/dev/app"], pack: "team" }]);
    expect(plan({ packs: ["team"], settings: { "team.checkout": "~/app" } }, mac, [engine, team]).t3ProjectScripts).toEqual([{ ...script, pack: "team" }]);
    expect(plan({ packs: ["team"], settings: { "team.checkout": "app" } }, mac, [engine, team]).t3ProjectScripts).toEqual([{ ...script, pack: "team" }]);
  });

  test("rejects two T3 project scripts that would get the same id", () => {
    const script = { id: "prepare", name: "Prepare worktree", command: "hedge prepare", projects: ["~/app"] };
    const team = withPack(pack("team", { t3ProjectScripts: [{ ...script, id: "extra-prepare" }] }));
    const teamExtra = withPack(pack("team-extra", { t3ProjectScripts: [script] }));
    expect(() => plan({ packs: ["team", "team-extra"] }, mac, [engine, team, teamExtra])).toThrow(new ResolveError("t3 project script prepare of team-extra and extra-prepare of team both get the id hedge-team-extra-prepare"));
    const twice = withPack(pack("twice", { t3ProjectScripts: [script, { ...script, name: "Again" }] }));
    expect(() => plan({ packs: ["twice"] }, mac, [engine, twice])).toThrow(new ResolveError("t3 project script prepare of twice and prepare of twice both get the id hedge-twice-prepare"));
  });

  test("keeps the AI plan and resolves a T3 job's project", () => {
    expect(plan({ plan: "claude" }).ai).toBe("claude");
    const result = plan({ workflows: { "quality-loop": true }, settings: { "orchestration.tracker": "me/maps", "orchestration.loopProject": "chosen-project" } }, devbox);
    expect(result.jobs.find((job) => job.id === "quality-loop")?.task?.project).toBe("chosen-project");
  });

  test("throws when the base pack is not available", () => {
    const base = engine.packs.find((item) => item.manifest.name === "base");
    if (!base) throw new Error("no base fixture");
    const broken: AvailableSource = { ...engine, packs: [{ ...base, manifest: { ...base.manifest, requires: ["hub"] } }] };
    expect(() => resolve(profile({ packs: [] }), mac, [broken])).toThrow("the base pack is not available: requires hub");
  });

  test("reserves the skill-settings guide for the engine", () => {
    const rival = withPack(pack("rival", { guides: [{ guide: "skill-settings", path: "g.md" }] }), { "g.md": "x" });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, rival])).toThrow("rival: guide skill-settings is written by the engine");
  });

  test("drops a profile config override whose workflow is off", () => {
    const result = plan({ workflows: { prune: false }, overrides: { config: [{ provider: "claude", key: "model", value: "x", workflow: "prune" }] } });
    expect(result.config.some((entry) => entry.key === "model")).toBe(false);
    expect(result.dropped).toContainEqual({ pack: "profile", item: "config claude:model", reason: "workflow prune is off" });
  });
});

describe("resolve per AI plan", () => {
  const rows = (model: string) => [
    { role: "implementation", work: "Implementation and tests", provider: "claude" as const, model, effort: "high" as const },
    { role: "review", work: "Review", provider: "codex" as const, model: "gpt-review", effort: "high" as const },
  ];
  const tables = withPack(
    {
      schema: 1,
      name: "models",
      summary: "Models.",
      instructions: "AGENTS.md",
      models: { claude: rows("claude-only"), both: rows("claude-both") },
      config: [
        { provider: "t3", key: "defaultModel", value: "claude-only", plans: ["claude"] },
        { provider: "t3", key: "defaultModel", value: "claude-both", plans: ["both"] },
      ],
      steps: [{ id: "codex-cli", run: ["install", "codex"], plans: ["codex", "both"], on: ["linux"] }],
      files: [
        { path: "hooks/guard.ts", target: ".config/hedge/hooks/guard.ts" },
        { path: "heavy.slice", target: ".config/systemd/user/hedge-heavy.slice", on: ["linux"] },
      ],
    },
    { "AGENTS.md": "# Models fragment\n", "hooks/guard.ts": "export {};\n", "heavy.slice": "[Slice]\n" },
  );
  const withTables = (overrides: Partial<Profile> = {}, machine = mac) => plan({ packs: ["pull-requests", "orchestration", "models"], ...overrides }, machine, [engine, agentSkills, tables]);

  test("refuses a T3 job whose model role the plan's model table lacks", () => {
    const task = { prompt: "Run.", projectSetting: "jobs.project", modelRole: "worker", workspaceStrategy: "worktree" as const, runtimeMode: "auto" as const };
    const jobs = withPack({ schema: 1, name: "jobs", summary: "Jobs.", settings: [{ key: "jobs.project", question: "Which project?", type: "string", default: "hedge" }], jobs: [{ id: "nightly", command: [], runner: "t3", schedule: { every: "1d" }, task }] });
    const resolveJobs = (overrides: Partial<Profile> = {}) => plan({ packs: ["pull-requests", "orchestration", "models", "jobs"], ...overrides }, mac, [engine, agentSkills, tables, jobs]);
    expect(() => resolveJobs()).toThrow("job nightly asks for model role worker, which the model table lacks");
    const worker = { role: "worker", work: "Workers", provider: "claude" as const, model: "claude-worker", effort: "high" as const };
    expect(resolveJobs({ overrides: { models: [worker] } }).jobs.map((job) => job.id)).toContain("nightly");
  });

  test("runs a T3 job once per entry of a pack's own entries setting, also when a field shares a name with an object property", () => {
    const task = { prompt: "Run.", projectSetting: "jobs.repos", modelRole: "worker", workspaceStrategy: "worktree" as const, runtimeMode: "auto" as const };
    const fields = [{ key: "project", question: "Which folder?" }, { key: "constructor", question: "Built by?", optional: true as const, unique: true as const }];
    const jobs = withPack({ schema: 1, name: "jobs", summary: "Jobs.", settings: [{ key: "jobs.repos", question: "Which repos?", type: "entries", fields }], jobs: [{ id: "nightly", command: [], runner: "t3", schedule: { every: "1d" }, task }] });
    const worker = { role: "worker", work: "Workers", provider: "claude" as const, model: "claude-worker", effort: "high" as const };
    const resolved = plan({ packs: ["pull-requests", "orchestration", "models", "jobs"], overrides: { models: [worker] }, settings: { "jobs.repos": [{ project: "~/code/web" }, { project: "~/code/api", constructor: "me" }] } }, mac, [engine, agentSkills, tables, jobs]);
    expect(resolved.jobs.filter((job) => job.task).map((job) => [job.id, job.task!.project])).toEqual([["nightly:web", "~/code/web"], ["nightly:api", "~/code/api"]]);
    const required = withPack({ schema: 1, name: "jobs", summary: "Jobs.", settings: [{ key: "jobs.repos", question: "Which repos?", type: "entries", fields: [{ key: "project", question: "Which folder?" }, { key: "constructor", question: "Built by?" }] }], jobs: [{ id: "nightly", command: [], runner: "t3", schedule: { every: "1d" }, task }] });
    const missing = plan({ packs: ["pull-requests", "orchestration", "models", "jobs"], overrides: { models: [worker] }, settings: { "jobs.repos": [{ project: "~/code/web" }] } }, mac, [engine, agentSkills, tables, required]);
    expect(missing.dropped).toContainEqual({ pack: "jobs", item: "job nightly:web", reason: "jobs.repos entry 1 needs constructor: Built by?", shown: true });
  });

  test("keeps only the items whose plans hold and records why the others dropped", () => {
    const claude = withTables({ plan: "claude" }, devbox);
    expect(claude.config.filter((entry) => entry.key === "defaultModel").map((entry) => entry.value)).toEqual(["claude-only"]);
    expect(claude.steps.map((step) => step.id)).toEqual([]);
    expect(claude.dropped).toContainEqual({ pack: "models", item: "step codex-cli", reason: "not for plan claude" });
    expect(withTables({ plan: "both" }, devbox).steps.map((step) => step.id)).toEqual(["codex-cli"]);
  });

  test("fills the plan's model table and renders it after the owning pack's fragment", () => {
    const result = withTables({ plan: "both" });
    expect(result.models.map((row) => row.model)).toEqual(["claude-both", "gpt-review"]);
    const agents = file(result, ".agents/AGENTS.md");
    expect(agents).toContain("# Models fragment\n\n## Model selection\n\n| Work | Model | Effort |\n| --- | --- | --- |\n| Implementation and tests | `claude-both` | high |\n| Review | `gpt-review` | high |\n");
    expect(agents.indexOf("## Model selection")).toBeLessThan(agents.indexOf("## About me") < 0 ? Infinity : agents.indexOf("## About me"));
  });

  test("has no model table for a plan the pack leaves out", () => {
    const result = withTables({ plan: "codex" });
    expect(result.models).toEqual([]);
    expect(file(result, ".agents/AGENTS.md")).not.toContain("## Model selection");
  });

  test("lets the profile replace a row by role or add one", () => {
    const extra = { role: "lookup", work: "Lookups", provider: "claude" as const, model: "small", effort: "medium" as const };
    const replaced = { ...rows("mine")[0]! };
    const result = withTables({ plan: "both", overrides: { models: [replaced, extra] } });
    expect(result.models.map((row) => `${row.role}=${row.model}`)).toEqual(["implementation=mine", "review=gpt-review", "lookup=small"]);
  });

  test("throws when two packs declare a model table", () => {
    const rival = withPack({ schema: 1, name: "rival", summary: "Rival.", models: { claude: rows("rival") } });
    expect(() => plan({ packs: ["models", "rival"] }, mac, [engine, agentSkills, tables, rival])).toThrow("the model table is declared by both models and rival");
  });

  test("links pack files into the home directory, limited by os", () => {
    const links = (result: Plan) => result.files.filter((item) => "source" in item && item.target.startsWith(".config/"));
    expect(links(withTables({}, devbox))).toEqual([
      { target: ".config/hedge/hooks/guard.ts", source: join(tables.dir, "packs/models/hooks/guard.ts") },
      { target: ".config/systemd/user/hedge-heavy.slice", source: join(tables.dir, "packs/models/heavy.slice") },
    ]);
    expect(links(withTables()).map((item) => item.target)).toEqual([".config/hedge/hooks/guard.ts"]);
  });

  test("refuses a pack file that leaves its pack or the home directory", () => {
    const outside = withPack({ schema: 1, name: "rival", summary: "Rival.", files: [{ path: "../x", target: ".x" }] });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, outside])).toThrow("rival: path ../x leaves its pack");
    const away = withPack({ schema: 1, name: "rival", summary: "Rival.", files: [{ path: "x", target: "../x" }] }, { x: "x" });
    expect(() => plan({ packs: ["rival"] }, mac, [engine, away])).toThrow("target ../x leaves the home directory");
  });
});

describe("a step's undo", () => {
  const step = { id: "auto-box", run: ["box-on"], check: ["box-is-on"], undo: ["box-off"], workflow: "boxes" };
  const signIn = { id: "sign-in", say: "Sign in to the box service.", probe: ["signed-in"], workflow: "boxes" };
  const team = (steps: PackManifest["steps"]) => withPack({ schema: 1, name: "team", summary: "Team.", workflows: [{ id: "boxes", name: "Boxes", sentence: "Boxes.", default: true }], human: [signIn], steps });
  const box = (on: boolean, undo = 0) => {
    const world = { on, signedIn: true };
    const run = async (command: string[]) => {
      const name = command.join(" ");
      if (name === "box-is-on") return world.on ? 0 : 1;
      if (name === "box-state") return world.signedIn ? (world.on ? 0 : 1) : 3;
      if (name === "box-unsure") return 3;
      if (name === "box-on") return (world.on = true), 0;
      if (name === "box-off") return undo || ((world.on = false), 0);
      if (name === "signed-in") return world.signedIn ? 0 : 1;
      if (name === "broken") return 1;
      return 0;
    };
    return { world, run };
  };
  const planWith = (steps: PackManifest["steps"], workflows: Record<string, boolean>, machine = devbox) => plan({ packs: ["team"], workflows }, machine, [engine, team(steps)]);

  test("runs once the step's workflow is off and its check shows what it set, and doctor reports it until then", async () => {
    const { world, run } = box(true);
    const off = planWith([step], { boxes: false });
    const home = temp.make("home-");
    expect((await check(off, { home, run })).findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "The workflow boxes is off, but step auto-box of the team pack still holds what it set. Run hedge apply to undo it.", repair: "apply" });
    const applied = await apply(off, { home, run });
    expect(world.on).toBe(false);
    expect(applied.actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "workflow boxes is off" });
    expect((await apply(off, { home, run })).actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
    expect((await check(off, { home, run })).findings.map((finding) => finding.id)).not.toContain("undo:auto-box");
  });

  test("leaves the step alone while its workflow is on, or when it is off for another reason", async () => {
    const on = box(true);
    await apply(planWith([step], {}), { home: temp.make("home-"), run: on.run });
    expect(on.world.on).toBe(true);
    const elsewhere = box(true);
    await apply(planWith([{ ...step, on: ["darwin"] }], { boxes: false }), { home: temp.make("home-"), run: elsewhere.run });
    expect(elsewhere.world.on).toBe(true);
  });

  test("leaves a step alone when the hub does not serve its service, even with its workflow off", async () => {
    const unserved = withPack({ schema: 1, name: "team", summary: "Team.", workflows: [{ id: "boxes", name: "Boxes", sentence: "Boxes.", default: true }], served: [{ id: "box-api", on: ["darwin"], roles: ["hub"], port: 4630, health: "/health" }], steps: [{ ...step, whenServed: "team/box-api" }] });
    const off = plan({ packs: ["team"], workflows: { boxes: false } }, devbox, [engine, unserved]);
    expect(off.dropped).toContainEqual({ pack: "team", item: "step auto-box", reason: "the hub does not serve team/box-api" });
    const { world, run } = box(true);
    const applied = await apply(off, { home: temp.make("home-"), run });
    expect(world.on).toBe(true);
    expect(applied.actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
  });

  test("an undo that fails is reported, and the next apply tries again", async () => {
    const { world, run } = box(true, 1);
    const report = await apply(planWith([step], { boxes: false }), { home: temp.make("home-"), run });
    expect(world.on).toBe(true);
    expect(report.findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "Hedge could not undo step auto-box of the team pack, whose workflow boxes is off. The next hedge apply tries again.", repair: "apply" });
  });

  test("waits for the step's prerequisite and runs nothing in a pack whose step failed in this apply", async () => {
    const waiting = box(true);
    waiting.world.signedIn = false;
    const gated = planWith([{ ...step, after: "sign-in" }], { boxes: false });
    const home = temp.make("home-");
    expect((await apply(gated, { home, run: waiting.run })).actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
    expect(waiting.world.on).toBe(true);
    expect((await check(gated, { home, run: waiting.run })).findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "Step auto-box of the team pack waits for sign-in before Hedge can undo it.", repair: "human" });
    waiting.world.signedIn = true;
    await apply(gated, { home, run: waiting.run });
    expect(waiting.world.on).toBe(false);
    const broken = box(true);
    await apply(planWith([{ id: "broken", run: ["broken"], check: ["broken"] }, step], { boxes: false }), { home: temp.make("home-"), run: broken.run });
    expect(broken.world.on).toBe(true);
  });

  test("a check that cannot tell before the prerequisite passes leaves a note that keeps doctor green, and the undo runs once it passes", async () => {
    const blind = box(true);
    blind.world.signedIn = false;
    const gated = planWith([{ ...step, check: ["box-state"], after: "sign-in" }], { boxes: false });
    const home = temp.make("home-");
    const note = { id: "undo:auto-box", pack: "team", say: "Step auto-box of the team pack waits for sign-in before Hedge can undo it." };
    expect((await apply(gated, { home, run: blind.run })).findings).toContainEqual(note);
    expect(blind.world.on).toBe(true);
    const doctor = await check(gated, { home, run: blind.run });
    expect(doctor.findings).toContainEqual(note);
    expect(doctor.ok).toBe(true);
    blind.world.signedIn = true;
    await apply(gated, { home, run: blind.run });
    expect(blind.world.on).toBe(false);
  });

  test("a check that cannot tell once the prerequisite passes is a failure", async () => {
    const unsure = planWith([{ ...step, check: ["box-unsure"], after: "sign-in" }], { boxes: false });
    const home = temp.make("home-");
    const { world, run } = box(true);
    const finding = { id: "undo:auto-box", pack: "team", say: "Hedge cannot tell whether step auto-box of the team pack still holds what it set, though its workflow boxes is off.", repair: "apply" as const };
    expect((await apply(unsure, { home, run })).findings).toContainEqual(finding);
    expect(world.on).toBe(true);
    const doctor = await check(unsure, { home, run });
    expect(doctor.findings).toContainEqual(finding);
    expect(doctor.ok).toBe(false);
  });

  test("a dry run previews the undo without running it, and leaves out an undo that waits", async () => {
    const { world, run } = box(true);
    const gated = planWith([{ ...step, after: "sign-in" }], { boxes: false });
    const preview = await apply(gated, { home: temp.make("home-"), run, dryRun: true });
    expect(preview.actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "hedge apply would undo it: workflow boxes is off" });
    expect(world.on).toBe(true);
    world.signedIn = false;
    const waiting = await apply(gated, { home: temp.make("home-"), run, dryRun: true });
    expect(waiting.actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
  });

  test("a Base step whose undo fails fails the apply", async () => {
    const off = planWith([step], { boxes: false });
    const base = { ...off, undo: off.undo!.map((item) => ({ ...item, pack: "base" })) };
    expect((await apply(base, { home: temp.make("home-"), run: box(true, 1).run })).ok).toBe(false);
    expect((await apply(off, { home: temp.make("home-"), run: box(true, 1).run })).ok).toBe(true);
  });

  test("a Base step whose check cannot tell fails the apply, but not while it waits for its prerequisite", async () => {
    const asBase = (steps: PackManifest["steps"]) => {
      const off = planWith(steps, { boxes: false });
      return { ...off, undo: off.undo!.map((item) => ({ ...item, pack: "base" })) };
    };
    expect((await apply(asBase([{ ...step, check: ["box-unsure"] }]), { home: temp.make("home-"), run: box(true).run })).ok).toBe(false);
    const waiting = box(true);
    waiting.world.signedIn = false;
    expect((await apply(asBase([{ ...step, check: ["box-state"], after: "sign-in" }]), { home: temp.make("home-"), run: waiting.run })).ok).toBe(true);
  });

  test("runs on the next apply after its pack leaves the profile, and doctor reports it until then", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    await apply(planWith([step], {}), { home, run });
    expect(world.on).toBe(true);
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, team([step])]);
    expect((await check(removed, { home, run })).findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "The team pack is off, but step auto-box of the team pack still holds what it set. Run hedge apply to undo it.", repair: "apply" });
    expect((await apply(removed, { home, run, dryRun: true })).actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "hedge apply would undo it: the team pack is off" });
    expect(world.on).toBe(true);
    expect((await apply(removed, { home, run })).actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "the team pack is off" });
    expect(world.on).toBe(false);
    world.on = true;
    expect((await apply(removed, { home, run })).actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
    expect(world.on).toBe(true);
  });

  test("runs the undo the step had when it last applied, after a step left its pack's plan for a reason other than a workflow", async () => {
    const { world, run } = box(true);
    const home = temp.make("home-");
    await apply(planWith([{ ...step, workflow: undefined }], {}), { home, run });
    const moved = planWith([{ ...step, workflow: undefined, on: ["darwin"], undo: ["changed-undo"] }], {});
    const report = await apply(moved, { home, run });
    expect(report.actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "this machine no longer plans it" });
    expect(world.on).toBe(false);
  });

  test("leaves a step alone while its pack is in the profile but cannot be loaded, and never records a step it did not see hold", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    await apply(planWith([step], {}), { home, run });
    const outage = plan({ packs: ["team"], workflows: {} }, devbox, [engine]);
    expect((await apply(outage, { home, run })).actions.filter((action) => action.target.startsWith("step "))).toEqual([]);
    expect(world.on).toBe(true);
    const blocked = box(false);
    const fresh = temp.make("home-");
    await apply(planWith([{ ...step, after: "sign-in" }], {}), { home: fresh, run: async (command) => (command.join(" ") === "signed-in" ? 1 : blocked.run(command)) });
    blocked.world.on = true;
    await apply(plan({ packs: [], workflows: {} }, devbox, [engine, team([step])]), { home: fresh, run: blocked.run });
    expect(blocked.world.on).toBe(true);
  });

  test("waits for the prerequisite the step had when it applied, after its pack leaves", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    await apply(planWith([{ ...step, after: "sign-in" }], {}), { home, run });
    expect(world.on).toBe(true);
    world.signedIn = false;
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, team([step])]);
    expect((await apply(removed, { home, run })).findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "Step auto-box of the team pack waits for sign-in before Hedge can undo it.", repair: "human" });
    expect(world.on).toBe(true);
    world.signedIn = true;
    await apply(removed, { home, run });
    expect(world.on).toBe(false);
  });

  test("an undo that fails after its pack leaves is reported, and the next apply tries again", async () => {
    const failing = box(false, 1);
    const home = temp.make("home-");
    await apply(planWith([step], {}), { home, run: failing.run });
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, team([step])]);
    expect((await apply(removed, { home, run: failing.run })).findings).toContainEqual({ id: "undo:auto-box", pack: "team", say: "Hedge could not undo step auto-box of the team pack, which is off. The next hedge apply tries again.", repair: "apply" });
    const working = box(true);
    await apply(removed, { home, run: working.run });
    expect(working.world.on).toBe(false);
  });

  test("stops when the step ledger is not one, rather than forget what it would undo", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/steps.json"), JSON.stringify({ version: 1, steps: [{ pack: "team", id: "auto-box" }] }));
    await expect(apply(planWith([step], {}), { home, run: box(true).run })).rejects.toThrow(".local/state/hedge/steps.json is not a Hedge step ledger");
  });

  test("reads the step's left probe instead of its check, when the check also passes with nothing to hold", async () => {
    const { world, run } = box(true);
    const home = temp.make("home-");
    const doctored = { ...step, check: ["always-fine"], left: ["box-is-on"] };
    await apply(planWith([doctored], {}), { home, run });
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, team([doctored])]);
    expect((await apply(removed, { home, run })).actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "the team pack is off" });
    expect(world.on).toBe(false);
    expect((await apply(removed, { home, run })).findings.map((finding) => finding.id)).not.toContain("undo:auto-box");
    const workflowOff = box(true);
    expect((await apply(planWith([doctored], { boxes: false }), { home: temp.make("home-"), run: workflowOff.run })).actions).toContainEqual({ target: "step team/auto-box", operation: "remove", reason: "workflow boxes is off" });
    expect(workflowOff.world.on).toBe(false);
    await expect(loadPacks(team([{ ...step, left: ["box-is-on"], undo: undefined }]).dir)).rejects.toThrow("steps auto-box: left needs an undo");
    await expect(loadPacks(team([{ ...step, left: "box-is-on" as unknown as string[] }]).dir)).rejects.toThrow("steps auto-box: left must be a command list");
  });

  test("doctor names what a human step left once its pack is off, until a person removes it, and keeps doctor green", async () => {
    const { world, run } = box(true);
    const home = temp.make("home-");
    const leaving = team([]);
    leaving.packs[0]!.manifest.human = [{ ...signIn, undo: "Sign out with box logout." }];
    await apply(plan({ packs: ["team"], workflows: {} }, devbox, [engine, leaving]), { home, run });
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, leaving]);
    const note = { id: "left:sign-in", pack: "team", say: "The team pack is off. Sign out with box logout." };
    const doctor = await check(removed, { home, run });
    expect(doctor.findings).toContainEqual(note);
    expect(doctor.ok).toBe(true);
    world.signedIn = false;
    expect((await check(removed, { home, run })).findings).not.toContainEqual(note);
    const never = box(true);
    never.world.signedIn = false;
    const fresh = temp.make("home-");
    await apply(plan({ packs: ["team"], workflows: {} }, devbox, [engine, leaving]), { home: fresh, run: never.run });
    never.world.signedIn = true;
    expect((await check(removed, { home: fresh, run: never.run })).findings.map((finding) => finding.id)).not.toContain("left:sign-in");
    await expect(loadPacks(withPack({ schema: 1, name: "team", summary: "Team.", human: [{ ...signIn, undo: "" }] }).dir)).rejects.toThrow("human sign-in: undo must say what a person does");
  });

  test("doctor reads a human step's left probe once it leaves, keeps its record through a probe that fails while planned, and forgets it once nothing is left", async () => {
    const { world, run } = box(true);
    const home = temp.make("home-");
    const leaving = team([]);
    leaving.packs[0]!.manifest.human = [{ ...signIn, left: ["box-is-on"], undo: "Turn the box off by hand." }];
    const kept = plan({ packs: ["team"], workflows: {} }, devbox, [engine, leaving]);
    await apply(kept, { home, run });
    await apply(kept, { home, run: async (command) => (command.join(" ") === "signed-in" ? 127 : run(command)) });
    world.signedIn = false;
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, leaving]);
    const note = { id: "left:sign-in", pack: "team", say: "The team pack is off. Turn the box off by hand." };
    expect((await check(removed, { home, run })).findings).toContainEqual(note);
    world.on = false;
    await apply(removed, { home, run });
    world.on = true;
    expect((await check(removed, { home, run })).findings).not.toContainEqual(note);
    await expect(loadPacks(withPack({ schema: 1, name: "team", summary: "Team.", human: [{ ...signIn, left: ["box-is-on"] }] }).dir)).rejects.toThrow("human sign-in: left needs an undo");
  });

  test("records a human step from the probe the apply already ran", async () => {
    const { run } = box(true);
    const leaving = team([]);
    leaving.packs[0]!.manifest.human = [{ ...signIn, repair: ["sign-in-again"], undo: "Sign out with box logout." }];
    let probes = 0;
    const counted = async (command: string[]) => (command.join(" ") === "signed-in" && probes++, run(command));
    await apply(plan({ packs: ["team"], workflows: {} }, devbox, [engine, leaving]), { home: temp.make("home-"), run: counted });
    expect(probes).toBe(1);
  });

  test("doctor names the secrets folder of a pack that is off, and keeps it", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge/secrets/team"), { recursive: true });
    mkdirSync(join(home, ".config/hedge/secrets/not a pack"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/secrets/team/token"), "secret");
    const note = { id: "secrets:team", pack: "team", say: "The team pack is off. Its secrets stay in ~/.config/hedge/secrets/team. Delete that folder when you no longer need them." };
    expect((await check(planWith([], {}), { home, run: box(true).run })).findings).not.toContainEqual(note);
    const removed = plan({ packs: [], workflows: {} }, devbox, [engine, team([])]);
    await apply(removed, { home, run: box(true).run });
    expect(readFileSync(join(home, ".config/hedge/secrets/team/token"), "utf8")).toBe("secret");
    const doctor = await check(removed, { home, run: box(true).run });
    expect(doctor.findings).toContainEqual(note);
    expect(doctor.findings.map((finding) => finding.id)).not.toContain("secrets:not a pack");
    expect(doctor.ok).toBe(true);
  });

  const crew = (steps: PackManifest["steps"]) => withPack({ schema: 1, name: "crew", summary: "Crew.", steps });
  const gone = () => plan({ packs: [], workflows: {} }, devbox, [engine, team([step]), crew([{ ...step, id: "crew-box", run: ["crew-on"], check: ["crew-is-on"], undo: ["crew-off"] }])]);

  test("undoes a step that left before it applies the steps that stay, so a step that moved to another pack holds after one apply", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    await apply(planWith([step], {}), { home, run });
    const moved = plan({ packs: ["crew"], workflows: {} }, devbox, [engine, team([step]), crew([{ ...step, workflow: undefined }])]);
    const report = await apply(moved, { home, run });
    expect(report.ok).toBe(true);
    expect(world.on).toBe(true);
  });

  test("checks and undoes with the commands the step had when it last held, after its workflow goes off", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    await apply(planWith([step], {}), { home, run });
    await apply(planWith([{ ...step, check: ["broken"] }], { boxes: false }), { home, run });
    expect(world.on).toBe(false);
  });

  test("keeps each step as soon as it holds, so a step that stops the apply leaves the earlier ones to undo", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    const stops = async (command: string[]) => (command[0] === "stop" ? Promise.reject(new Error("stopped")) : run(command));
    await expect(apply(planWith([step, { id: "later", run: ["stop"] }], {}), { home, run: stops })).rejects.toThrow("stopped");
    await apply(gone(), { home, run });
    expect(world.on).toBe(false);
  });

  test("keeps a step that failed but holds what it set", async () => {
    const { world, run } = box(false);
    const home = temp.make("home-");
    const half = async (command: string[]) => (command.join(" ") === "box-on" ? ((world.on = true), 1) : run(command));
    expect((await apply(planWith([step], {}), { home, run: half })).findings).toContainEqual({ id: "step:auto-box", pack: "team", say: "Step auto-box of the team pack failed.", repair: "apply" });
    await apply(gone(), { home, run });
    expect(world.on).toBe(false);
  });

  test("keeps the steps of an apply that runs while another one does", async () => {
    const { world, run } = box(false);
    const other = { on: false };
    const home = temp.make("home-");
    const crewRun = async (command: string[]) => {
      const name = command.join(" ");
      if (name === "crew-is-on") return other.on ? 0 : 1;
      if (name === "crew-on") return (other.on = true), 0;
      if (name === "crew-off") return (other.on = false), 0;
      return run(command);
    };
    const crewPlan = plan({ packs: ["crew"], workflows: {} }, devbox, [engine, crew([{ ...step, id: "crew-box", workflow: undefined, run: ["crew-on"], check: ["crew-is-on"], undo: ["crew-off"] }])]);
    const meanwhile = async (command: string[]) => (command.join(" ") === "box-on" ? (await apply(crewPlan, { home, run: crewRun }), run(command)) : run(command));
    await apply(planWith([step], {}), { home, run: meanwhile });
    await apply(gone(), { home, run: crewRun });
    expect(world.on).toBe(false);
    expect(other.on).toBe(false);
  });

  test("refuses a step ledger that is a link, rather than run commands from another file", async () => {
    const home = temp.make("home-");
    const elsewhere = join(temp.make("elsewhere-"), "steps.json");
    writeFileSync(elsewhere, JSON.stringify({ version: 1, steps: [] }));
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".local/state/hedge/steps.json"));
    await expect(apply(planWith([step], {}), { home, run: box(true).run })).rejects.toThrow(".local/state/hedge/steps.json must be a regular file");
  });

  test("needs an id no other step of the pack uses, once a step has an undo", async () => {
    await expect(loadPacks(team([step, { ...step, run: ["other"] }]).dir)).rejects.toThrow("steps auto-box: a step with an undo needs an id no other step of the pack uses");
    await loadPacks(team([{ id: "twin", run: ["on-linux"], on: ["linux"] }, { id: "twin", run: ["on-mac"], on: ["darwin"] }]).dir);
  });

  test("needs a check, so Hedge can tell what is left to undo", async () => {
    await expect(loadPacks(team([{ id: "auto-box", run: ["box-on"], undo: ["box-off"] }]).dir)).rejects.toThrow("steps auto-box: undo needs a check");
    await expect(loadPacks(team([{ ...step, check: [] }]).dir)).rejects.toThrow("steps auto-box: undo needs a check");
    await expect(loadPacks(team([{ ...step, undo: "box-off" as unknown as string[] }]).dir)).rejects.toThrow("steps auto-box: undo must be a command list");
  });
});

describe("a pack that a profile names only by its old name", () => {
  const renamed = withPack(
    {
      schema: 1,
      name: "notes",
      title: "Notes",
      summary: "Keeps notes.",
      aliases: [{ name: "library", workflows: ["recall"] }],
      workflows: [
        { id: "recall", name: "Recall", sentence: "Recalls notes.", default: true },
        { id: "shared", name: "Shared", sentence: "Shares notes.", default: true },
      ],
      jobs: [
        { id: "recall-pull", command: ["pull"], schedule: { every: "5m" }, workflow: "recall" },
        { id: "sweep", command: ["sweep"], schedule: { every: "1d" } },
      ],
      skills: ["skills/notes"],
    } as PackManifest,
    { "skills/notes/SKILL.md": "# Notes\n" },
  );

  test("gets only what the old name's workflows hold", () => {
    const result = plan({ packs: ["library"], settings: {} }, mac, [engine, renamed]);
    expect(result.jobs.filter((job) => job.pack === "notes").map((job) => job.id)).toEqual(["recall-pull"]);
    expect(result.files.some((item) => item.target.endsWith("skills/notes"))).toBe(false);
  });

  test("gets the whole pack once the profile names it", () => {
    const result = plan({ packs: ["library", "notes"], settings: {} }, mac, [engine, renamed]);
    expect(result.jobs.filter((job) => job.pack === "notes").map((job) => job.id)).toEqual(["recall-pull", "sweep"]);
    expect(result.files.some((item) => item.target.endsWith("skills/notes"))).toBe(true);
  });

  test("keeps a workflow outside the old name's workflows off, even when the profile turns it on", () => {
    const result = plan({ packs: ["library"], settings: {}, workflows: { shared: true } }, mac, [engine, renamed]);
    expect(result.workflows.filter((workflow) => workflow.pack === "notes").map(({ id, active }) => ({ id, active }))).toEqual([{ id: "recall", active: true }, { id: "shared", active: false }]);
  });

  test("meets a requirement written with the old name by the old name's workflows, and a requirement of the new name only by the new name", () => {
    const needing = (name: string, requires: string) => ({ schema: 1, name, summary: "Needs notes.", requires: [requires] }) as PackManifest;
    const sources = [engine, renamed, withPack(needing("old-reader", "library")), withPack(needing("new-reader", "notes"))];
    const result = plan({ packs: ["library", "old-reader", "new-reader"], settings: {} }, mac, sources);
    expect(result.packs.filter((pack) => pack.name.endsWith("reader")).map(({ name, available, reason }) => ({ name, available, reason }))).toEqual([
      { name: "old-reader", available: true, reason: undefined },
      { name: "new-reader", available: false, reason: "requires notes" },
    ]);
    expect(result.jobs.filter((job) => job.pack === "notes").map((job) => job.id)).toEqual(["recall-pull"]);
  });

  test("lists in the service catalog only the services that the hub runs for the old name", () => {
    const service = (id: string, port: number, workflow?: string) => ({ id, port, health: "/health", roles: ["hub", "solo"], ...(workflow ? { workflow } : {}) });
    const job = (id: string, workflow?: string) => ({ id, command: ["hedge", "run", `notes/${id}`], schedule: { every: "always" }, roles: ["hub", "solo"], ...(workflow ? { workflow } : {}) });
    const serving = withPack({ ...renamed.packs[0]!.manifest, served: [service("recall-api", 4700, "recall"), service("sweep-api", 4701)], jobs: [job("recall-api", "recall"), job("sweep-api")] } as PackManifest);
    const sources = [engine, serving];
    const onHub = plan({ packs: ["library"], hub: "hub-1", settings: {} }, { schema: 1, role: "linux", os: "linux", name: "hub-1" }, sources);
    const onNode = plan({ packs: ["library"], hub: "hub-1", settings: {} }, { schema: 1, role: "linux", os: "linux", name: "node-2" }, sources);
    expect(onHub.jobs.filter((item) => item.pack === "notes").map((item) => item.id)).toEqual(["recall-api"]);
    expect([onHub, onNode].map((result) => (result.catalog ?? []).map((entry) => `${entry.pack}/${entry.id}`))).toEqual([["notes/recall-api"], ["notes/recall-api"]]);
  });

  test("refuses an old name that a pack still has, or that two packs take", () => {
    const taking = (name: string) => withPack({ schema: 1, name, summary: "Takes library.", aliases: [{ name: "library", workflows: [] }] } as PackManifest);
    expect(() => plan({ packs: ["notes"], settings: {} }, mac, [engine, renamed, taking("boxes")])).toThrow("packs notes and boxes both take the old name library");
    expect(() => plan({ packs: ["notes"], settings: {} }, mac, [engine, renamed, withPack({ schema: 1, name: "library", summary: "Still here." } as PackManifest)])).toThrow("pack notes takes the old name library, which another pack still has");
  });
});

describe("a hub that the profile lists", () => {
  const steps = (step: NonNullable<PackManifest["steps"]>[number], overrides: Partial<Profile>, machine: KnownMachine) =>
    plan({ packs: ["nodes"], ...overrides }, machine, [engine, validPack({ schema: 1, name: "nodes", summary: "Nodes.", steps: [step] })]).steps.filter((planned) => planned.pack === "nodes").map((planned) => planned.id);
  const hub: KnownMachine = { schema: 1, role: "hub", os: "linux", name: "hub-1" };
  const node: KnownMachine = { schema: 1, role: "devbox", os: "linux", name: "node-1" };

  test("plans an item scoped to devbox alone, and an unlisted hub drops it", () => {
    const nodeOnly = { id: "node-only", run: ["true"], roles: ["devbox" as const] };
    expect(steps(nodeOnly, { hub: "hub-1", devboxes: ["hub-1", "node-1"] }, hub)).toEqual(["node-only"]);
    expect(steps(nodeOnly, { hub: "hub-1", devboxes: ["node-1"] }, hub)).toEqual([]);
  });

  test("drops a notOnHub item, which a node and a solo machine still plan", () => {
    const reachHub = { id: "reach-hub", run: ["true"], roles: ["hub" as const, "devbox" as const, "solo" as const], notOnHub: true };
    expect(steps(reachHub, { hub: "hub-1", devboxes: ["hub-1", "node-1"] }, hub)).toEqual([]);
    expect(steps(reachHub, { hub: "hub-1", devboxes: ["hub-1", "node-1"] }, node)).toEqual(["reach-hub"]);
    expect(steps(reachHub, {}, { schema: 1, role: "linux", os: "linux" })).toEqual(["reach-hub"]);
  });

  test("plans a besideHub item only on a member the profile lists beside its hub, a Mac only once recorded as darwin, and says why elsewhere", () => {
    const besideHub = { id: "beside-hub", run: ["true"], roles: ["hub" as const, "devbox" as const, "linux" as const, "mac" as const], besideHub: true };
    const laptop: KnownMachine = { schema: 1, role: "mac", os: "darwin", name: "laptop" };
    const reasons = (overrides: Partial<Profile>, machine: KnownMachine) => plan({ packs: ["nodes"], ...overrides }, machine, [engine, validPack({ schema: 1, name: "nodes", summary: "Nodes.", steps: [besideHub] })]).dropped.filter((item) => item.pack === "nodes").map((item) => item.reason);
    expect(steps(besideHub, { hub: "hub-1", devboxes: ["hub-1", "node-1"] }, node)).toEqual(["beside-hub"]);
    expect(reasons({ hub: "hub-1", devboxes: ["hub-1", "node-1"] }, hub)).toEqual(["it reaches the hub from another machine"]);
    expect(reasons({ devboxes: ["node-1"] }, node)).toEqual(["your profile names no hub"]);
    expect(reasons({}, { schema: 1, role: "linux", os: "linux" })).toEqual(["your profile names no hub"]);
    expect(reasons({ hub: "hub-1", devboxes: ["hub-1"] }, node)).toEqual(["your profile does not list this machine beside the hub"]);
    expect(steps(besideHub, { hub: "hub-1", devboxes: ["hub-1", "laptop"], systems: { laptop: "darwin" } }, laptop)).toEqual(["beside-hub"]);
    expect(reasons({ hub: "hub-1", devboxes: ["hub-1", "laptop"] }, laptop)).toEqual(["your profile does not list this Mac beside the hub"]);
    expect(reasons({ hub: "hub-1", devboxes: ["hub-1"] }, laptop)).toEqual(["your profile does not list this Mac beside the hub"]);
  });

  test("fails, naming both owners, when it matches a member-only and a hub-only entry for one config key", () => {
    const memberSide = validPack({ schema: 1, name: "member-side", summary: "Member side.", config: [{ provider: "claude", key: "env.WHERE", value: "member", roles: ["devbox"] }] });
    const hubSide = validPack({ schema: 1, name: "hub-side", summary: "Hub side.", config: [{ provider: "claude", key: "env.WHERE", value: "hub", roles: ["hub"] }] });
    expect(() => plan({ packs: ["member-side", "hub-side"], hub: "hub-1", devboxes: ["hub-1", "node-1"] }, hub, [engine, memberSide, hubSide])).toThrow(new ResolveError("claude:env.WHERE is owned by both member-side and hub-side"));
  });
});

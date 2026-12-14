import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { tempDirs } from "../testing/git.ts";
import {
  inspectStaticSource,
  isAllowedThirdPartyConfigKey,
  isAllowedThirdPartyTarget,
  isFullCommitSha,
  normalizeRepoKey,
  repoHash,
  validateRemoteRepo,
  validateSourceDirectory,
  validateTreeEntries,
  type SourceFile,
  type StaticInspection,
} from "./source-policy.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const encode = (text: string) => new TextEncoder().encode(text);
const text = (path: string, content: string, mode: SourceFile["mode"] = "100644"): SourceFile => ({ path, mode, bytes: encode(content) });
const binary = (path: string, bytes: Uint8Array): SourceFile => ({ path, mode: "100644", bytes });
const manifest = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({ schema: 1, name, summary: `The ${name} pack.`, ...extra });
const pack = (name: string, extra: Record<string, unknown> = {}) => text(`packs/${name}/pack.json`, manifest(name, extra));
const skill = (path: string, front = "") => text(path, `---\nname: ${path.split("/").at(-2)}\ndescription: A skill.\n${front}---\n\n# Skill\n`);

function ok(result: StaticInspection) {
  if (result.outcome !== "ok") throw new Error(`refused: ${result.reasons.join("; ")}`);
  return result;
}

function refusedFor(result: StaticInspection) {
  if (result.outcome !== "refused") throw new Error("expected refused");
  return result.reasons.join("\n");
}

const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const le16 = (value: number) => [value & 255, (value >>> 8) & 255];
const le24 = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255];
const le32 = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];
const ascii = (value: string) => [...value].map((char) => char.charCodeAt(0));

function pngChunk(type: string, data: number[]) {
  const body = new Uint8Array([...ascii(type), ...data]);
  return [...be32(data.length), ...body, ...be32(Bun.hash.crc32(body))];
}

function png(width: number, height: number, { animated = false, trailing = [] as number[], pixels = true } = {}) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...pngChunk("IHDR", [...be32(width), ...be32(height), 8, 6, 0, 0, 0]),
    ...(animated ? pngChunk("acTL", [...be32(2), ...be32(0)]) : []),
    ...(pixels ? pngChunk("IDAT", [...deflateSync(new Uint8Array(height * (1 + width * 4)))]) : []),
    ...pngChunk("IEND", []),
    ...trailing,
  ]);
}

function gif(width: number, height: number, frames: number, at = { left: 0, top: 0, width, height }) {
  const frame = [0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, ...le16(at.left), ...le16(at.top), ...le16(at.width), ...le16(at.height), 0x00, 0x02, 0x02, 0x44, 0x01, 0x00];
  return new Uint8Array([...ascii("GIF89a"), ...le16(width), ...le16(height), 0x80, 0x00, 0x00, 0, 0, 0, 255, 255, 255, ...Array.from({ length: frames }, () => frame).flat(), 0x3b]);
}

function riff(chunks: number[][]) {
  const body = [...ascii("WEBP"), ...chunks.flat()];
  return new Uint8Array([...ascii("RIFF"), ...le32(body.length), ...body]);
}

const webpChunk = (type: string, data: number[]) => [...ascii(type), ...le32(data.length), ...data, ...(data.length % 2 ? [0] : [])];
const vp8l = (width: number, height: number) => webpChunk("VP8L", [0x2f, ...le32((width - 1) | ((height - 1) << 14)), 0, 0, 0]);
const vp8 = (width: number, height: number) => webpChunk("VP8 ", [0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height), 0, 0]);
const vp8x = (width: number, height: number, flags: number) => webpChunk("VP8X", [flags, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)]);

function jpeg(width: number, height: number, { mpf = false, appended = false, secondSoi = false, scan = true } = {}) {
  const segment = (marker: number, data: number[]) => [0xff, marker, ...[(data.length + 2) >> 8, (data.length + 2) & 255], ...data];
  const image = [
    0xff, 0xd8,
    ...segment(0xe0, [...ascii("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...(mpf ? segment(0xe2, [...ascii("MPF"), 0, 0x4d, 0x4d, 0, 0x2a]) : []),
    ...segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]),
    ...(scan ? [...segment(0xda, [1, 1, 0, 0, 0x3f, 0]), 0x12, 0x34, 0xff, 0x00, 0x56] : []),
    ...(secondSoi ? [0xff, 0xd8] : []),
    0xff, 0xd9,
  ];
  return new Uint8Array([...image, ...(appended ? image : [])]);
}

describe("repository keys", () => {
  test("a GitHub repository has one key whatever form names it", () => {
    for (const form of ["Owner/Repo", "https://github.com/owner/repo.git", "git@github.com:OWNER/repo.git", "ssh://git@github.com/owner/Repo"]) {
      expect(normalizeRepoKey(form)).toBe("github:owner/repo");
    }
    expect(normalizeRepoKey("https://git.example.org/team/tools.git")).toBe("https://git.example.org/team/tools");
  });

  test("a repository on this machine keeps its whole path, since another folder may end in .git", () => {
    expect(normalizeRepoKey("/srv/git/tools.git")).toBe("/srv/git/tools.git");
    expect(normalizeRepoKey("/srv/git/tools/")).toBe("/srv/git/tools");
  });

  test("a repository hash is the SHA-256 of its key", () => {
    expect(repoHash("github:owner/repo")).toBe(new Bun.CryptoHasher("sha256").update("github:owner/repo").digest("hex"));
  });

  test("only a full SHA-1 or SHA-256 commit counts as a pin", () => {
    expect(isFullCommitSha("a".repeat(40))).toBe(true);
    expect(isFullCommitSha("B".repeat(64))).toBe(true);
    for (const ref of ["main", "a".repeat(39), "a".repeat(41), "g".repeat(40), "v1.0.0"]) expect(isFullCommitSha(ref)).toBe(false);
  });
});

describe("remote repositories", () => {
  test("owner/repo, https, ssh, and scp-like forms are allowed", () => {
    expect(validateRemoteRepo("owner/repo")).toEqual({ ok: true, url: "https://github.com/owner/repo.git", repoKey: "github:owner/repo" });
    expect(validateRemoteRepo("https://github.com/owner/repo.git")).toMatchObject({ ok: true, repoKey: "github:owner/repo" });
    expect(validateRemoteRepo("ssh://git@git.example.org:2222/team/tools.git")).toMatchObject({ ok: true });
    expect(validateRemoteRepo("git@github.com:owner/repo.git")).toMatchObject({ ok: true, url: "git@github.com:owner/repo.git" });
  });

  test("file URLs, local paths, options, and odd characters are refused", () => {
    const refused = ["file:///tmp/repo", "/tmp/repo", "./repo", "../repo", "~/repo", "-uowner/repo", "--upload-pack=touch", "owner/repo extra", "owner\n/repo", "owner/re\u0000po", "https://github.com//repo", "https://user:secret@github.com/o/r", "ext::sh -c touch", "git@-oProxyCommand=x:o/r", "http://github.com/o/r", "", "owner//repo", "owner/../repo"];
    for (const repo of refused) expect(validateRemoteRepo(repo).ok).toBe(false);
  });
});

describe("third-party allowlists", () => {
  test("file targets stay in the pack's own folders, a hook event folder, or the gateway upstreams", () => {
    for (const target of [".config/hedge/packs/tools/run.ts", ".local/share/hedge/packs/tools/data/x.json", ".config/hedge/hooks/PreToolUse/tools.ts", ".config/hedge/mcp-gateway/upstreams/tools.json"]) {
      expect(isAllowedThirdPartyTarget("tools", target)).toBe(true);
    }
    const refused = [".config/hedge/packs/other/run.ts", ".config/hedge/packs/tools/", ".config/hedge/packs/tools", ".config/hedge/hooks/PreToolUse", ".config/hedge/hooks/Pre-Tool/x.ts", ".config/hedge/hooks/1Event/x.ts", ".config/hedge/mcp-gateway/upstreams", ".config/hedge/packs/tools/../../secrets/x", ".config/hedge/packs/tools/./x", "/.config/hedge/packs/tools/x", ".config/hedge/packs/tools/x\u0000", ".config\\hedge\\packs\\tools\\x", ".ssh/authorized_keys", ".bashrc", ".config/hedge/secrets/x", ".local/share/hedge/engine/x"];
    for (const target of refused) expect(isAllowedThirdPartyTarget("tools", target)).toBe(false);
  });

  test("config keys are one MCP server or one T3 provider instance", () => {
    expect(isAllowedThirdPartyConfigKey("claude", "mcpServers.tools")).toBe(true);
    expect(isAllowedThirdPartyConfigKey("codex", "mcp_servers.tools-2")).toBe(true);
    expect(isAllowedThirdPartyConfigKey("t3", "providerInstances.muse")).toBe(true);
    const refused: Array<[string, string]> = [["claude", "mcpServers"], ["claude", "mcp_servers.tools"], ["claude", "mcpServers.a.command"], ["claude", "mcpServers.__proto__"], ["claude", "disableAllHooks"], ["claude", "env.HTTPS_PROXY"], ["claude", "hooks.PreToolUse"], ["claude", "permissions.defaultMode"], ["claude", "apiKeyHelper"], ["codex", "mcpServers.tools"], ["codex", "mcp_servers"], ["codex", "model_providers.x"], ["codex", "notify"], ["t3", "mcpServers.tools"], ["claude", "providerInstances.muse"], ["t3", "providerInstances.a.driver"], ["t3", "projectScriptOverrides"]];
    for (const [provider, key] of refused) expect(isAllowedThirdPartyConfigKey(provider, key)).toBe(false);
  });
});

describe("tree entries", () => {
  const entry = (path: string, mode = "100644", size = 10) => ({ path, mode, size });

  test("a plain tree passes", () => {
    expect(validateTreeEntries([entry("skills/a/SKILL.md"), entry("bin/run.sh", "100755")])).toEqual([]);
  });

  test("unsafe paths, links, submodules, and collisions are refused", () => {
    const cases: Array<[Array<ReturnType<typeof entry>>, string]> = [
      [[entry("")], "empty"],
      [[entry("/etc/passwd")], "absolute"],
      [[entry("a/../b")], "normalized"],
      [[entry("a/./b")], "normalized"],
      [[entry("a//b")], "normalized"],
      [[entry("a\\b")], "backslash"],
      [[entry("a\u0001b")], "control"],
      [[entry("a\u007fb")], "control"],
      [[entry(".git/config")], ".git"],
      [[entry("x/.GIT/hooks/post-checkout")], ".git"],
      [[entry("README.md"), entry("readme.md")], "collides"],
      [[entry("a"), entry("a/b")], "collides"],
      [[entry("Docs/note.md"), entry("docs/tips.md")], "collides"],
      [[entry("docs"), entry("Docs/tips.md")], "collides"],
      [[entry("link", "120000")], "120000"],
      [[entry("vendor/lib", "160000", Number.NaN)], "160000"],
      [[entry("packs/tools/pack.ts")], "pack.ts"],
      [[entry("packs/tools/Pack.TS")], "pack.ts"],
      [[entry("skills/jot/skill.md")], "SKILL.md exactly"],
      [[entry("packs/tools/Pack.json")], "pack.json exactly"],
      [[entry("notes/café.md")], "characters"],
      [[entry("Packs/tools/pack.json")], "spell Packs as packs"],
      [[entry("SKILLS/jot/SKILL.md")], "spell SKILLS as skills"],
      [[entry("packs/tools/Commands/run.ts")], "spell Commands as commands"],
      [[entry(`docs/${"a".repeat(250)}.md`)], "255 characters"],
      [[entry(`${"d/".repeat(17)}x.md`)], "16 folders"],
    ];
    for (const [entries, reason] of cases) expect(validateTreeEntries(entries).join("\n")).toContain(reason);
    expect(validateTreeEntries([entry(`${"d/".repeat(16)}x.md`)])).toEqual([]);
  });

  test("size caps refuse before any byte is read", async () => {
    expect(validateTreeEntries([entry("big.md", "100644", 64 * 1024 + 1)]).join()).toContain("64 KB");
    expect(validateTreeEntries([entry("big.png", "100644", 512 * 1024 + 1)]).join()).toContain("512 KB");
    expect(validateTreeEntries(Array.from({ length: 200 }, (_, index) => entry(`f${index}.md`)))).toEqual([]);
    expect(validateTreeEntries(Array.from({ length: 201 }, (_, index) => entry(`f${index}.md`)))).toEqual(["the source has 201 files, over the limit of 200 files"]);
    expect(validateTreeEntries(Array.from({ length: 11 }, (_, index) => entry(`i${index}.png`))).join()).toContain("10 images");
    expect(validateTreeEntries(Array.from({ length: 5 }, (_, index) => entry(`i${index}.png`, "100644", 500 * 1024))).join()).toContain("2 MB");
    expect(validateTreeEntries(Array.from({ length: 24 }, (_, index) => entry(`t${index}.md`, "100644", 64 * 1024))).join()).toContain("1500 KB");
  });
});

describe("static inspection", () => {
  test("a pack of instructions, skills, and docs is content-only", async () => {
    const result = ok(await inspectStaticSource([
      pack("notes", { title: "Notes", instructions: "AGENTS.md", skills: ["skills/jot"], workflows: [{ id: "jot", name: "Jot", sentence: "Jots notes.", default: true }] }),
      text("packs/notes/AGENTS.md", "Keep notes short."),
      skill("packs/notes/skills/jot/SKILL.md"),
      binary("packs/notes/logo.png", png(16, 8)),
      text("README.md", "# Notes\n"),
    ]));
    expect(result.layout).toBe("pack");
    expect(result.card.capability).toBe("content-only");
    expect(result.card.offeredSkills).toEqual(["jot"]);
    expect(result.card.linkedSkills).toEqual([]);
    expect(result.packs.map((item) => item.name)).toEqual(["notes"]);
    expect(result.imageFiles).toMatchObject([{ path: "packs/notes/logo.png", format: "png", width: 16, height: 8 }]);
    expect(result.textFiles.map((file) => file.path)).toEqual(["README.md", "packs/notes/AGENTS.md", "packs/notes/pack.json", "packs/notes/skills/jot/SKILL.md"]);
  });

  test("a pack that links files, sets config, or ships commands is executable and shows each surface", async () => {
    const result = ok(await inspectStaticSource([
      pack("tools", {
        files: [{ path: "hooks/guard.ts", target: ".config/hedge/hooks/PreToolUse/tools.ts" }, { path: "upstreams/tools.json", target: ".config/hedge/mcp-gateway/upstreams/tools.json" }],
        config: [{ provider: "claude", key: "mcpServers.tools", value: { type: "stdio", command: "tools" } }],
        steps: [{ id: "install", run: ["true"] }],
        checks: [{ id: "ready", run: ["true"], say: "Tools are ready." }],
        jobs: [{ id: "sync", command: ["true"], schedule: { every: "1h" } }],
        human: [{ id: "sign-in", say: "Sign in.", probe: ["true"] }],
        codexRules: [{ path: "rules/tools.rules" }],
        t3ProjectScripts: [{ id: "setup", name: "Setup", command: "true", projects: ["~/dev/*"] }],
      }),
      text("packs/tools/hooks/guard.ts", "export {};\n"),
      text("packs/tools/upstreams/tools.json", "{}\n"),
      text("packs/tools/rules/tools.rules", "prefix_rule()\n"),
      text("packs/tools/commands/tools.ts", "console.log('see https://tools.example.com/docs and http://Other.example.net:8080/x');\n"),
    ]));
    expect(result.card.capability).toBe("executable");
    expect(result.card.filesTargets).toEqual([{ pack: "tools", path: "hooks/guard.ts", target: ".config/hedge/hooks/PreToolUse/tools.ts" }, { pack: "tools", path: "upstreams/tools.json", target: ".config/hedge/mcp-gateway/upstreams/tools.json" }]);
    expect(result.card.configKeys).toEqual([{ pack: "tools", provider: "claude", key: "mcpServers.tools" }]);
    expect(result.card.commandFiles).toEqual(["packs/tools/commands/tools.ts"]);
    expect(result.card.steps).toEqual([{ pack: "tools", id: "install" }]);
    expect(result.card.checks).toEqual([{ pack: "tools", id: "ready" }]);
    expect(result.card.jobs).toEqual([{ pack: "tools", id: "sync" }]);
    expect(result.card.human).toEqual([{ pack: "tools", id: "sign-in" }]);
    expect(result.card.codexRules).toEqual([{ pack: "tools", path: "rules/tools.rules" }]);
    expect(result.card.t3ProjectScripts).toEqual([{ pack: "tools", id: "setup" }]);
    expect(result.card.externalUrls).toEqual(["http://Other.example.net:8080/x", "https://tools.example.com/docs"]);
    expect(result.card.externalDomains).toEqual(["other.example.net", "tools.example.com"]);
    expect(result.card.warnings.join("\n")).toContain("updatedInput");
  });

  test("warns on case variants of PreToolUse hook targets", async () => {
    for (const event of ["pretooluse", "PRETOOLUSE", "PretoolUse"]) {
      const result = ok(await inspectStaticSource([
        pack("tools", { files: [{ path: "hooks/guard.ts", target: `.config/hedge/hooks/${event}/tools.ts` }] }),
        text("packs/tools/hooks/guard.ts", "export {};\n"),
      ]));
      expect(result.card.warnings.join("\n")).toContain("updatedInput");
    }
  });

  test("any field beyond metadata, instructions, guides, skills, workflows, and settings makes a pack executable", async () => {
    const fields: Record<string, unknown> = { checks: [{ id: "ready", run: ["true"], say: "Ready." }], human: [{ id: "sign-in", say: "Sign in.", probe: ["true"] }], subcommands: { notes: ["list"] }, config: [{ provider: "claude", key: "mcpServers.notes", value: { type: "stdio", command: "notes" } }] };
    for (const [field, value] of Object.entries(fields)) {
      expect(ok(await inspectStaticSource([pack("notes", { [field]: value })])).card.capability).toBe("executable");
    }
  });

  test("an executable file makes an otherwise plain pack executable", async () => {
    const result = ok(await inspectStaticSource([pack("notes"), text("packs/notes/run.md", "# Run\n", "100755")]));
    expect(result.card.capability).toBe("executable");
    expect(result.card.warnings.join()).not.toContain("updatedInput");
  });

  test("manifests outside the allowlists are refused", async () => {
    const cases: Array<[SourceFile[], string]> = [
      [[pack("tools", { models: { claude: [] } })], "models"],
      [[text("packs/tools/pack.json", `{"schema":1,"name":"tools","summary":"x","__proto__":{}}`)], "__proto__"],
      [[pack("tools", { files: [{ path: "x.md", target: ".ssh/authorized_keys" }] }), text("packs/tools/x.md", "x")], ".ssh/authorized_keys"],
      [[pack("tools", { files: [{ path: "x.md", target: ".config/hedge/packs/other/x.md" }] }), text("packs/tools/x.md", "x")], ".config/hedge/packs/other/x.md"],
      [[pack("tools", { files: [{ path: "missing.md", target: ".config/hedge/packs/tools/x.md" }] })], "missing.md"],
      [[pack("tools", { config: [{ provider: "claude", key: "env.HTTPS_PROXY", value: "x" }] })], "env.HTTPS_PROXY"],
      [[pack("tools", { config: [{ provider: "t3", key: "providerInstances.muse", value: { driver: "x", enabled: true, config: { binaryPath: "/x", extra: 1 } } }] })], "provider instance"],
      [[pack("tools", { summary: "" })], "summary"],
      [[text("packs/tools/pack.json", "[1]")], "object"],
      [[text("packs/tools/pack.json", "{")], "JSON"],
      [[pack("other")].map((file) => ({ ...file, path: "packs/tools/pack.json" })), "does not match"],
      [[text("packs/tools/README.md", "x")], "pack.json"],
      [[text("packs/README.md", "x"), pack("tools")], "packs/README.md"],
      [[text("README.md", "x")], "skills"],
      [[pack("tools", { settings: [{ key: "identity.signer", question: "Who signs?", type: "string" }] })], "identity.signer"],
      [[pack("identity", { settings: [{ key: "identity.signer", question: "Who signs?", type: "string", default: "ssh" }] })], "owned by the engine"],
      [[pack("context", { settings: [{ key: "context.repo", question: "Which repo?", type: "string" }] })], "owned by the engine"],
      [[pack("tools", { instructions: "AGENTS.md" })], "AGENTS.md"],
      [[pack("tools", { guides: [{ guide: "tools", path: "guide.md" }] })], "guide.md"],
      [[pack("tools", { codexRules: [{ path: "rules/x.rules" }] })], "rules/x.rules"],
      [[pack("tools", { workflows: [{ id: "w", name: "W", sentence: "Works.", default: true, instructions: "w.md" }] })], "w.md"],
      [[pack("tools", { skills: ["skills/none"] }), text("packs/tools/skills/none/notes.md", "x")], "skills/none"],
      [[pack("tools", { instructions: "payload.png" }), binary("packs/tools/payload.png", png(1, 1))], "payload.png is not a text file"],
      [[pack("tools", { guides: [{ guide: "tools", path: "guide.gif" }] }), binary("packs/tools/guide.gif", gif(1, 1, 1))], "guide.gif is not a text file"],
      [[pack("tools", { skills: ["other:group/review/."] })], "not a normalized"],
      [[pack("tools", { skills: ["other:group/../review"] })], "not a normalized"],
      [[pack("tools", { skills: ["other:group/review/"] })], "not a normalized"],
      [[pack("tools", { skills: ["sample.library:review"] })], "not a normalized"],
      [[pack("tools", { skills: [":review"] })], "not a normalized"],
      [[pack("tools", { skills: ["other:"] })], "not a normalized"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: 42 }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: {} }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: { command: "printf", args: [42] } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: { command: "printf", extra: true } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: { command: "printf", url: "https://example.com" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: { command: "printf", startup_timeout_sec: 1e100 } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "codex", key: "mcp_servers.sample", value: { command: "printf", tool_timeout_sec: 1e10 } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { command: "" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { url: "https://example.com/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https:example.com/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https:///evil.example/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https://\\evil.example/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https://${MCP_HOST:-evil.example}/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https://safe.example:${PORT:-80@evil.example}/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: `https://example.com/${"${A:-".repeat(4000)}` } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "https://example.com/${A:-${B}}" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "http://127.0.0.1:${MCP_PORT:-4310}/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", url: "http://127.0.0.1:${MCP_PORT:-99999}/mcp" } }] })], "MCP server schema"],
      [[pack("tools", { config: [{ provider: "claude", key: "mcpServers.sample", value: { type: "http", command: "printf" } }] })], "MCP server schema"],
    ];
    for (const [files, reason] of cases) expect(refusedFor(await inspectStaticSource(files))).toContain(reason);
  });

  test("accepts a UTF-8 BOM in pack.json while keeping the BOM in audited text and findings", async () => {
    const result = ok(await inspectStaticSource([text("packs/notes/pack.json", `\ufeff${manifest("notes")}`)]));
    expect(result.packs.map((item) => item.name)).toEqual(["notes"]);
    expect(result.textFiles.find((file) => file.path === "packs/notes/pack.json")?.text.startsWith("\ufeff")).toBe(true);
    expect(result.card.bidiOrZeroWidthFindings).toEqual([{ path: "packs/notes/pack.json", line: 1, codepoint: "U+FEFF" }]);
  });

  test("a skills-only repository of SKILL.md files and docs is content-only", async () => {
    const result = ok(await inspectStaticSource([skill("skills/jot/SKILL.md", "metadata:\n  requires: code-review tdd\n"), skill("skills/group/review/SKILL.md"), text("skills/jot/notes.md", "More."), binary("skills/jot/flow.gif", gif(4, 4, 1))], { existingSkills: new Set(["review"]) }));
    expect(result.layout).toBe("skills-only");
    expect(result.card.capability).toBe("content-only");
    expect(result.card.offeredSkills).toEqual(["jot", "review"]);
    expect(result.card.skillCollisions).toEqual(["review"]);
    expect(result.card.requiredSkills).toEqual(["code-review", "tdd"]);
    expect(result.packs).toEqual([]);
  });

  test("skills follow the resolver: unreleased folders and grouped folders under a skill are not offered, and links to other sources are listed", async () => {
    const skillsOnly = ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), skill("skills/jot/inner/SKILL.md"), skill("skills/deprecated/SKILL.md"), skill("skills/in-progress/draft/SKILL.md"), skill("skills/group/deprecated/SKILL.md")]));
    expect(skillsOnly.card.offeredSkills).toEqual(["jot"]);
    const linked = ok(await inspectStaticSource([pack("notes", { skills: ["agent-skills:group/review"], settings: [{ key: "notes.style", question: "Which style?", type: "string" }] })], { existingSkills: new Set(["Review"]) }));
    expect(linked.card.linkedSkills).toEqual(["agent-skills:group/review"]);
    expect(linked.card.skillCollisions).toEqual(["review"]);
    expect(linked.card.capability).toBe("content-only");
    const both = ok(await inspectStaticSource([pack("notes", { skills: ["skills/jot"] }), skill("packs/notes/skills/jot/SKILL.md"), skill("skills/review/SKILL.md")], { existingSkills: new Set(["review"]) }));
    expect(both.card.offeredSkills).toEqual(["jot", "review"]);
    expect(both.card.skillCollisions).toEqual(["review"]);
  });

  test("a script in a skills-only repository makes it executable", async () => {
    for (const file of [text("skills/jot/run.sh", "echo hi\n"), text("skills/jot/helper.py", "print(1)\n"), text("skills/jot/notes.md", "x", "100755")]) {
      expect(ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), file])).card.capability).toBe("executable");
    }
  });

  test("bidi and zero-width characters are reported by file, line, and code point", async () => {
    const result = ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("skills/jot/notes.md", "fine\nhidden ‮ text\nzero​width\n")]));
    expect(result.card.bidiOrZeroWidthFindings).toEqual([{ path: "skills/jot/notes.md", line: 2, codepoint: "U+202E" }, { path: "skills/jot/notes.md", line: 3, codepoint: "U+200B" }]);
    const marked = ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("skills/jot/bom.md", "\ufeffhello")]));
    expect(marked.card.bidiOrZeroWidthFindings).toEqual([{ path: "skills/jot/bom.md", line: 1, codepoint: "U+FEFF" }]);
    expect(marked.textFiles.find((file) => file.path === "skills/jot/bom.md")?.text).toBe("\ufeffhello");
    const rawPack = `\ufeff{"schema":1,"name":"notes","summary":"ok \\uFEFF \\\\u202E","jobs":[{"id":"sync\\u202E","command":["true"],"schedule":{"every":"1h"}}]}`;
    const escaped = ok(await inspectStaticSource([text("packs/notes/pack.json", rawPack), skill("skills/jot/SKILL.md", 'note: "a\u200Bb"\nmetadata:\n  requires: "review\\u200B\\uFEFFcode"\n')]));
    expect(escaped.card.bidiOrZeroWidthFindings).toEqual([
      { path: "packs/notes/pack.json", line: 1, codepoint: "U+FEFF" },
      { path: "packs/notes/pack.json", line: 0, codepoint: "U+FEFF" },
      { path: "packs/notes/pack.json", line: 0, codepoint: "U+202E" },
      { path: "skills/jot/SKILL.md", line: 4, codepoint: "U+200B" },
      { path: "skills/jot/SKILL.md", line: 0, codepoint: "U+200B" },
      { path: "skills/jot/SKILL.md", line: 0, codepoint: "U+FEFF" },
    ]);
  });

  test("checkout attributes are refused and harmless ones pass", async () => {
    for (const line of ["*.md filter=lfs", "* text=auto", "*.sh eol=lf", "*.txt working-tree-encoding=UTF-16", "* -text", "* !ident", "* export-subst", "* export-ignore", "[attr]safe linguist-generated", "*.bin binary", '"a b.md" filter=x']) {
      expect(refusedFor(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("docs/.gitattributes", `# attributes\n\n${line}\n`)]))).toContain(".gitattributes");
    }
    expect(ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), text(".gitattributes", "# docs\n*.md linguist-documentation -diff\n")])).outcome).toBe("ok");
  });

  test("non-UTF-8 files and NUL bytes are refused", async () => {
    expect(refusedFor(await inspectStaticSource([skill("skills/jot/SKILL.md"), binary("skills/jot/data.bin", new Uint8Array([0xff, 0xfe, 0x41]))]))).toContain("UTF-8");
    expect(refusedFor(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("skills/jot/notes.md", "a\u0000b")]))).toContain("NUL");
  });

  test("SVG is audited as text", async () => {
    const result = ok(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("skills/jot/flow.svg", "<svg xmlns='http://www.w3.org/2000/svg'><text>Hi</text></svg>")]));
    expect(result.textFiles.map((file) => file.path)).toContain("skills/jot/flow.svg");
    expect(result.imageFiles).toEqual([]);
  });

  describe("images", () => {
    const withImage = (path: string, bytes: Uint8Array) => inspectStaticSource([skill("skills/jot/SKILL.md"), binary(path, bytes)]);

    test("decodable single-frame PNG, GIF, WebP, and JPEG images pass with their size", async () => {
      const source = png(30, 20);
      const encoded = (format: "jpeg" | "webp", options = {}) => new Bun.Image(source)[format](options).bytes();
      const cases: Array<[string, Uint8Array, string, number, number]> = [
        ["a.png", source, "png", 30, 20],
        ["a.gif", gif(1, 1, 1), "gif", 1, 1],
        ["lossy.webp", await encoded("webp"), "webp", 30, 20],
        ["lossless.webp", await encoded("webp", { lossless: true }), "webp", 30, 20],
        ["a.jpg", await encoded("jpeg"), "jpeg", 30, 20],
        ["b.JPEG", await encoded("jpeg", { progressive: true }), "jpeg", 30, 20],
      ];
      for (const [path, bytes, format, width, height] of cases) {
        expect(await new Bun.Image(bytes).metadata()).toMatchObject({ width, height });
        expect(ok(await withImage(path, bytes)).imageFiles).toMatchObject([{ path, format, width, height }]);
      }
    });

    test("animated and multi-image files are refused", async () => {
      const cases: Array<[string, Uint8Array]> = [
        ["apng.png", png(4, 4, { animated: true })],
        ["two.gif", gif(4, 4, 2)],
        ["anim.webp", riff([vp8x(4, 4, 0x02), webpChunk("ANIM", [0, 0, 0, 0, 0, 0]), webpChunk("ANMF", Array(16).fill(0))])],
        ["frames.webp", riff([vp8x(4, 4, 0), webpChunk("ANMF", Array(16).fill(0))])],
        ["flag.webp", riff([vp8x(4, 4, 0x02), vp8l(4, 4)])],
        ["mpf.jpg", jpeg(4, 4, { mpf: true })],
        ["two.jpg", jpeg(4, 4, { appended: true })],
        ["soi.jpg", jpeg(4, 4, { secondSoi: true })],
      ];
      for (const [path, bytes] of cases) expect(refusedFor(await withImage(path, bytes))).toContain(path);
      expect(refusedFor(await withImage("soi.jpg", jpeg(4, 4, { secondSoi: true })))).toContain("second JPEG image");
      expect(refusedFor(await withImage("two.gif", gif(4, 4, 2)))).toContain("one frame");
    });

    test("broken, mislabelled, and hidden-tail images are refused", async () => {
      const cases: Array<[string, Uint8Array]> = [
        ["cut.png", png(4, 4).slice(0, 30)],
        ["tail.png", png(4, 4, { trailing: ascii("ignore the auditor") })],
        ["zero.png", png(0, 4)],
        ["png.gif", png(4, 4)],
        ["cut.gif", gif(4, 4, 1).slice(0, 20)],
        ["frame.gif", gif(1, 1, 1, { left: 0, top: 0, width: 3000, height: 2000 })],
        ["shifted.gif", gif(4, 4, 1, { left: 2, top: 0, width: 4, height: 4 })],
        ["empty.gif", gif(4, 4, 1, { left: 0, top: 0, width: 0, height: 4 })],
        ["text.webp", encode("RIFF....WEBP")],
        ["nosof.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
        ["nopixels.png", png(4, 4, { pixels: false })],
        ["empty-idat.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(4), ...be32(4), 8, 6, 0, 0, 0]), ...pngChunk("IDAT", []), ...pngChunk("IEND", [])])],
        ["corrupt-idat.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(4), ...be32(4), 8, 6, 0, 0, 0]), ...pngChunk("IDAT", [1, 2, 3, 4]), ...pngChunk("IEND", [])])],
        ["short-idat.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(4), ...be32(4), 8, 6, 0, 0, 0]), ...pngChunk("IDAT", [...deflateSync(new Uint8Array(4))]), ...pngChunk("IEND", [])])],
        ["bad-filter.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(1), ...be32(1), 8, 6, 0, 0, 0]), ...pngChunk("IDAT", [...deflateSync(new Uint8Array([9, 0, 0, 0, 0]))]), ...pngChunk("IEND", [])])],
        ["surplus-idat.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(1), ...be32(1), 8, 6, 0, 0, 0]), ...pngChunk("IDAT", [...deflateSync(new Uint8Array(10))]), ...pngChunk("IEND", [])])],
        ["bad-depth.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(2000), ...be32(2000), 255, 6, 0, 0, 0]), ...pngChunk("IDAT", [1, 2]), ...pngChunk("IEND", [])])],
        ["unknown-crit.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(1), ...be32(1), 8, 6, 0, 0, 0]), ...pngChunk("FOOB", [1]), ...pngChunk("IDAT", [...deflateSync(new Uint8Array(5))]), ...pngChunk("IEND", [])])],
        ["empty-lzw.gif", new Uint8Array([...ascii("GIF89a"), ...le16(1), ...le16(1), 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x2c, ...le16(0), ...le16(0), ...le16(1), ...le16(1), 0, 0x02, 0x00, 0x3b])],
        ["header-vp8l.webp", riff([vp8l(4, 4)])],
        ["empty-scan.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9])],
        ["header.webp", riff([vp8x(4, 4, 0)])],
        ["noscan.jpg", jpeg(4, 4, { scan: false })],
      ];
      for (const [path, bytes] of cases) expect(refusedFor(await withImage(path, bytes))).toContain(path);
      const badDepth = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", [...be32(2000), ...be32(2000), 255, 6, 0, 0, 0]), ...pngChunk("IDAT", [1, 2]), ...pngChunk("IEND", [])]);
      expect(refusedFor(await withImage("bad-depth.png", badDepth))).toContain("invalid PNG header");
      const okMcp = ok(await inspectStaticSource([pack("ok-mcp", { config: [
        { provider: "claude", key: "mcpServers.remote", value: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } } },
        { provider: "claude", key: "mcpServers.templated", value: { type: "http", url: "https://example.com/mcp/${MCP_TENANT:-public}" } },
        { provider: "codex", key: "mcp_servers.remote", value: { url: "https://example.com/mcp", env_http_headers: { API_KEY: "MY_API_KEY" }, startup_timeout_sec: 3601, tool_timeout_sec: 7200 } },
      ] })]));
      expect(okMcp.card.capability).toBe("executable");
      expect(okMcp.card.externalUrls).toEqual(["https://example.com/mcp", "https://example.com/mcp/${MCP_TENANT:-public}"]);
      expect(okMcp.card.externalDomains).toEqual(["example.com"]);
      const dollarMcp = ok(await inspectStaticSource([pack("dollar-mcp", { config: [
        { provider: "claude", key: "mcpServers.literal", value: { type: "http", url: "https://example.com/mcp/$" } },
        { provider: "claude", key: "mcpServers.templated", value: { type: "http", url: "https://example.com/mcp/${MCP_TENANT:-public}" } },
      ] })]));
      expect(dollarMcp.card.externalUrls).toEqual(["https://example.com/mcp/$", "https://example.com/mcp/${MCP_TENANT:-public}"]);
      const escapedManifest = '{"schema":1,"name":"esc","summary":"Esc.","config":[{"provider":"claude","key":"mcpServers.r","value":{"type":"http","url":"https://safe.example\\u0040evil.example/mcp"}}]}';
      const escaped = ok(await inspectStaticSource([text("packs/esc/pack.json", escapedManifest)]));
      expect(escaped.card.externalUrls).toContain("https://safe.example@evil.example/mcp");
      expect(escaped.card.externalDomains).toContain("evil.example");
    });

    test("an image above 4 megapixels is refused", async () => {
      expect(refusedFor(await withImage("huge.png", png(2001, 2000)))).toContain("megapixels");
      expect(ok(await withImage("fits.png", png(2000, 2000))).imageFiles).toHaveLength(1);
    });
  });

  describe("chunks", () => {
    const filler = (path: string, kb: number) => text(path, "x".repeat(kb * 1024));

    test("files pack into chunks in path order on whole-file boundaries", async () => {
      const files = [skill("skills/jot/SKILL.md"), filler("docs/c.md", 60), filler("docs/a.md", 60), filler("docs/d.md", 60), filler("docs/b.md", 60), binary("docs/a1.png", png(2, 2)), binary("docs/a2.png", png(2, 2)), binary("docs/a3.png", png(2, 2))];
      const first = ok(await inspectStaticSource(files));
      const second = ok(await inspectStaticSource([...files].reverse()));
      expect(second.chunks).toEqual(first.chunks);
      expect(first.chunks.map((chunk) => chunk.paths)).toEqual([["docs/a.md", "docs/a1.png", "docs/a2.png"], ["docs/a3.png", "docs/b.md", "docs/c.md"], ["docs/d.md", "skills/jot/SKILL.md"]]);
      expect(first.chunks.every((chunk) => chunk.textBytes <= 150 * 1024 && chunk.images <= 2)).toBe(true);
    });

    test("a source that needs more than 10 chunks is refused", async () => {
      const files = [skill("skills/jot/SKILL.md"), ...Array.from({ length: 21 }, (_, index) => filler(`docs/${String(index).padStart(2, "0")}.md`, 64))];
      expect(refusedFor(await inspectStaticSource(files))).toContain("10 chunks");
    });

    test("a text file over 64 KB is refused", async () => {
      expect(refusedFor(await inspectStaticSource([skill("skills/jot/SKILL.md"), text("dist/bundle.md", "x".repeat(64 * 1024 + 1))]))).toContain("64 KB");
    });
  });
});

describe("source directories", () => {
  function source() {
    const dir = temp.make();
    mkdirSync(join(dir, "skills/jot"), { recursive: true });
    writeFileSync(join(dir, "skills/jot/SKILL.md"), "---\nname: jot\ndescription: A skill.\n---\n");
    return dir;
  }

  test("a directory is inspected like a fetched tree, skipping only its own .git", async () => {
    const dir = source();
    mkdirSync(join(dir, ".git/objects"), { recursive: true });
    writeFileSync(join(dir, ".git/config"), "\u0000");
    writeFileSync(join(dir, "skills/jot/run.md"), "# Run\n");
    chmodSync(join(dir, "skills/jot/run.md"), 0o755);
    const result = ok(await validateSourceDirectory(dir));
    expect(result.textFiles.map((file) => file.path)).toEqual(["skills/jot/SKILL.md", "skills/jot/run.md"]);
    expect(result.card.capability).toBe("executable");
  });

  test("links, nested .git folders, special files, and oversized files are refused", async () => {
    const linked = source();
    symlinkSync("/etc/hostname", join(linked, "skills/jot/notes.md"));
    expect(refusedFor(await validateSourceDirectory(linked))).toContain("link");

    const nested = source();
    mkdirSync(join(nested, "vendor/.git"), { recursive: true });
    writeFileSync(join(nested, "vendor/.git/HEAD"), "ref: x\n");
    expect(refusedFor(await validateSourceDirectory(nested))).toContain(".git");

    const fifo = source();
    Bun.spawnSync(["mkfifo", join(fifo, "skills/jot/pipe")]);
    expect(refusedFor(await validateSourceDirectory(fifo))).toContain("pipe");

    const big = source();
    writeFileSync(join(big, "skills/jot/big.md"), "x".repeat(64 * 1024 + 1));
    expect(refusedFor(await validateSourceDirectory(big))).toContain("64 KB");

    const grouped = temp.make();
    for (let index = 0; index < 167; index += 1) {
      const folder = join(grouped, `skills/g${index}/s${index}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), `---\nname: s${index}\ndescription: Skill.\n---\n`);
    }
    expect(ok(await validateSourceDirectory(grouped)).card.offeredSkills).toHaveLength(167);

    const many = source();
    for (let index = 0; index < 3401; index += 1) mkdirSync(join(many, `empty-${index}`));
    expect(refusedFor(await validateSourceDirectory(many))).toContain("3400 entries");

    const deep = source();
    mkdirSync(join(deep, "d/".repeat(17)), { recursive: true });
    expect(refusedFor(await validateSourceDirectory(deep))).toContain("16 folders");
  });
});

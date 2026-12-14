import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceCommand, type SourceIo } from "../commands/source.ts";
import { configEntryProblem, parseManifest } from "./manifest.ts";
import {
  allowedThirdPartyManifestFields,
  inspectStaticSource,
  isAllowedThirdPartyConfigKey,
  isAllowedThirdPartyTarget,
  validateSourceDirectory,
  type SourceFile,
  type StaticInspection,
} from "./source-policy.ts";
import type { PackManifest } from "./types.ts";

type Schema = Record<string, unknown> | boolean;
type Manifest = Record<string, unknown>;

const root = join(import.meta.dir, "../..");
const schemaPath = join(root, "docs/pack.schema.json");
const starterDir = join(root, "examples/starter-pack");
const starterManifestPath = join(starterDir, "packs/starter/pack.json");
const internalFields = ["models", "handlers", "aliases", "settingPrefixes", "profileOrg", "audience", "onSite", "served", "$schema"];

const schema = (await Bun.file(schemaPath).json()) as Record<string, unknown>;
const starterManifest = (await Bun.file(starterManifestPath).json()) as Manifest;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const kindOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
const fitsType = (type: unknown, value: unknown) => type === kindOf(value) || (type === "number" && typeof value === "number");
const isSchema = (value: unknown): value is Schema => typeof value === "boolean" || isRecord(value);
const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const isSchemaList = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(isSchema);
const isSchemaMap = (value: unknown) => isRecord(value) && Object.values(value).every(isSchema);
const typeNames = ["null", "boolean", "object", "array", "number", "string", "integer"];
const isTypeName = (value: unknown) => typeNames.includes(value as string);
const compiles = (value: unknown) => {
  if (typeof value !== "string") return false;
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
};

const isUniqueList = (items: unknown[]) => new Set(items).size === items.length;
const keywordChecks: Record<string, (value: unknown) => boolean> = {
  $schema: (value) => typeof value === "string",
  $id: (value) => typeof value === "string",
  $defs: isSchemaMap,
  title: (value) => typeof value === "string",
  description: (value) => typeof value === "string",
  $ref: (value) => typeof value === "string" && value.startsWith("#/"),
  type: (value) => isTypeName(value) || (Array.isArray(value) && value.length > 0 && value.every(isTypeName) && isUniqueList(value)),
  const: () => true,
  enum: (value) => Array.isArray(value) && value.length > 0,
  pattern: compiles,
  minLength: isCount,
  maxLength: isCount,
  minItems: isCount,
  items: isSchema,
  properties: isSchemaMap,
  required: (value) => Array.isArray(value) && value.every((key) => typeof key === "string") && isUniqueList(value),
  additionalProperties: isSchema,
  propertyNames: isSchema,
  allOf: isSchemaList,
  anyOf: isSchemaList,
  oneOf: isSchemaList,
  not: isSchema,
  if: isSchema,
  then: isSchema,
  else: isSchema,
  maximum: (value) => typeof value === "number",
  exclusiveMinimum: (value) => typeof value === "number",
};

function keywordProblems(node: Record<string, unknown>) {
  return Object.entries(node).flatMap(([keyword, value]) => {
    if (!Object.hasOwn(keywordChecks, keyword)) return [`the test validator does not check ${keyword}`];
    return keywordChecks[keyword](value) ? [] : [`${keyword} has the malformed value ${JSON.stringify(value)}`];
  });
}

function resolveRef(ref: string): Schema {
  const found = ref.slice(2).split("/").reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), schema);
  if (!isSchema(found)) throw new Error(`${ref} names no schema`);
  return found;
}

function schemaErrors(node: Schema, value: unknown, at = "$"): string[] {
  if (node === true) return [];
  if (node === false) return [`${at}: the schema false allows no value`];
  if (!isRecord(node)) throw new Error(`${at}: ${JSON.stringify(node)} is not a schema`);
  const problems = keywordProblems(node);
  if (problems.length) throw new Error(`${at}: ${problems.join("; ")}`);
  const found: string[] = [];
  const fail = (message: string) => found.push(`${at}: ${message}`);
  const inner = (child: unknown, item: unknown, where = at) => schemaErrors(child as Schema, item, where);
  const passes = (child: unknown) => inner(child, value).length === 0;
  if (typeof node.$ref === "string") found.push(...inner(resolveRef(node.$ref), value));
  if (node.type !== undefined && ![node.type].flat().some((type) => fitsType(type, value))) fail(`is ${kindOf(value)}, not ${String(node.type)}`);
  if ("const" in node && !Bun.deepEquals(value, node.const)) fail(`is not ${JSON.stringify(node.const)}`);
  if (Array.isArray(node.enum) && !node.enum.some((option) => Bun.deepEquals(option, value))) fail(`is not one of ${JSON.stringify(node.enum)}`);
  if (typeof value === "string") {
    if (typeof node.pattern === "string" && !new RegExp(node.pattern, "u").test(value)) fail(`${JSON.stringify(value)} does not match ${node.pattern}`);
    if (typeof node.minLength === "number" && [...value].length < node.minLength) fail(`is shorter than ${node.minLength}`);
    if (typeof node.maxLength === "number" && [...value].length > node.maxLength) fail(`is longer than ${node.maxLength}`);
  }
  if (typeof value === "number") {
    if (typeof node.maximum === "number" && value > node.maximum) fail(`is over ${node.maximum}`);
    if (typeof node.exclusiveMinimum === "number" && value <= node.exclusiveMinimum) fail(`is not over ${node.exclusiveMinimum}`);
  }
  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) fail(`has fewer than ${node.minItems} items`);
    if (node.items !== undefined) value.forEach((item, index) => found.push(...inner(node.items, item, `${at}[${index}]`)));
  }
  if (isRecord(value)) {
    const properties = isRecord(node.properties) ? node.properties : {};
    for (const key of (node.required as string[] | undefined) ?? []) if (!Object.hasOwn(value, key)) fail(`needs ${key}`);
    for (const [key, item] of Object.entries(value)) {
      const where = `${at}.${key}`;
      if (node.propertyNames !== undefined) found.push(...inner(node.propertyNames, key, `${where} (name)`));
      if (Object.hasOwn(properties, key)) found.push(...inner(properties[key], item, where));
      else if (node.additionalProperties !== undefined) found.push(...inner(node.additionalProperties, item, where));
    }
  }
  for (const child of (node.allOf as unknown[] | undefined) ?? []) found.push(...inner(child, value));
  if (Array.isArray(node.anyOf) && !node.anyOf.some(passes)) fail("matches none of anyOf");
  if (Array.isArray(node.oneOf) && node.oneOf.filter(passes).length !== 1) fail("does not match exactly one of oneOf");
  if (node.not !== undefined && passes(node.not)) fail("matches not");
  if (node.if !== undefined) {
    const branch = passes(node.if) ? node.then : node.else;
    if (branch !== undefined) found.push(...inner(branch, value));
  }
  return found;
}

const manifestErrors = (manifest: unknown) => schemaErrors(schema, manifest);
const defErrors = (name: string, value: unknown) => schemaErrors({ $ref: `#/$defs/${name}` }, value);

function walkSchemas(node: unknown, visit: (node: Record<string, unknown>, at: string) => void, at = "$") {
  if (Array.isArray(node)) return node.forEach((item, index) => walkSchemas(item, visit, `${at}[${index}]`));
  if (!isRecord(node)) return;
  visit(node, at);
  for (const [key, child] of Object.entries(node)) {
    if (key === "enum" || key === "const") continue;
    if (key === "properties" || key === "$defs") for (const [name, sub] of Object.entries(child as Record<string, unknown>)) walkSchemas(sub, visit, `${at}.${key}.${name}`);
    else walkSchemas(child, visit, `${at}.${key}`);
  }
}

const encode = (text: string) => new TextEncoder().encode(text);
const sourceFile = (path: string, text: string): SourceFile => ({ path, mode: "100644", bytes: encode(text) });

const richFiles: Record<string, string> = {
  "AGENTS.md": "# Demo\n",
  "guides/coding.md": "Keep functions small.\n",
  "skills/demo-skill/SKILL.md": "---\nname: demo-skill\ndescription: A demo skill.\n---\n\n# Demo skill\n",
  "workflows/review.md": "Review each change.\n",
  "rules/demo.rules": "prefix_rule(pattern = [\"demo\"], decision = \"allow\")\n",
  "hooks/guard.ts": "export {};\n",
  "bin/tool.sh": "echo demo\n",
  "upstreams/demo.json": "{}\n",
  "notes/readme.md": "Notes.\n",
};

const scope = { on: ["linux"], roles: ["devbox", "solo"], plans: ["claude", "both"] };

const richManifest = (): Manifest => ({
  schema: 1,
  name: "demo",
  title: "Demo",
  summary: "A pack that uses every allowed field.",
  day: "It reviews each change.",
  cost: "Model use only.",
  risk: "It runs commands on your machines.",
  requires: ["base"],
  instructions: "AGENTS.md",
  guides: [{ guide: "coding-standards", path: "guides/coding.md", section: "Demo" }],
  skills: ["skills/demo-skill", "other-source:skills/shared"],
  config: [
    { provider: "claude", key: "mcpServers.demo", value: { type: "stdio", command: "bun", args: ["run", "server.ts"], env: { DEMO_TOKEN: "placeholder" }, cwd: "~/demo" }, workflow: "review", ...scope },
    { provider: "claude", key: "mcpServers.demo-remote", value: { type: "http", url: "https://mcp.example.com/${DEMO_PATH:-mcp}", headers: { "X-Demo": "1" } }, after: "healthy" },
    { provider: "codex", key: "mcp_servers.demo", value: { url: "https://mcp.example.com/mcp", env_http_headers: { "X-Key": "DEMO_KEY" }, bearer_token_env_var: "DEMO_TOKEN", startup_timeout_sec: 10, enabled_tools: ["search"] }, plans: ["codex", "both"] },
    { provider: "codex", key: "mcp_servers.demo_local", value: { command: "demo-mcp", args: ["serve"], env_vars: ["DEMO_KEY"], enabled: true, required: false, tool_timeout_sec: 30 } },
    { provider: "t3", key: "providerInstances.demo", value: { driver: "demo", enabled: true, config: { binaryPath: "~/.local/bin/demo" } }, after: "sign-in" },
  ],
  settings: [
    { key: "demo.name", question: "Which name?", type: "string", default: "demo", ask: "setup", defaultByTimeZone: { "Europe/": "eu" } },
    { key: "demo.count", question: "How many?", type: "number", default: 3, ask: "never", optional: true },
    { key: "demo.on", question: "Turn it on?", type: "boolean", default: false, secret: false },
    { key: "demo.mode", question: "Which mode?", type: "choice", choices: [{ value: "fast", label: "Fast" }, { value: 2, label: "Two" }], default: "fast" },
    { key: "demo.repos", question: "Which repositories?", type: "entries", fields: [{ key: "repo", question: "Which repository?", unique: true }, { key: "branch", question: "Which branch?", optional: true, fallback: "demo.name" }], default: [{ repo: "your-org/app" }] },
    { key: "demo.notes", question: "Where do notes go?", type: "string", fromContext: { value: "{repo}/notes", unlessSet: "demo.name" } },
  ],
  workflows: [
    { id: "review", name: "Review", sentence: "It reviews each change.", default: true, needs: ["gh", "devbox", "always-on devbox", "hub", "coder"], settings: ["demo.name"], offUntilSet: ["demo.name"], instructions: "workflows/review.md", risk: "It reads your code." },
    { id: "quiet", name: "Quiet", sentence: "It stays quiet.", default: false, yields: ["review"], requires: [] },
  ],
  jobs: [
    { id: "sync", command: ["bun", "run", "sync"], schedule: { every: "1h", at: "00:17" }, runner: "os", workflow: "review", oncePerHedge: true, besideHub: true },
    { id: "watch", command: ["demo", "watch"], schedule: { every: "always" }, notOnHub: true },
    { id: "digest", command: [], schedule: { every: "1d", at: "08:00" }, runner: "t3", task: { prompt: "Write the digest.", projectSetting: "demo.name", modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "approval-required" }, after: "sign-in" },
  ],
  human: [{ id: "sign-in", say: "Sign in to Demo.", command: "demo login", probe: ["demo", "whoami"], interactive: true, repair: ["demo", "repair"], undo: "Run demo logout.", left: ["demo", "whoami"] }],
  steps: [{ id: "install", run: ["demo", "install"], check: ["demo", "check"], undo: ["demo", "uninstall"], left: ["demo", "left"], after: "sign-in", ...scope }],
  checks: [{ id: "healthy", run: ["demo", "health"], say: "Demo is down.", todo: "Run demo restart.", whenServed: "mcp-gateway/gateway", unless: ["other-workflow"] }],
  files: [
    { path: "notes", target: ".config/hedge/packs/demo/notes" },
    { path: "bin/tool.sh", target: ".local/share/hedge/packs/demo/bin/tool.sh" },
    { path: "hooks/guard.ts", target: ".config/hedge/hooks/PreToolUse/demo-guard.ts" },
    { path: "upstreams/demo.json", target: ".config/hedge/mcp-gateway/upstreams/demo.json" },
  ],
  codexRules: [{ path: "rules/demo.rules", plans: ["codex", "both"] }],
  t3ProjectScripts: [{ id: "set-up-worktree", name: "Set up", command: "bun install", projects: ["~/dev/*", "/srv/app"], projectSetting: "demo.name" }],
  subcommands: { demo: ["start", "stop"] },
});

const richSource = (manifest: unknown) => [
  sourceFile("packs/demo/pack.json", JSON.stringify(manifest)),
  ...Object.entries(richFiles).map(([path, text]) => sourceFile(`packs/demo/${path}`, text)),
];

const gate = (manifest: unknown) => inspectStaticSource(richSource(manifest));

function refusals(result: StaticInspection) {
  return result.outcome === "refused" ? result.reasons : [];
}

function parses(manifest: unknown) {
  try {
    parseManifest(manifest, "pack.json");
    return true;
  } catch {
    return false;
  }
}

const quietIo = (lines: string[]): SourceIo => ({
  print: (line) => void lines.push(line),
  fail: (line) => void lines.push(line),
  out: () => undefined,
  stdin: () => new Response("").body!,
  home: "/nonexistent-home",
  isHub: async () => false,
});

describe("docs/pack.schema.json", () => {
  test("is a draft 2020-12 schema with a stable id", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe("https://raw.githubusercontent.com/PostHog/hedge/main/docs/pack.schema.json");
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
  });

  test("lists exactly the fields the source gate allows", () => {
    const listed = Object.keys(schema.properties as Record<string, unknown>).sort();
    expect(listed).toEqual([...allowedThirdPartyManifestFields].sort());
    for (const field of internalFields) expect(listed).not.toContain(field);
  });

  test("closes every object it describes with additionalProperties false or a value schema", () => {
    const open: string[] = [];
    walkSchemas(schema, (node, at) => {
      if (node.type === "object" && node.additionalProperties !== false && !isRecord(node.additionalProperties)) open.push(at);
    });
    expect(open).toEqual([]);
  });

  test("uses only keywords the test validator checks, each with a well-formed value", () => {
    expect(() => walkSchemas(schema, (node) => schemaErrors(node, undefined))).not.toThrow();
  });

  test("gives every field a description without em dashes", () => {
    const bare = Object.entries(schema.properties as Record<string, Record<string, unknown>>).filter(([, field]) => typeof field.description !== "string").map(([name]) => name);
    expect(bare).toEqual([]);
    expect(JSON.stringify(schema)).not.toContain(String.fromCodePoint(0x2014));
  });
});

describe("the starter pack", () => {
  test("passes the schema and parseManifest", () => {
    expect(manifestErrors(starterManifest)).toEqual([]);
    expect(parseManifest(starterManifest, starterManifestPath).name).toBe("starter");
  });

  test("passes the source gate as content-only", async () => {
    const result = await validateSourceDirectory(starterDir);
    if (result.outcome !== "ok") throw new Error(result.reasons.join("\n"));
    expect(result.card.capability).toBe("content-only");
    expect(result.layout).toBe("pack");
    expect(result.card.offeredSkills).toEqual(["standup-notes"]);
  });

  test("passes hedge source validate", async () => {
    const lines: string[] = [];
    const load = () => Promise.reject(new Error("validate loads no profile"));
    expect(await sourceCommand(["validate", "--json", starterDir], quietIo(lines), load)).toBe(0);
    const printed = JSON.parse(lines.join("\n")) as { outcome: string; layout: string; card: { capability: string } };
    expect(printed).toMatchObject({ outcome: "ok", layout: "pack", card: { capability: "content-only" } });
  });

  test("and the author guide hold no em dash", async () => {
    const texts = await Promise.all(["docs/packs.md", "examples/starter-pack/README.md", "examples/starter-pack/packs/starter/AGENTS.md", "examples/starter-pack/packs/starter/skills/standup-notes/SKILL.md"].map((path) => Bun.file(join(root, path)).text()));
    for (const text of texts) expect(text).not.toContain(String.fromCodePoint(0x2014));
  });

  test("names no skill that an engine pack ships", () => {
    const engineSkills = readdirSync(join(root, "packs"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, "packs", entry.name, "skills"))
      .filter((dir) => existsSync(dir))
      .flatMap((dir) => readdirSync(dir, { withFileTypes: true }).filter((skill) => skill.isDirectory()).map((skill) => skill.name));
    expect(engineSkills).not.toContain("standup-notes");
  });
});

describe("a manifest with every allowed field", () => {
  test("passes the schema, parseManifest, and the source gate", async () => {
    const manifest = richManifest();
    expect(manifestErrors(manifest)).toEqual([]);
    expect(parseManifest(manifest, "pack.json").name).toBe("demo");
    const result = await gate(manifest);
    expect(refusals(result)).toEqual([]);
    expect(result.outcome === "ok" && result.card.capability).toBe("executable");
    expect(Object.keys(manifest).sort()).toEqual([...allowedThirdPartyManifestFields].sort());
  });

  test("uses only config keys and file targets the source policy allows", () => {
    const manifest = richManifest() as unknown as PackManifest;
    for (const entry of manifest.config ?? []) expect(isAllowedThirdPartyConfigKey(entry.provider, entry.key)).toBe(true);
    for (const file of manifest.files ?? []) expect(isAllowedThirdPartyTarget("demo", file.target)).toBe(true);
  });
});

const invalidManifests: Array<[string, (manifest: Manifest) => void]> = [
  ["a codex key spelled mcpServers", (manifest) => ((manifest.config as Manifest[])[2]!.key = "mcpServers.demo")],
  ["a claude key spelled mcp_servers", (manifest) => ((manifest.config as Manifest[])[0]!.key = "mcp_servers.demo")],
  ["claude disableAllHooks", (manifest) => (manifest.config = [{ provider: "claude", key: "disableAllHooks", value: true }])],
  ["claude env.HTTPS_PROXY", (manifest) => (manifest.config = [{ provider: "claude", key: "env.HTTPS_PROXY", value: "http://proxy" }])],
  ["codex model_provider", (manifest) => (manifest.config = [{ provider: "codex", key: "model_provider", value: "other" }])],
  ["a T3 instance named claude", (manifest) => ((manifest.config as Manifest[])[4]!.key = "providerInstances.claude")],
  ["a T3 instance key with a dot in its id", (manifest) => ((manifest.config as Manifest[])[4]!.key = "providerInstances.demo.extra")],
  ["a T3 instance with an extra field", (manifest) => ((manifest.config as Manifest[])[4]!.value = { driver: "demo", enabled: true, apiKey: "placeholder" })],
  ["a claude server with both command and url", (manifest) => ((manifest.config as Manifest[])[0]!.value = { command: "bun", url: "https://mcp.example.com" })],
  ["a files target in .ssh", (manifest) => ((manifest.files as Manifest[])[0]!.target = ".ssh/authorized_keys")],
  ["a files target in the engine folder", (manifest) => ((manifest.files as Manifest[])[1]!.target = ".local/share/hedge/engine/tool.sh")],
  ["a hook file outside an event folder", (manifest) => ((manifest.files as Manifest[])[2]!.target = ".config/hedge/hooks/run.ts")],
  ["schema 2", (manifest) => (manifest.schema = 2)],
  ["a pack name with capitals", (manifest) => (manifest.name = "Demo")],
  ["the reserved name profile", (manifest) => (manifest.name = "profile")],
  ["no summary", (manifest) => delete manifest.summary],
  ["an unknown top-level field", (manifest) => (manifest.homepage = "https://example.com")],
  ["a $schema field", (manifest) => (manifest.$schema = "https://raw.githubusercontent.com/PostHog/hedge/main/docs/pack.schema.json")],
  ...internalFields.filter((field) => field !== "$schema").map((field): [string, (manifest: Manifest) => void] => [`the internal field ${field}`, (manifest) => (manifest[field] = field === "onSite" ? false : [])]),
  ["a choice setting without choices", (manifest) => delete (manifest.settings as Manifest[])[3]!.choices],
  ["a default that does not fit its type", (manifest) => ((manifest.settings as Manifest[])[1]!.default = "three")],
  ["a job that runs always on t3", (manifest) => ((manifest.jobs as Manifest[])[1]!.runner = "t3")],
  ["a t3 job without a task", (manifest) => delete (manifest.jobs as Manifest[])[2]!.task],
  ["a schedule time that is not HH:MM", (manifest) => ((manifest.jobs as Manifest[])[0]!.schedule = { every: "1h", at: "7am" })],
  ["a weekly job on the machine", (manifest) => ((manifest.jobs as Manifest[])[0]!.schedule = { every: "1w", weekday: "monday" })],
  ["a weekly job without a weekday", (manifest) => ((manifest.jobs as Manifest[])[2]!.schedule = { every: "1w", at: "08:00" })],
  ["a weekday on a daily job", (manifest) => ((manifest.jobs as Manifest[])[2]!.schedule = { every: "1d", at: "08:00", weekday: "monday" })],
  ["a step undo without a check", (manifest) => delete (manifest.steps as Manifest[])[0]!.check],
  ["an interactive human step without a command", (manifest) => delete (manifest.human as Manifest[])[0]!.command],
  ["a T3 project script on a relative path", (manifest) => ((manifest.t3ProjectScripts as Manifest[])[0]!.projects = ["dev/app"])],
  ["an upper-case subcommand word", (manifest) => (manifest.subcommands = { demo: ["Start"] })],
];

describe("an invalid manifest", () => {
  for (const [name, change] of invalidManifests) {
    test(`with ${name} fails the schema and the source gate`, async () => {
      const manifest = richManifest();
      change(manifest);
      expect(manifestErrors(manifest)).not.toEqual([]);
      expect(refusals(await gate(manifest))).not.toEqual([]);
    });
  }

  test("that parseManifest refuses on its own also fails the schema", () => {
    const refusedByParser = invalidManifests.filter(([, change]) => {
      const manifest = richManifest();
      change(manifest);
      return !parses(manifest);
    });
    expect(refusedByParser.length).toBeGreaterThan(10);
    for (const [, change] of refusedByParser) {
      const manifest = richManifest();
      change(manifest);
      expect(manifestErrors(manifest)).not.toEqual([]);
    }
  });
});

const targets: Array<[string, boolean]> = [
  [".config/hedge/packs/demo/notes.md", true],
  [".config/hedge/packs/demo/with space.md", true],
  [".local/share/hedge/packs/demo/bin/tool.sh", true],
  [".config/hedge/hooks/PreToolUse/demo.ts", true],
  [".config/hedge/hooks/Stop/demo/run.ts", true],
  [".config/hedge/mcp-gateway/upstreams/demo.json", true],
  [".config/hedge/packs/demo", false],
  [".config/hedge/packs/demo/", false],
  [".config/hedge/packs/demo/a//b", false],
  [".config/hedge/packs/demo/../x", false],
  [".config/hedge/packs/demo/./x", false],
  [".config/hedge/packs/demo/.git/config", false],
  [".config/hedge/packs/demo/.GIT/config", false],
  [".config/hedge/packs/demo/a\\b", false],
  [".config/hedge/packs/demo/two  spaces", false],
  [".config/hedge/packs/demo/tab\tname", false],
  [`.config/hedge/packs/demo/${"a".repeat(240)}`, false],
  [".config/hedge/hooks/run.ts", false],
  [".config/hedge/hooks/Pre-Tool/demo.ts", false],
  [".config/hedge/hooks/PreToolUse", false],
  [".config/hedge/mcp-gateway/upstreams", false],
  [".config/hedge/secrets/demo", false],
  [".local/share/hedge/engine/demo", false],
  [".ssh/authorized_keys", false],
  [".bashrc", false],
  ["/etc/passwd", false],
  [".config/hedge/hooks/1Stop/demo.ts", false],
  ...[".config/hedge/packs/demo", ".local/share/hedge/packs/demo", ".config/hedge/hooks/Stop", ".config/hedge/mcp-gateway/upstreams"].flatMap((base): Array<[string, boolean]> => {
    const atDepth = (folders: number) => `${base}/${"d/".repeat(folders - base.split("/").length)}f`;
    return [[atDepth(16), true], [atDepth(17), false]];
  }),
];

describe("files[].target", () => {
  for (const [target, allowed] of targets) {
    test(`${JSON.stringify(target)} is ${allowed ? "allowed" : "refused"} by the schema and the source policy`, () => {
      expect(isAllowedThirdPartyTarget("demo", target)).toBe(allowed);
      expect(defErrors("file", { path: "notes", target }).length === 0).toBe(allowed);
    });
  }
});

const serverValues: Record<string, unknown> = {
  claude: { command: "demo-mcp" },
  codex: { command: "demo-mcp" },
  t3: { driver: "demo", enabled: true },
};

const configKeys: Array<[string, string, boolean]> = [
  ["claude", "mcpServers.demo", true],
  ["claude", "mcpServers.Demo_2-x", true],
  ["codex", "mcp_servers.demo", true],
  ["t3", "providerInstances.demo", true],
  ["codex", "mcpServers.demo", false],
  ["claude", "mcp_servers.demo", false],
  ["claude", "mcpServers", false],
  ["claude", "mcpServers.", false],
  ["claude", "mcpServers.a.b", false],
  ["claude", "mcpServers.1demo", false],
  ["claude", "mcpServers.constructor", false],
  ["claude", "mcpServers.__proto__", false],
  ["claude", `mcpServers.a${"b".repeat(64)}`, false],
  ["claude", "disableAllHooks", false],
  ["claude", "apiKeyHelper", false],
  ["claude", "hooks.PreToolUse", false],
  ["claude", "permissions.defaultMode", false],
  ["codex", "model_providers.demo", false],
  ["codex", "sandbox_mode", false],
  ["t3", "providerInstances", false],
  ["t3", "providerInstances.claudeAgent", false],
  ["t3", "providerInstances.codex", false],
  ["t3", "defaultModelSelection", false],
];

describe("config keys", () => {
  for (const [provider, key, allowed] of configKeys) {
    test(`${provider} ${key} is ${allowed ? "allowed" : "refused"} by the schema and the source policy`, () => {
      const entry = { provider, key, value: serverValues[provider] };
      expect(isAllowedThirdPartyConfigKey(provider, key) && configEntryProblem(entry) === undefined).toBe(allowed);
      expect(defErrors("configEntry", entry).length === 0).toBe(allowed);
    });
  }
});

const enginePackNames = readdirSync(join(root, "packs"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && Bun.file(join(root, "packs", entry.name, "pack.json")).size > 0)
  .map((entry) => entry.name)
  .sort();

function publicPart(manifest: Manifest): Manifest {
  const kept = Object.fromEntries(Object.entries(manifest).filter(([field]) => (allowedThirdPartyManifestFields as readonly string[]).includes(field)));
  const config = ((kept.config as PackManifest["config"]) ?? []).filter((entry) => isAllowedThirdPartyConfigKey(entry.provider, entry.key));
  const files = ((kept.files as PackManifest["files"]) ?? []).filter((file) => isAllowedThirdPartyTarget(String(manifest.name), file.target));
  const workflows = ((kept.workflows as PackManifest["workflows"]) ?? []).map((workflow) => (workflow.needs ? { ...workflow, needs: workflow.needs.filter((need) => need !== "posthog-org") } : workflow));
  return { ...kept, ...(kept.config ? { config } : {}), ...(kept.files ? { files } : {}), ...(kept.workflows ? { workflows } : {}) };
}

describe("the engine's own pack.json files", () => {
  test("exist to compare against", () => {
    expect(enginePackNames.length).toBeGreaterThan(5);
  });

  for (const name of enginePackNames) {
    test(`${name}: its public part fits the schema`, async () => {
      const manifest = (await Bun.file(join(root, "packs", name, "pack.json")).json()) as Manifest;
      expect(manifestErrors(publicPart(manifest))).toEqual([]);
    });
  }
});

const mcpKeys: Record<string, string> = { claude: "mcpServers.probe", codex: "mcp_servers.probe" };
const claudeRemote = (url: string, headers?: Record<string, string>) => ({ type: "http", url, ...(headers ? { headers } : {}) });
const codexRemote = (url: string, extra: Manifest = {}) => ({ url, ...extra });

const mcpValues: Array<[string, "claude" | "codex", unknown, boolean]> = [
  ["a Claude URL with a port", "claude", claudeRemote("https://example.test:8443/mcp"), true],
  ["a Claude URL with the top port", "claude", claudeRemote("https://example.test:65535/mcp"), true],
  ["a Claude URL with an empty port", "claude", claudeRemote("https://example.test:/mcp"), true],
  ["a Claude URL on an IPv4 address", "claude", claudeRemote("http://127.0.0.1:3000/mcp"), true],
  ["a Claude URL with a user", "claude", claudeRemote("https://demo-user@example.test/mcp"), true],
  ["a Claude URL without a path", "claude", claudeRemote("https://example.test"), true],
  ["a Claude URL with a letter port", "claude", claudeRemote("https://example.test:abc/"), false],
  ["a Codex URL with a letter port", "codex", codexRemote("https://example.test:abc/"), false],
  ["a Claude URL with a port over 65535", "claude", claudeRemote("https://example.test:65536/"), false],
  ["a Codex URL with a port over 65535", "codex", codexRemote("https://example.test:70000/"), false],
  ["a Claude URL with a bad IPv4 address", "claude", claudeRemote("https://1.2.3.999/"), false],
  ["a Codex URL whose host ends in a number", "codex", codexRemote("https://example.123/"), false],
  ["a Codex URL with a broken punycode label", "codex", codexRemote("https://xn--zz.example.test/"), false],
  ["a Codex URL with a space", "codex", codexRemote("https://example.test/a b"), false],
  ["a Codex URL with a dollar in the host", "codex", codexRemote("https://exa$mple.test/"), false],
  ["a Codex URL with a template in the path", "codex", codexRemote("https://example.test/${DEMO}"), true],
  ["a Claude URL with a template", "claude", claudeRemote("https://example.test/${DEMO_PATH}"), true],
  ["a Claude URL with a template default", "claude", claudeRemote("https://example.test/${DEMO_PATH:-mcp}?a=${B:-}"), true],
  ["a Claude URL with a dollar that starts no template", "claude", claudeRemote("https://example.test/$DEMO/}"), true],
  ["a Claude URL with text after a template", "claude", claudeRemote("https://example.test/${A:-x}y}"), true],
  ["a Claude URL with a template in the host", "claude", claudeRemote("https://${HOST}/mcp"), false],
  ["a Claude URL with an unclosed template", "claude", claudeRemote("https://example.test/${DEMO"), false],
  ["a Claude URL with an empty template", "claude", claudeRemote("https://example.test/${}"), false],
  ["a Claude URL with a template name that starts with a digit", "claude", claudeRemote("https://example.test/${1DEMO}"), false],
  ["a Claude URL with a template that uses - for a default", "claude", claudeRemote("https://example.test/${DEMO-x}"), false],
  ["a Claude URL with a template that uses : for a default", "claude", claudeRemote("https://example.test/${DEMO:x}"), false],
  ["a Claude URL with a nested template", "claude", claudeRemote("https://example.test/${DEMO:-${OTHER}}"), false],
  ["a Claude header with a blank name", "claude", claudeRemote("https://example.test/", { " ": "1" }), false],
  ["a Claude header value with a newline", "claude", claudeRemote("https://example.test/", { "X-Demo": "a\nb" }), false],
  ["a Codex header with an empty name", "codex", codexRemote("https://example.test/", { http_headers: { "": "1" } }), false],
  ["a Codex header with a blank name", "codex", codexRemote("https://example.test/", { http_headers: { "  ": "1" } }), false],
  ["a Codex header name with a tab", "codex", codexRemote("https://example.test/", { http_headers: { "X\tDemo": "1" } }), false],
  ["a Codex header value with a bell", "codex", codexRemote("https://example.test/", { http_headers: { "X-Demo": "a\u0007" } }), false],
  ["a Codex header value with DEL", "codex", codexRemote("https://example.test/", { http_headers: { "X-Demo": "a\u007f" } }), false],
  ["a Codex env header with a blank name", "codex", codexRemote("https://example.test/", { env_http_headers: { " ": "DEMO_KEY" } }), false],
  ["a Codex header with a padded name", "codex", codexRemote("https://example.test/", { http_headers: { " X-Demo ": "a b" } }), true],
  ["Claude stdio args with a NUL byte", "claude", { command: "bun", args: ["run", "a\u0000b"] }, false],
  ["Codex stdio args with a NUL byte", "codex", { command: "bun", args: ["a\u0000"] }, false],
  ["a Claude env value with a NUL byte", "claude", { command: "bun", env: { DEMO: "a\u0000" } }, false],
  ["a Codex command with a NUL byte", "codex", { command: "bun\u0000" }, false],
  ["a Claude command that is blank", "claude", { command: "  " }, false],
  ["a Codex cwd with a NUL byte", "codex", { command: "bun", cwd: "~/demo\u0000" }, false],
  ["a Codex enabled tool that is blank", "codex", { command: "bun", enabled_tools: [" "] }, false],
  ["stdio args with a newline", "claude", { command: "bun", args: ["a\nb", ""] }, true],
];

describe("an MCP server value", () => {
  for (const [name, provider, value, allowed] of mcpValues) {
    test(`${name} is ${allowed ? "allowed" : "refused"} by the schema and the source gate`, async () => {
      const manifest = richManifest();
      manifest.config = [{ provider, key: mcpKeys[provider], value }];
      expect(manifestErrors(manifest).length === 0).toBe(allowed);
      expect(refusals(await gate(manifest)).length === 0).toBe(allowed);
    });
  }
});

const supportedForms: Array<[string, (manifest: Manifest) => void]> = [
  ["oncePerFleet on a job", (manifest) => ((manifest.jobs as Manifest[])[0]!.oncePerFleet = true)],
  ["oncePerFleet on a config entry", (manifest) => ((manifest.config as Manifest[])[0]!.oncePerFleet = false)],
  ["oncePerFleet on a step, a check, a human step, a file, a Codex rule, and a T3 project script", (manifest) => {
    for (const field of ["steps", "checks", "human", "files", "codexRules", "t3ProjectScripts"]) (manifest[field] as Manifest[])[0]!.oncePerFleet = true;
  }],
  ["a weekly T3 job", (manifest) => ((manifest.jobs as Manifest[])[2]!.schedule = { every: "1w", at: "08:00", weekday: "friday" })],
  ["a subcommands key with an underscore", (manifest) => (manifest.subcommands = { show_notes: ["show"], Demo2: ["list"] })],
];

describe("a manifest the engine supports", () => {
  for (const [name, change] of supportedForms) {
    test(`with ${name} passes the schema, parseManifest, and the source gate`, async () => {
      const manifest = richManifest();
      change(manifest);
      expect(manifestErrors(manifest)).toEqual([]);
      expect(parses(manifest)).toBe(true);
      expect(refusals(await gate(manifest))).toEqual([]);
    });
  }
});

const authoringRules: Array<[string, (manifest: Manifest) => void]> = [
  ["an empty job id", (manifest) => ((manifest.jobs as Manifest[])[1]!.id = "")],
  ["a setting key that is only the pack name and a dot", (manifest) => ((manifest.settings as Manifest[])[2]!.key = "demo.")],
  ["the PostHog-only need posthog-org", (manifest) => ((manifest.workflows as Manifest[])[0]!.needs = ["posthog-org"])],
  ["a subcommands key with a space", (manifest) => (manifest.subcommands = { "show notes": ["show"] })],
  ["an MCP URL on an IPv6 address", (manifest) => (((manifest.config as Manifest[])[1]!.value as Manifest).url = "http://[::1]:8080/mcp")],
  ["an MCP URL with a punycode host name", (manifest) => (((manifest.config as Manifest[])[2]!.value as Manifest).url = "https://xn--mnchen-3ya.example/mcp")],
  ["an MCP URL with a port with leading zeros", (manifest) => (((manifest.config as Manifest[])[2]!.value as Manifest).url = "https://example.test:000443/mcp")],
];

describe("a stricter authoring rule of the schema", () => {
  for (const [name, change] of authoringRules) {
    test(`refuses ${name}, which the source gate still lets through`, async () => {
      const manifest = richManifest();
      change(manifest);
      expect(manifestErrors(manifest)).not.toEqual([]);
      expect(parses(manifest)).toBe(true);
      expect(refusals(await gate(manifest))).toEqual([]);
    });
  }
});

describe("the test validator", () => {
  test("reads the boolean schemas true and false", () => {
    expect(schemaErrors(true, { any: "value" })).toEqual([]);
    expect(schemaErrors(false, "value")).not.toEqual([]);
    expect(schemaErrors({ type: "object", properties: { open: true, closed: false } }, { open: 1 })).toEqual([]);
    expect(schemaErrors({ type: "object", properties: { open: true, closed: false } }, { closed: 1 })).not.toEqual([]);
    expect(schemaErrors({ type: "object", additionalProperties: false }, { extra: 1 })).not.toEqual([]);
    expect(schemaErrors({ type: "array", items: false }, [])).toEqual([]);
    expect(schemaErrors({ type: "array", items: false }, [1])).not.toEqual([]);
  });

  const malformed: Schema[] = [
    { minLength: 1.5 },
    { minLength: -1 },
    { maxLength: "3" },
    { minItems: true },
    { pattern: 7 },
    { pattern: "(" },
    { additionalProperties: "no" },
    { propertyNames: 3 },
    { items: [] },
    { type: "text" },
    { type: [] },
    { type: ["string", "string"] },
    { required: "name" },
    { required: ["name", "name"] },
    { enum: [] },
    { anyOf: [] },
    { oneOf: { type: "string" } },
    { properties: { name: 1 } },
    { maximum: "10" },
    { $ref: "https://example.test/schema" },
    { format: "uri" },
    { constructor: true },
  ];

  for (const node of malformed) {
    test(`refuses the malformed schema ${JSON.stringify(node)}`, () => {
      expect(() => schemaErrors(node, "value")).toThrow();
    });
  }
});

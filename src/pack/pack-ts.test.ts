import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { main } from "../cli.ts";
import { tempDirs } from "../testing/git.ts";
import { engineSource, resolveEngine } from "../testing/packs.ts";
import { pageData } from "../../scripts/build-page.ts";
import { loadPacks } from "./manifest.ts";
import type { AvailableSource, KnownMachine, Plan } from "./types.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const repoRoot = join(import.meta.dir, "../..");
const fixtures = join(import.meta.dir, "fixtures");

async function twin(form: "ts" | "json"): Promise<AvailableSource> {
  const dir = join(fixtures, `twin-${form}`);
  return { ref: { name: "twin", repo: "example/twin", ref: "main" }, dir, packs: await loadPacks(dir) };
}

function comparable(plan: Plan, source: AvailableSource) {
  const commands = Object.fromEntries(Object.entries(plan.commands).map(([name, { pack }]) => [name, pack]));
  return JSON.parse(JSON.stringify({ ...plan, commands }).replaceAll(source.dir, "<twin>"));
}

describe("a pack.ts", () => {
  const machines: Record<string, KnownMachine> = { solo: { schema: 1, role: "linux", os: "linux" }, devbox: { schema: 1, role: "devbox", os: "linux" }, mac: { schema: 1, role: "mac", os: "darwin" } };
  const profiles = { off: {}, on: { workflows: { "twin-hello": true }, settings: { "twin.greeting": "hi" } }, unanswered: { workflows: { "twin-hello": true } } };

  for (const [machine, file] of Object.entries(machines)) {
    for (const [answers, fields] of Object.entries(profiles)) {
      test(`resolves to the same plan as its pack.json twin on a ${machine} with the workflow ${answers}`, async () => {
        const engine = await engineSource();
        const [ts, json] = [await twin("ts"), await twin("json")];
        const plan = (source: AvailableSource) => comparable(resolveEngine([engine, source], { packs: ["twin"], plan: "claude", ...fields }, file), source);
        expect(plan(ts)).toEqual(plan(json));
      });
    }
  }

  test("ships its instructions to every agent while the pack is on", async () => {
    const engine = await engineSource();
    const plan = resolveEngine([engine, await twin("ts")], { packs: ["twin"], plan: "claude" }, machines.solo!);
    const agents = plan.files.find((file) => file.target === ".agents/AGENTS.md");
    expect(agents && "content" in agents ? agents.content : "").toContain("# Twin\n\n- Greet the person once a day.\n");
  });

  test("is listed by hedge packs and by the page builder", async () => {
    const { hedge, lines } = machineWith({ twin: cpTwin });
    expect(await hedge("apply", "--profile", "<profile>")).toBe(0);
    expect(await hedge("packs")).toBe(0);
    expect(lines).toContain("  ✓ twin  The hub greets you once you pick a greeting.");
    const page = await pageData({ audience: "posthog", team: (await twin("ts")).packs });
    expect(page.packs.find((pack) => pack.name === "twin")).toMatchObject({ title: "Twin", summary: "The hub greets you once you pick a greeting." });
  });

  test("ships commands named like properties that every object has, and hedge knows no such command elsewhere", async () => {
    const named = { one: (dir: string) => writeFileSync(join(dir, "pack.ts"), `export default { sdk: 1, name: "one", summary: "A pack.", register(hedge) { hedge.command("toString", { summary: "Show.", run: async () => 3 }); hedge.command("constructor", { summary: "Build.", run: async () => 4 }); } };\n`) };
    const withNames = machineWith(named);
    expect(await withNames.hedge("apply", "--profile", "<profile>")).toBe(0);
    expect(await withNames.hedge("packs")).toBe(0);
    expect(withNames.lines).toContain("  ✓ one  A pack.");
    expect([await withNames.hedge("toString"), await withNames.hedge("constructor")]).toEqual([3, 4]);
    const without = machineWith({ twin: cpTwin });
    expect(await without.hedge("apply", "--profile", "<profile>")).toBe(0);
    expect([await without.hedge("toString"), without.lines.at(-1)?.split("\n")[0]]).toEqual([2, "hedge: unknown command toString"]);
  });

  test("names the pack to turn on for a command of a pack.ts that is off", async () => {
    const { hedge, lines } = machineWith({ one: (dir) => writeFileSync(join(dir, "pack.ts"), `export default { sdk: 1, name: "one", title: "One Tools", summary: "A pack.", register(hedge) { hedge.command("hello", { summary: "Greet.", run: async () => 0 }); } };\n`) }, []);
    expect(await hedge("apply", "--profile", "<profile>")).toBe(0);
    expect([await hedge("hello"), lines.at(-1)]).toEqual([2, "hedge hello comes from the One Tools pack, which is off. Turn it on with hedge packs."]);
  });
});

const baseSteps = new Set((JSON.parse(readFileSync(join(repoRoot, "packs/base/pack.json"), "utf8")).steps as Array<{ run: string[] }>).flatMap(({ run }) => (run[0] === "hedge" ? [run[1]!] : [])));

const cpTwin = (dir: string) => cpSync(join(fixtures, "twin-ts/packs/twin"), dir, { recursive: true });

function machineWith(packs: Record<string, (dir: string) => void>, enabled = Object.keys(packs)) {
  const engine = temp.make("engine-");
  cpSync(join(repoRoot, "packs/base"), join(engine, "packs/base"), { recursive: true });
  for (const [name, write] of Object.entries(packs)) {
    mkdirSync(join(engine, "packs", name), { recursive: true });
    write(join(engine, "packs", name));
  }
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: enabled, plan: "both", settings: {}, workflows: {} }));
  const home = temp.make("home-");
  const bin = temp.make("bin-");
  for (const agent of ["claude", "codex"]) {
    writeFileSync(join(bin, agent), `#!/bin/sh\n[ "$*" = --version ] && echo "${agent} 1.0.0"\n`);
    chmodSync(join(bin, agent), 0o755);
  }
  const lines: string[] = [];
  const launcher = join(engine, "hedge");
  const options = { home, engineRoot: engine, platform: "linux" as const, env: {}, print: (line: string) => lines.push(line) };
  const runHedgeStepsOnly = async (command: string[]): Promise<number> => (command[1] === launcher && !baseSteps.has(command[2]!) ? await main(command.slice(2), { ...options, print: () => {}, run: runHedgeStepsOnly }) : 0);
  const hedge = async (...args: string[]) => {
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      return await main(args.map((arg) => (arg === "<profile>" ? profile : arg)), { ...options, run: runHedgeStepsOnly });
    } finally {
      process.env.PATH = path;
    }
  };
  return { hedge, lines };
}

describe("loading a pack.ts", () => {
  function source(packs: Record<string, string>, json: Record<string, string> = {}) {
    const dir = temp.make("source-");
    for (const [name, code] of Object.entries(packs)) {
      mkdirSync(join(dir, "packs", name), { recursive: true });
      writeFileSync(join(dir, "packs", name, "pack.ts"), code);
    }
    for (const [name, text] of Object.entries(json)) writeFileSync(join(dir, "packs", name, "pack.json"), text);
    return dir;
  }
  const pack = (name: string, register: string) => `export default { sdk: 1, name: "${name}", summary: "A pack.", register(hedge) { ${register} } };\n`;

  test("loads from a source path relative to the working directory", async () => {
    const packs = await loadPacks(relative(process.cwd(), join(fixtures, "twin-ts")));
    expect(packs.map((loaded) => loaded.manifest.summary)).toEqual(["The hub greets you once you pick a greeting."]);
  });

  test("fails when a directory has both a pack.ts and a pack.json", async () => {
    const dir = source({ one: pack("one", "") }, { one: JSON.stringify({ schema: 1, name: "one", summary: "A pack." }) });
    await expect(loadPacks(dir)).rejects.toThrow(`${join(dir, "packs/one")}: has both pack.json and pack.ts; keep one`);
  });

  test("refuses a handle that another pack made", async () => {
    const dir = source({
      a: pack("a", `globalThis.twinHandle = hedge.workflow({ id: "a-flow", name: "A", sentence: "A.", default: false });`),
      b: pack("b", `hedge.service({ when: globalThis.twinHandle, id: "b-run", run: async () => {} });`),
    });
    await expect(loadPacks(dir)).rejects.toThrow("service b-run names a workflow that the b pack did not declare");
  });

  test("refuses a handle that was never declared", async () => {
    const dir = source({ one: pack("one", `hedge.workflow({ id: "one-flow", name: "One", sentence: "One.", default: false, settings: [{}] });`) });
    await expect(loadPacks(dir)).rejects.toThrow("workflow one-flow names a setting that the one pack did not declare");
  });

  test("refuses a handle of another kind than the field takes", async () => {
    const dir = source({ one: pack("one", `const flow = hedge.workflow({ id: "one-flow", name: "One", sentence: "One.", default: false }); hedge.service({ after: flow, id: "one-run", run: async () => {} });`) });
    await expect(loadPacks(dir)).rejects.toThrow("service one-run names a check that the one pack did not declare");
  });

  test("loads a pack from before the rename whose repair command starts with fleet", async () => {
    const dir = source({ one: pack("one", `hedge.check({ id: "one-saved", say: "Save it.", test: async () => true, repair: { ask: "Save it.", command: "fleet one setup" } });`) });
    expect((await loadPacks(dir)).map((loaded) => loaded.manifest.name)).toEqual(["one"]);
  });

  test.each(["hedge one 'setup'", "hedge one setup ~/token", "hedge one setup $TOKEN", "hedge one setup && hedge apply", "one setup", "hedge one\nsetup", "hedge one  setup", "hedge one\tsetup"])("refuses a repair command that a shell would change or that is not a hedge command: %s", async (command) => {
    const dir = source({ one: pack("one", `hedge.check({ id: "one-saved", say: "Save it.", test: async () => true, repair: { ask: "Save it.", command: ${JSON.stringify(command)} } });`) });
    await expect(loadPacks(dir)).rejects.toThrow("check one-saved: repair.command must be hedge and plain words of letters, digits, and . _ / = : @ -, with one space between words, so a shell passes it as written and Hedge knows it when you run it");
  });

  test("loads a pack whose register reads the pack's own fields through this", async () => {
    const dir = source({ one: `export default { sdk: 1, name: "one", summary: "A pack.", register(hedge) { hedge.setting({ key: \`\${this.name}.color\`, type: "string", question: "Which color?" }); } };\n` });
    const [loaded] = await loadPacks(dir);
    expect(loaded?.manifest.settings?.map((setting) => setting.key)).toEqual(["one.color"]);
  });

  test("refuses a register that is async, because what it declares after an await would be lost", async () => {
    const dir = source({ one: `export default { sdk: 1, name: "one", summary: "A pack.", async register(hedge) { await Promise.resolve(); hedge.setting({ key: "one.color", type: "string", question: "Which color?" }); } };\n` });
    await expect(loadPacks(dir)).rejects.toThrow("register returned a promise; declare everything before it returns");
  });

  test("refuses a pack.ts field that the SDK does not name", async () => {
    const dir = source({ one: `export default { sdk: 1, name: "one", summary: "A pack.", schema: 2, steps: [], register() {} };\n` });
    await expect(loadPacks(dir)).rejects.toThrow("pack.ts has fields the SDK does not name: schema, steps");
  });

  test("refuses a recorded manifest that today's validation refuses", async () => {
    const dir = source({ one: pack("one", `hedge.setting({ key: "other.color", type: "string", question: "Which color?" });`) });
    await expect(loadPacks(dir)).rejects.toThrow("setting other.color must start with one.");
  });
});

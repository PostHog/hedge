import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cannotTell } from "../../../src/pack/types.ts";

const days = 3;
const minutes = days * 24 * 60;
const seconds = minutes * 60;
const yamlAge = `minimumReleaseAge: ${minutes} # Hedge package-age`;
const tomlAge = `minimumReleaseAge = ${seconds} # Hedge package-age`;

export type PackageAgeInputs = { home: string; platform: NodeJS.Platform; xdgConfigHome?: string; print: (line: string) => void };

type Config = { path: string; key: string; age: number; line: string; read: (text: string) => Record<string, unknown> | undefined; add: (text: string) => string };

function read(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
const withNewline = (text: string) => (text && !text.endsWith("\n") ? `${text}\n` : text);
const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parsed(parse: (text: string) => unknown, text: string) {
  try {
    const value = parse(text);
    return isMapping(value) ? value : {};
  } catch {
    return undefined;
  }
}

const pnpm = (inputs: PackageAgeInputs): Config => ({
  path: join(inputs.xdgConfigHome || (inputs.platform === "darwin" ? join(inputs.home, "Library/Preferences") : join(inputs.home, ".config")), "pnpm/config.yaml"),
  key: `minimumReleaseAge: ${minutes}`,
  age: minutes,
  line: yamlAge,
  read: (text) => parsed(Bun.YAML.parse, text),
  add: (text) => `${withNewline(text)}${yamlAge}\n`,
});

const installHeader = /^\s*\[\s*(install|"install"|'install')\s*\]\s*(#.*)?\r?$/;

const bun = (inputs: PackageAgeInputs): Config => ({
  path: join(inputs.xdgConfigHome || inputs.home, ".bunfig.toml"),
  key: `minimumReleaseAge = ${seconds} under [install]`,
  age: seconds,
  line: tomlAge,
  read: (text) => {
    const config = parsed(Bun.TOML.parse, text);
    return config && (isMapping(config.install) ? config.install : {});
  },
  add: (text) => {
    const lines = text.split("\n");
    const header = lines.findIndex((line) => installHeader.test(line));
    if (header < 0) return `${withNewline(text)}${text.trim() ? "\n" : ""}[install]\n${tomlAge}\n`;
    const end = lines[header]!.endsWith("\r") ? "\r" : "";
    return [...lines.slice(0, header + 1), `${tomlAge}${end}`, ...lines.slice(header + 1)].join("\n");
  },
});

type Verdict = { config: Config; text: string; state: "set" | "missing" | "unsafe"; next?: string };

function judge(config: Config): Verdict {
  const text = read(config.path);
  const current = config.read(text);
  if (!current) return { config, text, state: "unsafe" };
  if (current.minimumReleaseAge !== undefined) return { config, text, state: "set" };
  const next = config.add(text);
  return config.read(next)?.minimumReleaseAge === config.age ? { config, text, state: "missing", next } : { config, text, state: "unsafe" };
}

function removeAge(config: Config, write: boolean): boolean | undefined {
  const text = read(config.path);
  const current = config.read(text);
  if (!current) return undefined;
  if (current.minimumReleaseAge !== config.age) return false;
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.replace(/\r$/, "") === config.line);
  if (index < 0) return false;
  lines.splice(index, 1);
  const next = lines.join("\n");
  const after = config.read(next);
  if (!after || after.minimumReleaseAge !== undefined) return undefined;
  if (write) writeFileSync(config.path, next);
  return true;
}

export function packageAgeCommand(args: string[], inputs: PackageAgeInputs): number {
  if (args.length > 1 || (args.length === 1 && !["--check", "--left", "--undo"].includes(args[0]!))) throw new Error("usage: hedge package-age [--check|--left|--undo]");
  const configs = [pnpm(inputs), bun(inputs)];
  if (args[0] === "--left") {
    try {
      const owned = configs.map((config) => removeAge(config, false));
      return owned.includes(undefined) ? cannotTell : owned.includes(true) ? 0 : 1;
    } catch { return cannotTell; }
  }
  if (args[0] === "--undo") {
    for (const config of configs) {
      const removed = removeAge(config, true);
      if (removed === undefined) return cannotTell;
      if (removed) inputs.print(`Removed the Hedge minimum release age from ${config.path}.`);
    }
    return 0;
  }
  const verdicts = configs.map(judge);
  if (args[0] === "--check") return verdicts.every((verdict) => verdict.state === "set") ? 0 : 1;
  const unsafe = verdicts.filter(({ state }) => state === "unsafe");
  if (unsafe.length) {
    for (const { config } of unsafe) inputs.print(`Kept both configs as they are. Hedge cannot safely add ${config.key} to ${config.path}. Check the file and try again.`);
    return 1;
  }
  const added: Config[] = [];
  try {
    for (const { config, next } of verdicts) {
      if (next === undefined) continue;
      mkdirSync(dirname(config.path), { recursive: true });
      writeFileSync(config.path, next);
      added.push(config);
    }
  } catch (error) {
    for (const config of added) removeAge(config, true);
    throw error;
  }
  for (const config of added) inputs.print(`Added a ${days}-day minimum release age to ${config.path}.`);
  return 0;
}

import { basename, isAbsolute, resolve } from "node:path";
import { withDirectories } from "./directories.ts";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, shells, type Command } from "./shell-words.ts";

const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|perl|ruby|php|pwsh)$/;
const inlineFlags = new Set(["-c", "-e", "-E", "--eval", "-p", "--print", "-r", "--command", "-Command"]);
const dataTools = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "git", "gh", "echo", "printf", "cat", "tee"]);
const decodeCall = new RegExp([
  String.raw`\b(?:b64|b32|b32hex|b16|a85|b85|z85|urlsafe_b64|standard_b64)decode\b`,
  String.raw`\bdecode(?:bytes|string)\b`,
  String.raw`\ba2b_(?:base64|hex|uu|qp)\b`,
  String.raw`\b(?:unhexlify|fromhex)\b`,
  String.raw`\bcodecs\s*\.\s*(?:decode|getdecoder|lookup)\b`,
  String.raw`\.decode\(\s*['"](?:base64|hex|rot13|rot_13|zlib|bz2)`,
  String.raw`\bdecompress\b`,
  String.raw`\bBuffer\s*\.\s*from\s*\([^)]*['"](?:base64|base64url|hex)['"]`,
  String.raw`\batob\s*\(`,
  String.raw`\b(?:strict_|urlsafe_)?decode64\b`,
  String.raw`\b(?:decode_base64|base64_decode|hex2bin|gzinflate|gzuncompress|str_rot13)\b`,
].join("|"));
const runCall = new RegExp([
  String.raw`(?<![.\w])(?:exec|eval|execfile|compile)\s*\(`,
  String.raw`\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)\s*\(`,
  String.raw`\bsubprocess\s*\.\s*\w+\s*\(`,
  String.raw`\b(?:new\s+)?Function\s*\(`,
  String.raw`\b(?:runInThisContext|runInNewContext|runInContext|execSync|execFileSync|spawnSync|instance_eval|class_eval|module_eval)\s*\(`,
  String.raw`(?<![.\w])(?:system|passthru|shell_exec|popen)\s*\(`,
  String.raw`(?<![.\w$-])eval\s+(?=[\w$])`,
].join("|"), "g");
const maxDepth = 4;

const encodedCodeReason = (person: string) => "Hedge blocked this command: it decodes encoded text and runs it as code. "
  + "Security scanners report that as an attack, and nobody can read what ran. "
  + "Write the script to a named file outside the repository and run it by path, such as "
  + "`python manage.py shell < ~/scratch/check.py` or `python3 ~/scratch/check.py`. "
  + "When the check works like an end-to-end test, write a committed test instead. "
  + "Decoding data that you do not run, such as `base64 -d > image.png`, is fine. "
  + `If you are not sure, stop and ask ${person}.`;

function callArguments(text: string, start: number, parenthesized: boolean): string {
  if (!parenthesized) return text.slice(start).split(/[;\n]/)[0];
  let depth = 1;
  for (let index = start; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return text.slice(start, index);
  }
  return text.slice(start);
}

function decodedNames(text: string): string[] {
  const aliases = [...text.matchAll(/\b\w*decode\w*\s+as\s+(\w+)/g)].map((match) => match[1]);
  const bound = [...text.matchAll(/(?<![.\w])(\w+)\s*=(?!=)([^\n;]*)/g)].filter((match) => decodeCall.test(match[2])).map((match) => match[1]);
  return [...aliases, ...bound];
}

function runsDecodedText(text: string): boolean {
  if (!decodeCall.test(text)) return false;
  const names = decodedNames(text).map((name) => new RegExp(String.raw`\b${name}\b`));
  return [...text.matchAll(runCall)].some((match) => {
    const args = callArguments(text, match.index + match[0].length, match[0].endsWith("("));
    return decodeCall.test(args) || names.some((name) => name.test(args));
  });
}

const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-") || arg === "-");

function inlineProgram(args: string[]): string | undefined {
  const values = args.flatMap((arg, index) => {
    if (inlineFlags.has(arg)) return [args[index + 1] ?? ""];
    return arg.match(/^--command=(.*)$/s)?.slice(1) ?? [];
  });
  return values.length > 0 ? values.join("\n") : undefined;
}

const stdinFromFile = (command: Command) => command.redirects.map((raw) => raw.match(/^\d*<(?![<&>])\s*(.+)$/s)?.[1]).find((target) => target !== undefined);

function readsProgramFromStdin(command: Command): boolean {
  if (shells.has(command.name)) {
    const input = shellInput(command);
    return input !== undefined && "stdin" in input;
  }
  if (!interpreter.test(command.name) || inlineProgram(command.args) !== undefined) return false;
  const [first, second] = operands(command.args);
  return first === undefined || first === "-" || (/manage\.py$/.test(first) && second === "shell");
}

const readsProgramFromPipe = (command: Command) => readsProgramFromStdin(command) && !command.stdin && stdinFromFile(command) === undefined;

function programOf(pipeline: Command[], index: number): string {
  const command = pipeline[index];
  const inline = inlineProgram(command.args);
  if (inline !== undefined) return inline;
  if (!readsProgramFromStdin(command) || stdinFromFile(command) !== undefined) return "";
  return command.stdin?.body ?? output(pipeline, index - 1) ?? "";
}

const decodeFlag = (arg: string, letters: string) => arg === "--decode" || new RegExp(`^-[A-Za-z]*[${letters}][A-Za-z]*$`).test(arg);

function decodes(command: Command): boolean {
  const { name, args } = command;
  if (["base64", "base32", "basenc", "gbase64"].includes(name)) return args.some((arg) => decodeFlag(arg, "dD"));
  if (name === "xxd") return args.some((arg) => decodeFlag(arg, "r"));
  if (name === "openssl") return args.includes("-d") && args.some((arg) => ["base64", "-base64", "-a", "-A"].includes(arg));
  if (!interpreter.test(name)) return false;
  return (args.includes("-m") && args.includes("base64") && args.some((arg) => decodeFlag(arg, "du"))) || decodeCall.test(inlineProgram(args) ?? "");
}

const pipelineDecodes = (program: string) => pipelinesIn(program).flat().some(decodes);

function pipesDecodedIntoInterpreter(pipeline: Command[]): boolean {
  const decoder = pipeline.findIndex((command) => decodes(command) && command.outputs.length === 0);
  return decoder >= 0 && pipeline.slice(decoder + 1).some(readsProgramFromPipe);
}

const isRunner = (name: string) => shells.has(name) || interpreter.test(name) || ["eval", "source", "."].includes(name);

function programSubstitutions(command: Command): string[] {
  const named = /[$`]/.test(command.name) ? command.leadingSubstitutions : [];
  if (!isRunner(command.name)) return named;
  const fromArgs = command.argSubstitutions.slice(0, lastProgramArgument(command) + 1).flat();
  const fromStdin = command.stdin && readsProgramFromStdin(command) ? command.stdin.substitutions : [];
  return [...named, ...fromArgs, ...fromStdin];
}

function decodedVariables(commands: Command[]): string[] {
  return commands.filter((command) => command.leadingSubstitutions.some(pipelineDecodes))
    .flatMap((command) => command.rawPrefix.map((raw) => raw.match(/^([A-Za-z_]\w*)=.*[$`]/s)?.[1]).filter((name) => name !== undefined));
}

function programTexts(pipeline: Command[], index: number): string[] {
  const command = pipeline[index];
  if (command.name === "eval") return [command.name, ...command.args];
  const input = shellInput(command);
  if (input && "program" in input) return [command.name, input.program];
  return [command.name, ...(interpreter.test(command.name) ? [programOf(pipeline, index)] : [])];
}

function runsDecodedVariable(pipelines: Command[][]): boolean {
  const names = decodedVariables(pipelines.flat());
  if (names.length === 0) return false;
  const reference = new RegExp(String.raw`\$\{?(?:${names.join("|")})\b`);
  return pipelines.some((pipeline) => pipeline.some((command, index) => programTexts(pipeline, index).some((text) => reference.test(text))));
}

const located = (path: string, directory: string | undefined) => (isAbsolute(path) ? resolve(path) : directory && !path.startsWith("~") ? resolve(directory, path) : path);

function executedFiles(command: Command): string[] {
  const { name, args } = command;
  const input = shellInput(command);
  const script = input && "script" in input ? [input.script] : [];
  const sourced = name === "source" || name === "." ? args.slice(0, 1) : [];
  const interpreted = interpreter.test(name) && inlineProgram(args) === undefined ? operands(args).slice(0, 1) : [];
  const fromStdin = readsProgramFromStdin(command) ? [stdinFromFile(command)].filter((file) => file !== undefined) : [];
  return [...(name.includes("/") ? [name] : []), ...script, ...sourced, ...interpreted, ...fromStdin].filter((file) => file !== "-");
}

function runsDecodedFile(pipelines: Command[][], cwd: string): boolean {
  const directories = new Map(withDirectories(pipelines.flat(), cwd));
  const decoded = new Set<string>();
  for (const pipeline of pipelines) {
    for (const command of pipeline) {
      const directory = directories.get(command);
      if (executedFiles(command).some((file) => decoded.has(located(file, directory)))) return true;
    }
    if (pipeline.some(decodes)) for (const command of pipeline) for (const file of command.outputs) decoded.add(located(file, directories.get(command)));
  }
  return false;
}

const quoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

function opaqueRuns(command: Command, cwd: string, depth: number): boolean {
  const dispatched = command.args.findIndex((arg) => isRunner(basename(arg)));
  const programs = [
    ...command.args.filter((arg) => /\s/.test(arg)),
    ...(dispatched >= 0 ? [command.args.slice(dispatched).map(quoted).join(" ")] : []),
  ];
  return programs.some((program) => {
    try {
      return runsEncodedCode(program, cwd, depth + 1);
    } catch {
      return false;
    }
  });
}

function runsEncodedCode(program: string, cwd: string, depth: number): boolean {
  if (depth > maxDepth) return false;
  const pipelines = pipelinesIn(program);
  if (pipelines.some(pipesDecodedIntoInterpreter) || runsDecodedFile(pipelines, cwd) || runsDecodedVariable(pipelines)) return true;
  return pipelines.some((pipeline) => pipeline.some((command, index) => {
    if (programSubstitutions(command).some(pipelineDecodes)) return true;
    if (interpreter.test(command.name)) return runsDecodedText(programOf(pipeline, index));
    if (isRunner(command.name) || dataTools.has(command.name) || command.name === "") return false;
    return opaqueRuns(command, cwd, depth);
  }));
}

export function encodedCodeRisk(command: string, cwd: string, person: string): string | undefined {
  return runsEncodedCode(command, cwd, 0) ? encodedCodeReason(person) : undefined;
}

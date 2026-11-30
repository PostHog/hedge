import { basename, isAbsolute, resolve } from "node:path";
import { withDirectories } from "./directories.ts";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, shells, type Command } from "./shell-words.ts";

const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|perl|ruby|php|pwsh)$/;
const inlineFlags = new Set(["--eval", "--print", "--command", "-Command"]);
const inlineLetters: [RegExp, string][] = [[/^(?:python|pypy)/, "c"], [/^(?:node|bun)$/, "ep"], [/^perl$/, "eE"], [/^ruby$/, "e"], [/^php$/, "r"], [/^pwsh$/, "c"]];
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

function callArguments(text: string, start: number): string[] {
  const args: string[] = [];
  let depth = 1;
  let quote: string | undefined;
  let from = start;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"' || char === "`") quote = char;
    else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === "," && depth === 1) {
      args.push(text.slice(from, index));
      from = index + 1;
    } else if ((char === ")" || char === "]" || char === "}") && --depth === 0) return [...args, text.slice(from, index)];
  }
  return [...args, text.slice(from)];
}

function executedArgument(text: string, match: RegExpExecArray): string {
  const start = match.index + match[0].length;
  if (!match[0].endsWith("(")) return text.slice(start).split(/[;\n]/)[0];
  const args = callArguments(text, start);
  return /Function\s*\($/.test(match[0]) ? args.join(",") : args[0];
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
    const executed = executedArgument(text, match);
    return decodeCall.test(executed) || names.some((name) => name.test(executed));
  });
}

const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-") || arg === "-");

const lettersOf = (name: string) => inlineLetters.find(([family]) => family.test(name))?.[1] ?? "";

const takesInlineProgram = (name: string, arg: string) => inlineFlags.has(arg) || (/^-[A-Za-z]+$/.test(arg) && lettersOf(name).includes(arg.at(-1) ?? ""));

function inlineProgram({ name, args }: Command): string | undefined {
  const values = args.flatMap((arg, index) => {
    if (takesInlineProgram(name, arg)) return [args[index + 1] ?? ""];
    return arg.match(/^--command=(.*)$/s)?.slice(1) ?? [];
  });
  return values.length > 0 ? values.join("\n") : undefined;
}

const stdinFromFile = (command: Command) => command.redirects.map((raw) => raw.match(/^0?<(?![<&>])\s*(.+)$/s)?.[1]).find((target) => target !== undefined);

function readsProgramFromStdin(command: Command): boolean {
  if (shells.has(command.name)) {
    const input = shellInput(command);
    return input !== undefined && "stdin" in input;
  }
  if (!interpreter.test(command.name) || inlineProgram(command) !== undefined) return false;
  const [first, second] = operands(command.args);
  return first === undefined || first === "-" || (/manage\.py$/.test(first) && second === "shell");
}

const readsProgramFromPipe = (command: Command) => readsProgramFromStdin(command) && !command.stdin && stdinFromFile(command) === undefined;

function programOf(pipeline: Command[], index: number): string {
  const command = pipeline[index];
  const inline = inlineProgram(command);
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
  return (args.includes("-m") && args.includes("base64") && args.some((arg) => decodeFlag(arg, "du"))) || decodeCall.test(inlineProgram(command) ?? "");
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

const assignedNames = (command: Command) => command.rawPrefix.map((raw) => raw.match(/^([A-Za-z_]\w*)=/)?.[1]).filter((name) => name !== undefined);

const decodesValues = (command: Command) => command.leadingSubstitutions.some(pipelineDecodes);

function programTexts(pipeline: Command[], index: number): string[] {
  const command = pipeline[index];
  if (command.name === "eval" || command.name === "source" || command.name === ".") return [command.invoked, ...command.args];
  const input = shellInput(command);
  if (input && "program" in input) return [command.invoked, input.program];
  return [command.invoked, ...(interpreter.test(command.name) ? [programOf(pipeline, index)] : [])];
}

function runsDecodedVariable(pipelines: Command[][]): boolean {
  const commands = pipelines.flat();
  const passedDown = new Set(commands.filter((command) => command.name !== "" && decodesValues(command)).flatMap(assignedNames));
  const decoded = new Set(passedDown);
  const isDecoded = (text: string) => decoded.has(text.match(/^\$\{?([A-Za-z_]\w*)\}?$/)?.[1] ?? "");
  for (const pipeline of pipelines) {
    for (const [index, command] of pipeline.entries()) {
      if (programTexts(pipeline, index).some(isDecoded)) return true;
      if (command.name !== "") continue;
      for (const name of assignedNames(command)) {
        if (decodesValues(command)) decoded.add(name);
        else if (!passedDown.has(name)) decoded.delete(name);
      }
    }
  }
  return false;
}

const located = (path: string, directory: string | undefined) => (isAbsolute(path) ? resolve(path) : directory && !path.startsWith("~") ? resolve(directory, path) : path);

function executedFiles(command: Command): string[] {
  const { name, args } = command;
  const input = shellInput(command);
  const script = input && "script" in input ? [input.script] : [];
  const sourced = name === "source" || name === "." ? args.slice(0, 1) : [];
  const interpreted = interpreter.test(name) && inlineProgram(command) === undefined ? operands(args).slice(0, 1) : [];
  const fromStdin = readsProgramFromStdin(command) ? [stdinFromFile(command)].filter((file) => file !== undefined) : [];
  return [...(command.invoked.includes("/") ? [command.invoked] : []), ...script, ...sourced, ...interpreted, ...fromStdin].filter((file) => file !== "-");
}

function decodedOutputs(pipeline: Command[]): Command[] {
  const decoder = pipeline.findIndex(decodes);
  return decoder < 0 ? [] : pipeline.slice(decoder);
}

const writtenFiles = (command: Command) => [...command.outputs, ...(command.name === "tee" ? operands(command.args) : [])];

function runsDecodedFile(pipelines: Command[][], cwd: string): boolean {
  const directories = new Map(withDirectories(pipelines.flat(), cwd));
  const decoded = new Set<string>();
  for (const pipeline of pipelines) {
    for (const command of pipeline) {
      const directory = directories.get(command);
      if (executedFiles(command).some((file) => decoded.has(located(file, directory)))) return true;
    }
    for (const command of decodedOutputs(pipeline)) for (const file of writtenFiles(command)) decoded.add(located(file, directories.get(command)));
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

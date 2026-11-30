import { basename, isAbsolute, resolve } from "node:path";
import { withDirectories } from "./directories.ts";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, shells, type Command } from "./shell-words.ts";

const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|perl|ruby|php|pwsh)$/;
const inlineFlags = new Set(["--eval", "--print", "--command", "-Command"]);
const optionLetters: [RegExp, { inline: string; valued: string }][] = [
  [/^(?:python|pypy)/, { inline: "c", valued: "WXm" }],
  [/^(?:node|bun)$/, { inline: "ep", valued: "r" }],
  [/^perl$/, { inline: "eE", valued: "IM" }],
  [/^ruby$/, { inline: "e", valued: "rI" }],
  [/^php$/, { inline: "r", valued: "dc" }],
  [/^pwsh$/, { inline: "c", valued: "" }],
];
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
  String.raw`\bsubprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)\s*\(`,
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
  if (/Function\s*\($/.test(match[0])) return args.join(",");
  if (/^subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)\b/.test(match[0])) return args.some((arg) => /\bshell\s*=\s*True\b/.test(arg)) ? args[0] : "";
  return args[0];
}

const usesDecoded = (text: string, names: Set<string>) => decodeCall.test(text) || [...names].some((name) => new RegExp(String.raw`\b${name}\b`).test(text));

function decodedNames(text: string): Set<string> {
  const names = new Set([...text.matchAll(/\b\w*decode\w*\s+as\s+(\w+)/g)].map((match) => match[1]));
  const assignments = [...text.matchAll(/(?<![.\w])(\w+)\s*=(?!=)([^\n;]*)/g)].map((match) => [match[1], match[2]] as const);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, value] of assignments) {
      if (names.has(name) || !usesDecoded(value, names)) continue;
      names.add(name);
      grew = true;
    }
  }
  return names;
}

function runsDecodedText(text: string): boolean {
  if (!decodeCall.test(text)) return false;
  const names = decodedNames(text);
  return [...text.matchAll(runCall)].some((match) => usesDecoded(executedArgument(text, match), names));
}

const operands = (args: string[]) => args.filter((arg) => !arg.startsWith("-") || arg === "-");

function djangoShellCommand([script, subcommand, ...rest]: string[]): string[] {
  if (!/manage\.py$/.test(script ?? "") || subcommand !== "shell") return [];
  return rest.flatMap((arg, index) => (arg === "-c" || arg === "--command" ? [rest[index + 1] ?? ""] : arg.match(/^--command=(.*)$/s)?.slice(1) ?? []));
}

type InterpreterArgs = { inline: string[]; operands: string[]; module: boolean };

function interpreterArgs({ name, args }: Command): InterpreterArgs {
  const { inline: inlineLetters, valued } = optionLetters.find(([family]) => family.test(name))?.[1] ?? { inline: "", valued: "" };
  const inline: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { inline, operands: args.slice(index + 1), module: false };
    if (arg === "-" || !arg.startsWith("-")) return { inline: [...inline, ...djangoShellCommand(args.slice(index))], operands: args.slice(index), module: false };
    const assigned = arg.match(/^--command=(.*)$/s);
    if (assigned || inlineFlags.has(arg)) inline.push(assigned ? assigned[1] : (args[++index] ?? ""));
    if (assigned || arg.startsWith("--") || inlineFlags.has(arg)) continue;
    const letter = [...arg.slice(1)].findIndex((char) => inlineLetters.includes(char) || valued.includes(char)) + 1;
    if (letter === 0) continue;
    const value = arg.slice(letter + 1) || (args[++index] ?? "");
    if (inlineLetters.includes(arg[letter])) inline.push(value);
    else if (arg[letter] === "m" && /^(?:python|pypy)/.test(name)) return { inline, operands: [], module: true };
  }
  return { inline, operands: [], module: false };
}

function inlineProgram(command: Command): string | undefined {
  const { inline } = interpreterArgs(command);
  return inline.length > 0 ? inline.join("\n") : undefined;
}

const stdinFromFile = (command: Command) => command.redirects.map((raw) => raw.match(/^0?<(?![<&>])\s*(.+)$/s)?.[1]).find((target) => target !== undefined);

function readsProgramFromStdin(command: Command): boolean {
  if (shells.has(command.name)) {
    const input = shellInput(command);
    return input !== undefined && "stdin" in input;
  }
  if (!interpreter.test(command.name)) return false;
  const { inline, operands: [first, second], module } = interpreterArgs(command);
  if (inline.length > 0 || module) return false;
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

const referencedName = (text: string) => text.match(/^\$\{?([A-Za-z_]\w*)\}?$/)?.[1] ?? "";

function childRunsDecodedVariable(command: Command, decoded: Set<string>): boolean {
  const input = shellInput(command);
  if (!input || !("program" in input)) return false;
  try {
    return runsDecodedVariable(pipelinesIn(input.program), decoded);
  } catch {
    return false;
  }
}

function runsDecodedVariable(pipelines: Command[][], inherited = new Set<string>()): boolean {
  const decoded = new Set(inherited);
  for (const pipeline of pipelines) {
    for (const [index, command] of pipeline.entries()) {
      if (programTexts(pipeline, index).some((text) => decoded.has(referencedName(text)))) return true;
      if (command.name !== "") {
        const passed = decodesValues(command) ? assignedNames(command) : [];
        if (passed.length > 0 && childRunsDecodedVariable(command, new Set([...decoded, ...passed]))) return true;
        continue;
      }
      for (const name of assignedNames(command)) {
        if (decodesValues(command)) decoded.add(name);
        else decoded.delete(name);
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
  const parsed = interpreter.test(name) ? interpreterArgs(command) : undefined;
  const interpreted = parsed && parsed.inline.length === 0 ? parsed.operands.slice(0, 1) : [];
  const fromStdin = readsProgramFromStdin(command) ? [stdinFromFile(command)].filter((file) => file !== undefined) : [];
  return [...(command.invoked.includes("/") ? [command.invoked] : []), ...script, ...sourced, ...interpreted, ...fromStdin].filter((file) => file !== "-");
}

function decodedOutputs(pipeline: Command[]): Command[] {
  const decoder = pipeline.findIndex(decodes);
  if (decoder < 0) return [];
  const carried = [pipeline[decoder]];
  for (const command of pipeline.slice(decoder + 1)) {
    if ((carried.at(-1)?.outputs.length ?? 0) > 0 || command.stdin || stdinFromFile(command) !== undefined) break;
    carried.push(command);
  }
  return carried;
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
    const carried = decodedOutputs(pipeline);
    for (const command of pipeline) {
      for (const file of writtenFiles(command)) {
        const path = located(file, directories.get(command));
        if (carried.includes(command)) decoded.add(path);
        else decoded.delete(path);
      }
    }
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

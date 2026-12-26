import { basename } from "node:path";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, ShellRefusal, shells, type Command } from "../../base/lib/shell-words.ts";

const interpreter = /^(?:python[\d.]*|pypy[\d.]*)$/;
const valuedLetters = "WX";
const valuedLong = new Set(["--check-hash-based-pycs"]);
const ignoresStdin = new Set(["echo", "printf", "true", "false", ":", "seq", "yes", "date"]);
const dataTools = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "git", "gh", "echo", "printf", "cat", "tee", "jq", "yq"]);
const decodeCall = new RegExp([
  String.raw`\b(?:b64|b32|b32hex|b16|a85|b85|z85|urlsafe_b64|standard_b64)decode\b`,
  String.raw`\bdecode(?:bytes|string)\b`,
  String.raw`\ba2b_(?:base64|hex|uu|qp)\b`,
  String.raw`\b(?:unhexlify|fromhex)\b`,
  String.raw`\bcodecs\s*\.\s*(?:decode|getdecoder|lookup|iterdecode)\b|\bfrom\s+codecs\s+import\b[^\n;]{0,200}?(?:decode|getdecoder|lookup|\*)`,
  String.raw`\bdecode\(\s*['"](?:base64|hex|rot13|rot_13|zlib|bz2)`,
  String.raw`\bdecompress\b`,
].join("|"));
const runCall = new RegExp([
  String.raw`(?<![.\w])(?:exec|eval|execfile|compile)\s*\(`,
  String.raw`(?<![.\w])(?:system|popen|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?|getoutput|getstatusoutput)\s*\(`,
  String.raw`\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\s*\(`,
  String.raw`\b(?:subprocess|pty)\b`,
].join("|"));
const maxDepth = 4;
const dispatchTries = 4;

const encodedCodeReason = (person: string) => "Hedge blocked this command: it decodes encoded text and runs it as code. "
  + "Security scanners report that as an attack, and nobody can read what ran. "
  + "Write the script to a named file outside the repository and run it by path, such as "
  + "`python manage.py shell < ~/scratch/check.py` or `python3 ~/scratch/check.py`. "
  + "When the check works like an end-to-end test, write a committed test instead. "
  + "Decoding data that you do not run, such as `base64 -d > image.png`, is fine. "
  + `If you are not sure, stop and ask ${person}.`;

const decodesAndRuns = (program: string) => decodeCall.test(program) && runCall.test(program);
/** Tools whose arguments are programs, queries or data in another language than shell. */
const otherLanguage = new Set(["awk", "gawk", "mawk", "nawk", "sed", "gsed", "node", "nodejs", "bun", "deno", "perl", "ruby", "php", "lua", "Rscript", "osascript", "jq", "yq", "psql", "mysql", "mariadb", "sqlite3", "duckdb", "clickhouse", "clickhouse-client", "curl"]);

/** These start the program that their arguments name. After any other command, a word such as `node` can be a host, a user or a file. */
const launchers = new Set(["docker", "docker-compose", "podman", "kubectl", "xargs", "find", "npx", "bunx", "uv", "poetry", "bundle", "mise", "flox", "op", "hedge"]);

/** Whether an argument that the shell reader refuses can be a shell program. */
function mayBeShell({ name, args }: Command, program: string): boolean {
  if (!launchers.has(name)) return !otherLanguage.has(name);
  return !args.slice(0, Math.max(0, args.indexOf(program))).some((arg) => otherLanguage.has(basename(arg)));
}

// These look in a refused shell program for a shell or Python where a shell would start it.
const anyRunner = String.raw`(?:ba|z|da|k|fi)?sh|(?:python|pypy)[\d.]*`;
const stdinRunner = new RegExp([
  String.raw`(?:^|[;&|(){\n\`])[ \t]*(?:[\w!./=:@%+$~-]+[ \t]+)*(["']?)(?:[\w.~-]*/)*(${anyRunner})\1`,
  String.raw`(?:[ \t]+(?:-[\w-]*|[\w./~-]*manage\.py|shell))*[ \t]*(?=$|[;&|()<}\n]|["'\`](?:$|[\s;&|()<}]))`,
].join(""), "g");
const stdinRunners = (program: string) => [...program.matchAll(stdinRunner)].map((match) => match[2]!);
const substitutionRunner = new RegExp(String.raw`\b(?:${anyRunner}|eval|source)\s`);
const decoder = /\b(?:g?base64|base32|basenc|xxd|openssl)\b/;
const follows = (text: string, first: RegExp, then: RegExp) => first.test(text) && then.test(text.slice(text.search(first)));

function mayDecodeAndRun(program: string): boolean {
  if (decodesAndRuns(program)) return true;
  let decoded = false;
  let runsSubstitution = false;
  for (const [, pipe, text = ""] of program.matchAll(/((?<!\|)\|&?\s*)?([^;&|\n]+)/g)) {
    if (decoded && pipe && stdinRunners(text).length > 0) return true;
    runsSubstitution ||= follows(text, substitutionRunner, /[$<]\(|`/);
    decoded ||= decodeCall.test(text) || follows(text, decoder, /[ \t]-(?:-decode\b|[A-Za-z]*[dDru])/);
    if (decoded && runsSubstitution) return true;
  }
  return false;
}

const runsItsStdin = (program: string) => /\bstdin\b/.test(program) && runCall.test(program);

const djangoCommand = /(?:^|\/)(?:manage\.py|django-admin)$/;
const asPython = (command: Command): Command => djangoCommand.test(command.name)
  ? { ...command, name: "python", args: ["manage.py", ...command.args], rawArgs: ["manage.py", ...command.rawArgs], argSubstitutions: [[], ...command.argSubstitutions], argExpands: [false, ...command.argExpands] }
  : command;
const parse = (program: string) => pipelinesIn(program).map((pipeline) => pipeline.map(asPython));

type Inline = { index: number; text: string };
type InterpreterArgs = { inline: Inline[]; operands: number; module: boolean; interactive: boolean; moduleArgs?: string[] };

const djangoEntry = /(?:^|\/)manage\.py$|^(?:-m)?django$/;

function djangoShellCommand(args: string[], from: number): Inline[] {
  if (!djangoEntry.test(args[from] ?? "") || args[from + 1] !== "shell") return [];
  return args.flatMap((arg, index) => {
    if (index <= from + 1) return [];
    const [option, ...value] = arg.split("=");
    const command = option === "-c" || (option.length >= 3 && "--command".startsWith(option));
    if (command && value.length === 0) return [{ index: index + 1, text: args[index + 1] ?? "" }];
    if (command) return [{ index, text: value.join("=") }];
    const attached = arg.match(/^-c(.+)$/s);
    return attached ? [{ index, text: attached[1] }] : [];
  }).slice(-1).filter(({ text }) => text !== "");
}

function interpreterArgs({ args }: Command): InterpreterArgs {
  let interactive = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { inline: djangoShellCommand(args, index + 1), operands: index + 1, module: false, interactive };
    if (arg === "-" || !arg.startsWith("-")) return { inline: djangoShellCommand(args, index), operands: index, module: false, interactive };
    if (valuedLong.has(arg)) index++;
    if (arg.startsWith("--")) continue;
    const letter = [...arg.slice(1)].findIndex((char) => char === "c" || char === "m" || valuedLetters.includes(char)) + 1;
    interactive ||= arg.slice(1, letter || undefined).includes("i");
    if (letter === 0) continue;
    const attached = arg.slice(letter + 1);
    if (arg[letter] === "c") return { inline: [attached ? { index, text: attached } : { index: index + 1, text: args[index + 1] ?? "" }], operands: args.length, module: false, interactive };
    if (arg[letter] === "m") {
      const module = attached ? index : index + 1;
      if (args[module] === "django" || attached === "django") return { inline: djangoShellCommand([...args.slice(0, module), "django", ...args.slice(module + 1)], module), operands: module, module: false, interactive };
      return { inline: [], operands: args.length, module: true, interactive, moduleArgs: [attached || args[module] || "", ...args.slice(module + 1)] };
    }
    if (!attached) index++;
  }
  return { inline: [], operands: args.length, module: false, interactive };
}

const standardStream = /^['"]?\/dev\/(?:stdin|stdout|fd\/[01])['"]?$/;
const stdinFromFile = (command: Command) => command.redirects.some((raw) => {
  const target = raw.match(/^0?<(?![<&>])\s*(.*)$/s)?.[1];
  return target !== undefined && !standardStream.test(target);
});
const writesOutput = (command: Command) => command.outputs.some((target) => !standardStream.test(target) && !target.startsWith(">("));

function readsProgramFromStdin(command: Command): boolean {
  if (shells.has(command.name)) {
    const input = shellInput(command);
    return input !== undefined && "stdin" in input;
  }
  if (!interpreter.test(command.name)) return dispatchedReadsStdin(command);
  const { inline, operands, module, interactive } = interpreterArgs(command);
  if (interactive) return true;
  if (inline.length > 0 || module) return runsItsStdin(inline[0]?.text ?? "");
  const [first, second] = command.args.slice(operands);
  return first === undefined || first === "-" || (djangoEntry.test(first) && second === "shell");
}

function programOf(pipeline: Command[], index: number): string {
  const command = pipeline[index];
  const inline = interpreterArgs(command).inline[0]?.text ?? "";
  if (!readsProgramFromStdin(command)) return inline;
  return `${inline}\n${command.stdin?.body ?? (stdinFromFile(command) ? "" : output(pipeline, index - 1) ?? "")}`;
}

const optionsOf = (args: string[]) => args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
const decodeFlag = (arg: string, letters: string) => arg === "--decode" || new RegExp(`^-[A-Za-z]*[${letters}][A-Za-z]*$`).test(arg);

function decodes(pipeline: Command[], index: number): boolean {
  const { name, args } = pipeline[index];
  if (["base64", "base32", "basenc", "gbase64"].includes(name)) return optionsOf(args).some((arg) => decodeFlag(arg, "dD"));
  if (name === "xxd") return optionsOf(args).some((arg) => decodeFlag(arg, "r"));
  if (name === "openssl") return args.includes("-d") && args.some((arg) => ["base64", "-base64", "-a", "-A"].includes(arg));
  if (!interpreter.test(name)) return false;
  const [module, ...moduleOptions] = interpreterArgs(pipeline[index]).moduleArgs ?? [];
  return (module === "base64" && optionsOf(moduleOptions).some((arg) => decodeFlag(arg, "du"))) || decodeCall.test(programOf(pipeline, index));
}

const pipelineDecodes = (program: string) => parse(program).some((pipeline) => pipeline.some((_, index) => decodes(pipeline, index)));

function pipesDecodedIntoInterpreter(pipeline: Command[]): boolean {
  let reachesProgram = false;
  for (let index = pipeline.length - 2; index >= 0; index--) {
    const next = pipeline[index + 1];
    const passes = !writesOutput(pipeline[index]) && !ignoresStdin.has(next.name) && !next.stdin && !stdinFromFile(next);
    reachesProgram = passes && (readsProgramFromStdin(next) || reachesProgram);
    if (reachesProgram && decodes(pipeline, index)) return true;
  }
  return false;
}

const isRunner = (name: string) => shells.has(name) || interpreter.test(name) || djangoCommand.test(name) || ["eval", "source", "."].includes(name);

function wrappedPrograms(command: Command): string[] {
  if (isRunner(command.name) || dataTools.has(command.name) || command.name === "") return [];
  const runners = command.args.flatMap((arg, index) => isRunner(basename(arg)) ? [index] : []).slice(0, dispatchTries);
  const dispatched = runners.map((index) => command.rawArgs.slice(index).join(" "));
  const spaced = command.args.slice(0, runners[0]).filter((arg) => /\s/.test(arg));
  if (dispatched.length > 0) return [...spaced, ...dispatched];
  return command.args.some((arg) => dataTools.has(basename(arg))) ? [] : spaced;
}

function stdinReader(pipeline: Command[]): Command | undefined {
  for (const command of pipeline) {
    if (command.stdin || stdinFromFile(command) || ignoresStdin.has(command.name)) return undefined;
    if (readsProgramFromStdin(command)) return command;
    if (writesOutput(command)) return undefined;
  }
  return undefined;
}

function wrappedReaders(command: Command): Command[][] {
  return wrappedPrograms(command).map((program) => {
    try {
      return parse(program).flatMap((pipeline) => stdinReader(pipeline) ?? []);
    } catch (error) {
      return error instanceof ShellRefusal && mayBeShell(command, program) ? stdinRunners(program).map((name) => ({ ...command, name, args: [] })) : [];
    }
  });
}

const dispatchedReadsStdin = (command: Command) => wrappedReaders(command).some((readers) => readers.length > 0);

function programArgumentIndexes(command: Command): number[] {
  if (!interpreter.test(command.name)) return Array.from({ length: lastProgramArgument(command) + 1 }, (_, index) => index);
  const { inline, operands } = interpreterArgs(command);
  return inline.length > 0 ? inline.map(({ index }) => index) : [operands];
}

function programSubstitutions(command: Command): string[] {
  const named = /[$`]/.test(command.name) ? command.leadingSubstitutions : [];
  if (!isRunner(command.name)) return named;
  const fromArgs = programArgumentIndexes(command).flatMap((index) => command.argSubstitutions[index] ?? []);
  const stdinProcess = command.redirects.some((raw) => /^0?<\s*<\(/.test(raw)) ? command.processSubstitutions : [];
  const fromStdin = readsProgramFromStdin(command) ? [...command.stdin?.substitutions ?? [], ...stdinProcess] : [];
  return [...named, ...fromArgs, ...fromStdin];
}

function runsAsProgram(reader: Command, stdin: string, depth: number): boolean {
  if (interpreter.test(reader.name)) return decodesAndRuns(`${interpreterArgs(reader).inline[0]?.text ?? ""}\n${stdin}`);
  return shells.has(reader.name) && runsEncodedCode(stdin, depth + 1);
}

function opaqueRuns(pipeline: Command[], index: number, depth: number): boolean {
  const command = pipeline[index];
  const previous = pipeline[index - 1];
  const piped = previous && !writesOutput(previous) ? output(pipeline, index - 1) : undefined;
  const stdin = command.stdin?.body ?? (stdinFromFile(command) ? undefined : piped);
  if (stdin !== undefined && wrappedReaders(command).flat().some((reader) => runsAsProgram(reader, stdin, depth))) return true;
  return wrappedPrograms(command).some((program) => {
    try {
      return runsEncodedCode(program, depth + 1);
    } catch (error) {
      return error instanceof ShellRefusal && mayBeShell(command, program) && mayDecodeAndRun(program);
    }
  });
}

function runsEncodedCode(program: string, depth: number): boolean {
  if (depth > maxDepth) return false;
  const pipelines = parse(program);
  if (pipelines.some(pipesDecodedIntoInterpreter)) return true;
  return pipelines.some((pipeline) => pipeline.some((command, index) => {
    if (programSubstitutions(command).some(pipelineDecodes)) return true;
    if (interpreter.test(command.name)) return decodesAndRuns(programOf(pipeline, index));
    if (isRunner(command.name) || dataTools.has(command.name) || command.name === "") return false;
    return opaqueRuns(pipeline, index, depth);
  }));
}

export function encodedCodeRisk(command: string, person: string): string | undefined {
  return runsEncodedCode(command, 0) ? encodedCodeReason(person) : undefined;
}

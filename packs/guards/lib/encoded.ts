import { basename } from "node:path";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, shells, type Command } from "./shell-words.ts";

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
  String.raw`\bcodecs\s*\.\s*(?:decode|getdecoder|lookup)\b`,
  String.raw`\.decode\(\s*['"](?:base64|hex|rot13|rot_13|zlib|bz2)`,
  String.raw`\bdecompress\b`,
].join("|"));
const subprocessRun = /^subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)\b/;
const runCall = new RegExp([
  String.raw`(?<![.\w])(?:exec|eval|execfile|compile)\s*\(`,
  String.raw`\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)\s*\(`,
  String.raw`\bsubprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)\s*\(`,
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
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === "," && depth === 1) {
      args.push(text.slice(from, index));
      from = index + 1;
    } else if ((char === ")" || char === "]" || char === "}") && --depth === 0) return [...args, text.slice(from, index)];
  }
  return [...args, text.slice(from)];
}

function singleCall(text: string, open: number): string[] | undefined {
  const args = callArguments(text, open + 1);
  return args.join(",").length + open + 2 === text.trimEnd().length && /[)\]}]$/.test(text.trimEnd()) ? args : undefined;
}

function shellProgramOf(args: string[]): string {
  if (!args.some((arg) => /^\s*shell\s*=\s*True\b/.test(arg))) return "";
  const keyword = args.find((arg) => /^\s*args\s*=/.test(arg))?.replace(/^\s*args\s*=/, "");
  const program = (keyword ?? args.find((arg) => !/^\s*\w+\s*=(?!=)/.test(arg)) ?? "").trimStart();
  return (/^[[(]/.test(program) && singleCall(program, 0)?.[0]) || program;
}

function executedArgument(text: string, match: RegExpExecArray): string {
  const args = callArguments(text, match.index + match[0].length);
  if (subprocessRun.test(match[0])) return shellProgramOf(args);
  const compiled = args[0].trim().match(/^compile\s*\(/);
  return compiled && singleCall(args[0].trim(), compiled[0].length - 1) ? "" : args[0];
}

const encodingName = /^(?:base64|base64url|hex|rot13|rot_13|zlib|bz2)$/;
const stringPrefix = /(?<![\w])([rRbBuUfF]{0,2})$/;

function closingQuote(text: string, from: number, quote: string): number {
  for (let index = from; index < text.length; index++) {
    if (text.startsWith(quote, index)) return index;
    if (text[index] === "\\") index++;
    else if (text[index] === "\n" && quote.length === 1) return -1;
  }
  return -1;
}

function maskComment(text: string, out: string[], start: number): number {
  let index = start;
  for (; index < text.length && text[index] !== "\n"; index++) out[index] = " ";
  return index - 1;
}

function maskCode(text: string, out: string[], from: number, untilBrace: boolean): number {
  let depth = 0;
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (untilBrace && depth === 0 && char === "}") return index;
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (char === "'" || char === '"') index = maskString(text, out, index);
    else if (char === "#") index = maskComment(text, out, index);
  }
  return text.length;
}

function maskString(text: string, out: string[], start: number): number {
  const quote = text.startsWith(text[start].repeat(3), start) ? text[start].repeat(3) : text[start];
  const prefix = (text.slice(Math.max(0, start - 3), start).match(stringPrefix)?.[1] ?? "").toLowerCase();
  const body = start + quote.length;
  if (!prefix.includes("f")) {
    const end = closingQuote(text, body, quote);
    if (end < 0) return start;
    if (!encodingName.test(text.slice(body, end))) for (let index = body; index < end; index++) out[index] = " ";
    return end + quote.length - 1;
  }
  for (let index = body; index < text.length; index++) {
    if (text.startsWith(quote, index)) return index + quote.length - 1;
    if (quote.length === 1 && text[index] === "\n") return start;
    if (text[index] === "\\") {
      out[index] = out[index + 1] = " ";
      index++;
    } else if ((text[index] === "{" || text[index] === "}") && text[index + 1] === text[index]) {
      out[index] = out[index + 1] = " ";
      index++;
    } else if (text[index] === "{") index = maskCode(text, out, index + 1, true);
    else out[index] = " ";
  }
  return start;
}

function blankLiterals(text: string): string {
  const out = [...text];
  maskCode(text, out, 0, false);
  return out.join("");
}

const usesDecoded = (text: string, names: Set<string>) => decodeCall.test(text) || (text.match(/\w+/g) ?? []).some((word) => names.has(word));

function topLevelEnds(text: string): number[] {
  const ends: number[] = [];
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && (char === ";" || char === "\n")) ends.push(index);
  }
  return ends;
}

function decodedNames(text: string): Set<string> {
  const aliases = [...text.matchAll(/\b([\w.]+)\s+as\s+(\w+)/g)].filter((match) => decodeCall.test(match[1]));
  const names = new Set(aliases.map((match) => match[2]));
  const ends = topLevelEnds(text);
  const assignments = [...text.matchAll(/(?<![.\w])(\w+)\s*=(?!=)/g)];
  let next = 0;
  assignments.forEach((match, index) => {
    const start = match.index + match[0].length;
    while (next < ends.length && ends[next] < start) next++;
    const end = Math.min(ends[next] ?? text.length, assignments[index + 1]?.index ?? text.length);
    if (usesDecoded(text.slice(start, end), names)) names.add(match[1]);
  });
  return names;
}

function runsDecodedText(program: string): boolean {
  const text = blankLiterals(program);
  if (!decodeCall.test(text)) return false;
  const names = decodedNames(text);
  return [...text.matchAll(runCall)].some((match) => usesDecoded(executedArgument(text, match), names));
}

type Inline = { index: number; text: string };
type InterpreterArgs = { inline: Inline[]; operands: number; module: boolean };

const djangoEntry = /(?:^|\/)manage\.py$|^(?:-m)?django$/;

function djangoShellCommand(args: string[], from: number): Inline[] {
  if (!djangoEntry.test(args[from] ?? "") || args[from + 1] !== "shell") return [];
  return args.flatMap((arg, index) => {
    if (index <= from + 1) return [];
    if (arg === "-c" || arg === "--command") return [{ index: index + 1, text: args[index + 1] ?? "" }];
    const attached = arg.match(/^(?:--command=|-c)(.+)$/s);
    return attached ? [{ index, text: attached[1] }] : [];
  }).slice(-1);
}

function interpreterArgs({ args }: Command): InterpreterArgs {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { inline: djangoShellCommand(args, index + 1), operands: index + 1, module: false };
    if (arg === "-" || !arg.startsWith("-")) return { inline: djangoShellCommand(args, index), operands: index, module: false };
    if (valuedLong.has(arg)) index++;
    if (arg.startsWith("--")) continue;
    const letter = [...arg.slice(1)].findIndex((char) => char === "c" || char === "m" || valuedLetters.includes(char)) + 1;
    if (letter === 0) continue;
    const attached = arg.slice(letter + 1);
    if (arg[letter] === "c") return { inline: [attached ? { index, text: attached } : { index: index + 1, text: args[index + 1] ?? "" }], operands: args.length, module: false };
    if (arg[letter] === "m") {
      const module = attached ? index : index + 1;
      if (args[module] === "django" || attached === "django") return { inline: djangoShellCommand([...args.slice(0, module), "django", ...args.slice(module + 1)], module), operands: module, module: false };
      return { inline: [], operands: args.length, module: true };
    }
    if (!attached) index++;
  }
  return { inline: [], operands: args.length, module: false };
}

function inlineProgram(command: Command): string | undefined {
  return interpreterArgs(command).inline[0]?.text;
}

const standardStream = /^['"]?\/dev\/(?:stdin|stdout|fd\/[01])['"]?$/;
const stdinFromFile = (command: Command) => command.redirects.some((raw) => {
  const target = raw.match(/^0?<(?![<&>])\s*(.*)$/s)?.[1];
  return target !== undefined && !standardStream.test(target);
});
const writesOutput = (command: Command) => command.outputs.some((target) => !standardStream.test(target));

function readsProgramFromStdin(command: Command): boolean {
  if (shells.has(command.name)) {
    const input = shellInput(command);
    return input !== undefined && "stdin" in input;
  }
  if (!interpreter.test(command.name)) return false;
  const { inline, operands, module } = interpreterArgs(command);
  if (inline.length > 0 || module) return false;
  const [first, second] = command.args.slice(operands);
  return first === undefined || first === "-" || (djangoEntry.test(first) && second === "shell");
}

function programOf(pipeline: Command[], index: number): string {
  const command = pipeline[index];
  const inline = inlineProgram(command);
  if (inline !== undefined) return inline;
  if (!readsProgramFromStdin(command) || stdinFromFile(command)) return "";
  return command.stdin?.body ?? output(pipeline, index - 1) ?? "";
}

const decodeFlag = (arg: string, letters: string) => arg === "--decode" || new RegExp(`^-[A-Za-z]*[${letters}][A-Za-z]*$`).test(arg);

function ownProgram(command: Command): string {
  const inline = inlineProgram(command);
  if (inline !== undefined) return inline;
  return readsProgramFromStdin(command) && !stdinFromFile(command) ? command.stdin?.body ?? "" : "";
}

function decodes(command: Command): boolean {
  const { name, args } = command;
  if (["base64", "base32", "basenc", "gbase64"].includes(name)) return args.some((arg) => decodeFlag(arg, "dD"));
  if (name === "xxd") return args.some((arg) => decodeFlag(arg, "r"));
  if (name === "openssl") return args.includes("-d") && args.some((arg) => ["base64", "-base64", "-a", "-A"].includes(arg));
  if (!interpreter.test(name)) return false;
  return (args.includes("-m") && args.includes("base64") && args.some((arg) => decodeFlag(arg, "du"))) || decodeCall.test(blankLiterals(ownProgram(command)));
}

const pipelineDecodes = (program: string) => pipelinesIn(program).flat().some(decodes);

const searchTools = new Set(["grep", "egrep", "fgrep", "rg"]);
const silentFlags = new Set(["--quiet", "--silent", "--count", "--files-with-matches", "--files-without-match"]);
const searchValued = new Set(["-e", "-f", "-m", "-A", "-B", "-C", "--regexp", "--file", "--max-count"]);

function forwardsNothing({ name, args }: Command): boolean {
  if (!searchTools.has(name)) return false;
  const quietLetter = name === "rg" ? /^-[A-Za-z]*[qcl][A-Za-z]*$/ : /^-[A-Za-z]*[qclL][A-Za-z]*$/;
  for (let index = 0; index < args.length && args[index] !== "--"; index++) {
    const arg = args[index];
    if (searchValued.has(arg)) index++;
    else if (silentFlags.has(arg) || quietLetter.test(arg)) return true;
  }
  return false;
}

function pipesDecodedIntoInterpreter(pipeline: Command[]): boolean {
  let reachesProgram = false;
  for (let index = pipeline.length - 2; index >= 0; index--) {
    const next = pipeline[index + 1];
    const passes = !writesOutput(pipeline[index]) && !forwardsNothing(pipeline[index]) && !ignoresStdin.has(next.name) && !next.stdin && !stdinFromFile(next);
    reachesProgram = passes && (readsProgramFromStdin(next) || reachesProgram);
    if (reachesProgram && decodes(pipeline[index])) return true;
  }
  return false;
}

const isRunner = (name: string) => shells.has(name) || interpreter.test(name) || ["eval", "source", "."].includes(name);

function programArgumentIndexes(command: Command): number[] {
  if (!interpreter.test(command.name)) return Array.from({ length: lastProgramArgument(command) + 1 }, (_, index) => index);
  const { inline, operands } = interpreterArgs(command);
  return inline.length > 0 ? inline.map(({ index }) => index) : [operands];
}

function programSubstitutions(command: Command): string[] {
  const named = /[$`]/.test(command.name) ? command.leadingSubstitutions : [];
  if (!isRunner(command.name)) return named;
  const fromArgs = programArgumentIndexes(command).flatMap((index) => command.argSubstitutions[index] ?? []);
  const fromStdin = command.stdin && readsProgramFromStdin(command) ? command.stdin.substitutions : [];
  return [...named, ...fromArgs, ...fromStdin];
}

function opaqueRuns(command: Command, depth: number): boolean {
  const first = command.args.findIndex((arg) => isRunner(basename(arg)) || dataTools.has(basename(arg)));
  if (first >= 0 && !isRunner(basename(command.args[first]))) return false;
  const programs = first >= 0 ? [command.rawArgs.slice(first).join(" ")] : command.args.filter((arg) => /\s/.test(arg));
  return programs.some((program) => {
    try {
      return runsEncodedCode(program, depth + 1);
    } catch {
      return false;
    }
  });
}

function runsEncodedCode(program: string, depth: number): boolean {
  if (depth > maxDepth) return false;
  const pipelines = pipelinesIn(program);
  if (pipelines.some(pipesDecodedIntoInterpreter)) return true;
  return pipelines.some((pipeline) => pipeline.some((command, index) => {
    if (programSubstitutions(command).some(pipelineDecodes)) return true;
    if (interpreter.test(command.name)) return runsDecodedText(programOf(pipeline, index));
    if (isRunner(command.name) || dataTools.has(command.name) || command.name === "") return false;
    return opaqueRuns(command, depth);
  }));
}

export function encodedCodeRisk(command: string, person: string): string | undefined {
  return runsEncodedCode(command, 0) ? encodedCodeReason(person) : undefined;
}

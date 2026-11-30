import { basename } from "node:path";
import { lastProgramArgument } from "./download.ts";
import { output, pipelinesIn, shellInput, shells, type Command } from "./shell-words.ts";

type Options = { inline: string; valued: string; valuedLong: string[]; stopsAtInline: boolean; lastInlineWins?: true };

const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|perl|ruby|php|pwsh)$/;
const nodeValuedOptions = [
  "--require", "--import", "--loader", "--experimental-loader", "--conditions", "-C", "--input-type", "--env-file", "--preload",
  "--icu-data-dir", "--title", "--redirect-warnings", "--diagnostic-dir", "--report-dir", "--report-directory", "--report-filename",
  "--report-signal", "--openssl-config", "--tls-cipher-list", "--tls-keylog", "--disable-warning", "--dns-result-order",
  "--cpu-prof-dir", "--cpu-prof-name", "--heap-prof-dir", "--heap-prof-name", "--heapsnapshot-signal", "--unhandled-rejections",
  "--trace-event-categories", "--trace-event-file-pattern", "--watch-path", "--snapshot-blob", "--secure-heap", "--secure-heap-min",
  "--localstorage-file", "--max-http-header-size", "--use-largepages", "--inspect-publish-uid", "--experimental-config-file",
  "--env-file-if-exists", "--inspect-port", "--debug-port",
];
const inlineFlags = new Set(["--eval", "--print", "--command", "-Command"]);
const noOptions: Options = { inline: "", valued: "", valuedLong: [], stopsAtInline: false };
const optionsByFamily: [RegExp, Options][] = [
  [/^(?:python|pypy)/, { inline: "c", valued: "WXm", valuedLong: ["--check-hash-based-pycs"], stopsAtInline: true }],
  [/^(?:node|bun)$/, { inline: "ep", valued: "r", valuedLong: nodeValuedOptions, stopsAtInline: false, lastInlineWins: true }],
  [/^perl$/, { inline: "eE", valued: "IM", valuedLong: [], stopsAtInline: false }],
  [/^ruby$/, { inline: "e", valued: "rI", valuedLong: [], stopsAtInline: false }],
  [/^php$/, { inline: "r", valued: "dc", valuedLong: [], stopsAtInline: true }],
  [/^pwsh$/, { inline: "c", valued: "", valuedLong: [], stopsAtInline: true }],
];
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
  String.raw`\bBuffer\s*\.\s*from\s*\([^)]*['"](?:base64|base64url|hex)['"]`,
  String.raw`\batob\s*\(`,
  String.raw`\b(?:strict_|urlsafe_)?decode64\b`,
  String.raw`\b(?:decode_base64|base64_decode|hex2bin|gzinflate|gzuncompress|str_rot13)\b`,
].join("|"));
const subprocessRun = /^subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)\b/;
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

function shellProgramOf(args: string[]): string {
  if (!args.some((arg) => /^\s*shell\s*=\s*True\b/.test(arg))) return "";
  const keyword = args.find((arg) => /^\s*args\s*=/.test(arg))?.replace(/^\s*args\s*=/, "");
  const program = (keyword ?? args.find((arg) => !/^\s*\w+\s*=(?!=)/.test(arg)) ?? "").trimStart();
  return /^[[(]/.test(program) ? callArguments(program, 1)[0] : program;
}

function executedArgument(text: string, match: RegExpExecArray): string {
  const start = match.index + match[0].length;
  if (!match[0].endsWith("(")) return text.slice(start).split(/[;\n]/)[0];
  const args = callArguments(text, start);
  if (/Function\s*\($/.test(match[0])) return args.join(",");
  return subprocessRun.test(match[0]) ? shellProgramOf(args) : args[0];
}

const literal = /("""|''')[\s\S]*?\1|(['"])(?:\\.|(?!\2)[^\\\n])*\2/g;
const encodingName = /^(['"])(?:base64|base64url|hex|rot13|rot_13|zlib|bz2)\1$/;
const formatPrefix = /(?<![\w])(?:[fF][rR]?|[rR][fF])$/;

function blankOutsideFields(quoted: string): string {
  const chars = [...quoted];
  let depth = 0;
  for (let index = 1; index < chars.length - 1; index++) {
    const char = chars[index];
    if (depth === 0 && char === "{" && chars[index + 1] === "{") {
      chars[index] = chars[index + 1] = " ";
      index++;
    } else if (char === "{") depth++;
    else if (char === "}" && depth > 0) depth--;
    else if (depth === 0) chars[index] = " ";
  }
  return chars.join("");
}

const blankLiterals = (text: string): string =>
  text.replace(literal, (quoted: string, ...rest: unknown[]) => {
    if (encodingName.test(quoted)) return quoted;
    const offset = rest.at(-2) as number;
    if (formatPrefix.test(text.slice(Math.max(0, offset - 2), offset))) {
      return quoted[0] + blankLiterals(blankOutsideFields(quoted).slice(1, -1)) + quoted[quoted.length - 1];
    }
    return quoted[0] + " ".repeat(quoted.length - 2) + quoted[0];
  });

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
  const names = new Set([...text.matchAll(/\b\w*decode\w*\s+as\s+(\w+)/g)].map((match) => match[1]));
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

function djangoShellCommand(args: string[], from: number): Inline[] {
  if (!/manage\.py$/.test(args[from] ?? "") || args[from + 1] !== "shell") return [];
  return args.flatMap((arg, index) => {
    if (index <= from + 1) return [];
    if (arg === "-c" || arg === "--command") return [{ index: index + 1, text: args[index + 1] ?? "" }];
    const attached = arg.match(/^(?:--command=|-c)(.+)$/s);
    return attached ? [{ index, text: attached[1] }] : [];
  }).slice(-1);
}

function interpreterArgs(command: Command): InterpreterArgs {
  const options = optionsByFamily.find(([family]) => family.test(command.name))?.[1] ?? noOptions;
  const parsed = parseInterpreterArgs(command, options);
  return options.lastInlineWins ? { ...parsed, inline: parsed.inline.slice(-1) } : parsed;
}

function parseInterpreterArgs({ name, args }: Command, options: Options): InterpreterArgs {
  const inline: Inline[] = [];
  const opensInline = (arg: string) =>
    inlineFlags.has(arg) || /^--(?:eval|print)=/.test(arg) || (/^-[A-Za-z]+$/.test(arg) && [...arg.slice(1)].every((char) => options.inline.includes(char)));
  const takeNext = (index: number) => {
    if (options.lastInlineWins && opensInline(args[index + 1] ?? "")) return index;
    inline.push({ index: index + 1, text: args[index + 1] ?? "" });
    return index + 1;
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (inline.length > 0 && options.stopsAtInline) break;
    if (arg === "--") return { inline, operands: index + 1, module: false };
    if (arg === "-" || !arg.startsWith("-")) return { inline: [...inline, ...djangoShellCommand(args, index)], operands: index, module: false };
    const assigned = arg.match(/^(--\w+)=(.*)$/s);
    if (assigned && inlineFlags.has(assigned[1])) inline.push({ index, text: assigned[2] });
    else if (inlineFlags.has(arg)) index = takeNext(index);
    else if (options.valuedLong.includes(arg)) index++;
    if (arg.startsWith("--") || inlineFlags.has(arg)) continue;
    const letter = [...arg.slice(1)].findIndex((char) => options.inline.includes(char) || options.valued.includes(char)) + 1;
    if (letter === 0) continue;
    const attached = arg.slice(letter + 1);
    if (options.inline.includes(arg[letter])) {
      if (attached && !(options.lastInlineWins && [...attached].every((char) => options.inline.includes(char)))) inline.push({ index, text: attached });
      else index = takeNext(index);
    } else if (arg[letter] === "m" && /^(?:python|pypy)/.test(name)) return { inline, operands: args.length, module: true };
    else if (!attached) index++;
  }
  return { inline, operands: args.length, module: false };
}

function inlineProgram(command: Command): string | undefined {
  const { inline } = interpreterArgs(command);
  return inline.length > 0 ? inline.map(({ text }) => text).join("\n") : undefined;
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
  return first === undefined || first === "-" || (/manage\.py$/.test(first) && second === "shell");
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

const silentFlags = new Set(["--quiet", "--silent", "--count", "--files-with-matches", "--files-without-match"]);
const forwardsNothing = ({ name, args }: Command) =>
  ["grep", "egrep", "fgrep", "rg"].includes(name) && args.some((arg) => silentFlags.has(arg) || /^-[A-Za-z]*[qclL][A-Za-z]*$/.test(arg));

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

const quoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

function opaqueRuns(command: Command, depth: number): boolean {
  const first = command.args.findIndex((arg) => isRunner(basename(arg)) || dataTools.has(basename(arg)));
  if (first >= 0 && !isRunner(basename(command.args[first]))) return false;
  const programs = first >= 0 ? [command.args.slice(first).map(quoted).join(" ")] : command.args.filter((arg) => /\s/.test(arg));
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

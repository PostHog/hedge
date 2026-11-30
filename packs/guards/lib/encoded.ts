import { basename } from "node:path";
import { programSubstitutions, readsProgramFromStdin } from "./download.ts";
import { output, pipelinesIn, shells, type Command } from "./shell-words.ts";

const interpreter = /^(?:python[\d.]*|pypy[\d.]*|node|bun|deno|perl|ruby|php|pwsh)$/;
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
  String.raw`(?<![.\w])(?:exec|eval|execfile)\s*\(`,
  String.raw`(?<![.\w$-])eval\s+[\w$]`,
  String.raw`(?<![.\w])compile\s*\(`,
  String.raw`\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)\s*\(`,
  String.raw`\b(?:new\s+)?Function\s*\(`,
  String.raw`\b(?:runInThisContext|runInNewContext|runInContext|execSync|execFileSync|spawnSync|instance_eval|class_eval|module_eval)\b`,
  String.raw`(?<![.\w])(?:system|passthru|shell_exec|popen)\s*\(`,
].join("|"));
const maxDepth = 4;

export const encodedCodeReason = (person: string) => "Hedge blocked this command: it decodes encoded text and runs it as code. "
  + "Security scanners report that as an attack, and nobody can read what ran. "
  + "Write the script to a named file outside the repository and run it by path, such as "
  + "`python manage.py shell < ~/scratch/check.py` or `python3 ~/scratch/check.py`. "
  + "When the check works like an end-to-end test, write a committed test instead. "
  + "Decoding data that you do not run, such as `base64 -d > image.png`, is fine. "
  + `If you are not sure, stop and ask ${person}.`;

const runsDecodedText = (text: string) => decodeCall.test(text) && runCall.test(text);

const decodeFlag = (arg: string, letters: string) => arg === "--decode" || new RegExp(`^-[A-Za-z]*[${letters}][A-Za-z]*$`).test(arg);

function decodes(command: Command): boolean {
  const { name, args } = command;
  if (["base64", "base32", "basenc", "gbase64"].includes(name)) return args.some((arg) => decodeFlag(arg, "dD"));
  if (name === "xxd") return args.some((arg) => decodeFlag(arg, "r"));
  if (name === "openssl") return args.includes("-d") && args.some((arg) => ["base64", "-base64", "-a", "-A"].includes(arg));
  if (!interpreter.test(name)) return false;
  return (args.includes("-m") && args.includes("base64") && args.some((arg) => decodeFlag(arg, "du"))) || decodeCall.test(args.join(" "));
}

const pipelineDecodes = (program: string) => pipelinesIn(program).flat().some(decodes);

const isDjangoShell = ({ name, args }: Command) => interpreter.test(name) && args.includes("shell") && !args.some((arg) => arg === "-c" || arg.startsWith("--command"));

const readsCodeFromStdin = (command: Command) => readsProgramFromStdin(command) || isDjangoShell(command)
  || (interpreter.test(command.name) && command.args.includes("-"));

function pipesDecodedIntoInterpreter(pipeline: Command[]): boolean {
  const decoder = pipeline.findIndex(decodes);
  return decoder >= 0 && pipeline.slice(decoder + 1).some(readsCodeFromStdin);
}

function runsDecodedSubstitution(command: Command): boolean {
  if (/[$`]/.test(command.name) && command.leadingSubstitutions.some(pipelineDecodes)) return true;
  const runner = shells.has(command.name) || interpreter.test(command.name) || ["eval", "source", "."].includes(command.name);
  return runner && programSubstitutions(command).some(pipelineDecodes);
}

function runsDecodedFile(pipelines: Command[][]): boolean {
  const decoded = new Set<string>();
  for (const pipeline of pipelines) {
    for (const { name, args } of pipeline) {
      const operand = args.find((arg) => !arg.startsWith("-"));
      if (decoded.has(basename(name))) return true;
      if ((shells.has(name) || interpreter.test(name) || name === "source" || name === ".") && operand && decoded.has(basename(operand))) return true;
    }
    if (pipeline.some(decodes)) for (const file of pipeline.at(-1)?.outputs ?? []) decoded.add(basename(file));
  }
  return false;
}

function codeTextOf(pipeline: Command[], index: number): string {
  const command = pipeline[index];
  return [...command.args, command.stdin?.body ?? output(pipeline, index - 1) ?? ""].join("\n");
}

function opaqueRuns(command: Command, depth: number): boolean {
  if (runsDecodedText(command.args.join("\n"))) return true;
  return command.args.some((arg) => /\s/.test(arg) && reparsedRuns(arg, depth));
}

function reparsedRuns(arg: string, depth: number): boolean {
  try {
    return runsEncodedCode(arg, depth + 1);
  } catch {
    return false;
  }
}

function runsEncodedCode(program: string, depth: number): boolean {
  if (depth > maxDepth) return false;
  const pipelines = pipelinesIn(program);
  if (pipelines.some(pipesDecodedIntoInterpreter) || runsDecodedFile(pipelines)) return true;
  return pipelines.some((pipeline) => pipeline.some((command, index) => {
    if (runsDecodedSubstitution(command)) return true;
    if (interpreter.test(command.name)) return runsDecodedText(codeTextOf(pipeline, index));
    if (shells.has(command.name) || dataTools.has(command.name) || command.name === "") return false;
    return opaqueRuns(command, depth);
  }));
}

export function encodedCodeRisk(command: string, person: string): string | undefined {
  return runsEncodedCode(command, 0) ? encodedCodeReason(person) : undefined;
}

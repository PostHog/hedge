import { basename } from "node:path";

export type Scope = { parent?: Scope; chdir?: string; loops?: true };

export type Command = {
  name: string;
  args: string[];
  env: ReadonlyMap<string, string>;
  substitutions: string[];
  leadingSubstitutions: string[];
  argSubstitutions: string[][];
  stdin?: { body: string; substitutions: string[]; expands?: boolean };
  argExpands: boolean[];
  fromExpansion: boolean;
  outputs: string[];
  writes: string[];
  redirects: string[];
  redirectTargets: string[];
  bare: string[];
  rawName: string;
  rawArgs: string[];
  rawPrefix: string[];
  prefix: string[];
  wrappers?: string[];
  definesFunction?: true;
  keywords: string[];
  processSubstitutions: string[];
  inLoop: boolean;
  /** A loop inside the command's own subshell may repeat it, so a `cd` carries over to the next pass. */
  loopInScope: boolean;
  tested: boolean;
  after?: string;
  afterAt?: number;
  scope: Scope;
  chdir?: string;
  heavy?: true;
};

type Context = { env: ReadonlyMap<string, string>; inLoop: boolean; scope?: Scope; expands?: boolean; heavy?: true };
type Word = { text: string; raw: string; bare: string; substitutions: string[]; processes: string[]; expands: boolean };
type Heredoc = { delimiter: string; literal: boolean; stripTabs: boolean; body: string; substitutions: string[]; expands?: boolean };
type Token = { word: Word } | { operator: string; at: number } | { heredoc: Heredoc } | { herestring: true };

export const shellTools = new Set(["Bash", "exec_command", "shell", "shell_command", "local_shell"]);

const shellWord = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export function shellCommand(input: Record<string, unknown> = {}) {
  const command = input.command ?? input.cmd;
  if (Array.isArray(command)) return command.length === 3 && /(?:^|\/)(?:ba)?sh$/.test(String(command[0])) && /^-l?c$/.test(String(command[1])) ? String(command[2]) : command.map((word) => shellWord(String(word))).join(" ");
  return typeof command === "string" ? command : "";
}

export const nulWordReason = "Hedge blocked this command: a word in it holds a NUL character, such as `$'\\0'` decodes to. Bash cuts the word at the NUL, so the guards cannot tell which command or flag runs. Write the command without the NUL.";
export const ansiEscapeReason = "Hedge blocked this command: a `$'…'` quote in it uses `\\c`, `\\u`, `\\U` or `\\x{…}`, or escapes bytes that are not whole UTF-8 characters. Bash versions and locales read these differently, so the guards cannot tell which words run. Write the text without these escapes.";
export const localeQuoteReason = "Hedge blocked this command: it uses `$\"…\"` quoting, which Bash translates by the locale, so the guards cannot tell which words run. Use plain double quotes.";
class ShellRefusal extends Error {}
const refuse = (reason: string): never => { throw new ShellRefusal(reason); };

export function shellRefusal(program: string): string | undefined {
  if (program.includes("\0")) return nulWordReason;
  try { pipelinesIn(program); } catch (error) { if (error instanceof ShellRefusal) return error.message; }
  return undefined;
}

export const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const maxDepth = 8;
const maxExpansionDepth = 64;
const checkExpansionDepth = (level: number) => {
  if (level > maxExpansionDepth) throw new Error("too many nested shell expansions");
};
const operators = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")", "\n"];
const keywords = new Set(["then", "do", "else", "elif", "if", "!", "{", "while", "until"]);
const declarations = new Set(["export", "declare", "typeset", "readonly", "local"]);
const loops = new Set(["for", "select", "while", "until"]);
const tests = new Set(["if", "elif", "while", "until"]);
const assignment = /^([A-Za-z_]\w*)=(.*)$/s;
const redirect = /^(\d+|&)?(>>|>\||>&|<&|<>|>|<)(?!\()/;
const wrappers: Record<string, { valued: string[]; operands?: number; chdir?: string[] }> = {
  sudo: { chdir: ["-D", "--chdir"], valued: ["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user"] },
  doas: { valued: ["-u", "-C"] },
  env: { chdir: ["-C", "--chdir"], valued: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-a", "--argv0"] },
  nice: { valued: ["-n", "--adjustment"] },
  ionice: { valued: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"] },
  timeout: { valued: ["-s", "--signal", "-k", "--kill-after"], operands: 1 },
  time: { valued: ["-f", "--format", "-o", "--o", "--ou", "--out", "--outp", "--outpu", "--output"] },
  exec: { valued: ["-a"] },
  stdbuf: { valued: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  caffeinate: { valued: ["-t", "-w"] },
  nohup: { valued: [] },
  setsid: { valued: [] },
  command: { valued: [] },
  builtin: { valued: [] },
};

const runsAfterDashes: Record<string, string> = { flox: "activate" };
const heavyValued = new Set(["--unit", "--service", "--stop"]);

function afterHeavy(texts: string[], index: number): number {
  let at = index + 2;
  while (at < texts.length) {
    const word = texts[at]!;
    if (heavyValued.has(word)) at += 2;
    else if (word === "--holders") at += 1;
    else if (word !== "--" && (word.startsWith("-") || /[$`*?[{]/.test(word)) && texts.includes("--", at)) at = texts.indexOf("--", at);
    else break;
  }
  return texts[at] === "--" ? at + 1 : at;
}

const unclosed = (what: string) => new Error(`it has ${what} that does not close`);
const wordBreak = /[\s;&|()]/;

function arithmeticEnd(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  throw unclosed("a (( arithmetic");
}

const reservedWords = ["then", "do", "else", "elif", "if", "while", "until", "{", "!", "time"];

function parenEnd(text: string, open: number, level = 0): number {
  checkExpansionDepth(level);
  if (text[open + 1] === "(") return arithmeticEnd(text, open);
  let depth = 0;
  let cases = 0;
  let atWordStart = true;
  let atCommandStart = true;
  const pending: Heredoc[] = [];
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    const startsWord = (word: string) => atWordStart && text.startsWith(word, index) && wordBreak.test(text[index + word.length] ?? " ");
    const keyword = atCommandStart ? reservedWords.find(startsWord) : undefined;
    if (keyword) {
      index += keyword.length - 1;
      atWordStart = false;
      continue;
    }
    if (char === "\\") index++;
    else if (char === "'") index = quoteEnd(text, index + 1, "'");
    else if (char === '"') index = doubleQuoted(text, index + 1, true, level + 1).end;
    else if (char === "`") index = quoteEnd(text, index + 1, "`");
    else if (pairedDollar(text, index) >= 0) index = pairedDollar(text, index);
    else if (char === "$" && text[quoteAfterDollar(text, index)] === "'") index = ansiQuoteEnd(text, quoteAfterDollar(text, index) + 1);
    else if (char === "$" && text[index + 1] === "{") index = braceEnd(text, index + 2, false, level + 1).end;
    else if (char === "#" && atWordStart) {
      const newline = text.indexOf("\n", index);
      index = (newline < 0 ? text.length : newline) - 1;
    } else if (text.startsWith("<<<", index)) index += 2;
    else if (text.startsWith("<<", index)) {
      const stripTabs = text[index + 2] === "-";
      const { delimiter, literal, end } = readDelimiter(text, index + (stripTabs ? 3 : 2));
      pending.push({ delimiter, literal, stripTabs, body: "", substitutions: [] });
      index = end - 1;
    } else if (char === "\n" && pending.length > 0) index = readBodies(text, index + 1, pending, true, level + 1) - 1;
    else if (char === "(" && text[index + 1] === "(" && depth > 0) index = arithmeticEnd(text, index);
    else if (atCommandStart && startsWord("case")) {
      cases++;
      index += 3;
    } else if (atCommandStart && startsWord("esac")) {
      cases = Math.max(0, cases - 1);
      index += 3;
    } else if (char === "(") depth++;
    else if (char === ")" && depth === 1 && cases > 0) {
      atWordStart = true;
      atCommandStart = true;
      continue;
    } else if (char === ")" && --depth === 0) return index;
    atWordStart = wordBreak.test(char);
    if (/[;&|(\n]/.test(char)) atCommandStart = true;
    else if (!/\s/.test(char)) atCommandStart = false;
  }
  throw unclosed("a $( or ( group");
}

function quoteEnd(text: string, start: number, quote: string): number {
  for (let index = start; index < text.length; index++) {
    if (text[index] === "\\" && quote !== "'") index++;
    else if (text[index] === quote) return index;
  }
  throw unclosed(`a ${quote} quote`);
}

const ansiEscapes: Record<string, number> = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "'": 39, '"': 34, "?": 63 };

function ansiDecoded(body: string): string {
  const bytes = new TextEncoder().encode(body);
  const char = (index: number) => String.fromCharCode(bytes[index] ?? 0);
  const digit = (index: number, base: 8 | 16) => (base === 8 ? /[0-7]/ : /[0-9A-Fa-f]/).test(char(index)) ? parseInt(char(index), base) : -1;
  const decoded: number[] = [];
  let at = 0;
  while (at < bytes.length) {
    const byte = bytes[at++];
    if (byte !== 92 || at === bytes.length) {
      decoded.push(byte);
      continue;
    }
    const kind = char(at);
    const escape = bytes[at++];
    if (kind in ansiEscapes) decoded.push(ansiEscapes[kind]);
    else if (/[cuU]/.test(kind) || (kind === "x" && char(at) === "{")) refuse(ansiEscapeReason);
    else if (digit(at - 1, 8) >= 0) {
      let value = digit(at - 1, 8);
      for (let more = 2; more > 0 && digit(at, 8) >= 0; more--) value = value * 8 + digit(at++, 8);
      decoded.push(value & 255);
    } else if (kind === "x" && digit(at, 16) >= 0) {
      let value = digit(at++, 16);
      if (digit(at, 16) >= 0) value = value * 16 + digit(at++, 16);
      decoded.push(value);
    } else decoded.push(92, escape);
  }
  if (decoded.includes(0)) refuse(nulWordReason);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(decoded));
  } catch {
    return refuse(ansiEscapeReason);
  }
}

function pairedDollar(text: string, index: number): number {
  let at = index + 1;
  while (text.startsWith("\\\n", at)) at += 2;
  return text[index] === "$" && text[at] === "$" ? at : -1;
}

function quoteAfterDollar(text: string, index: number): number {
  let at = index + 1;
  while (text.startsWith("\\\n", at)) at += 2;
  return text[index] === "$" && (text[at] === "'" || text[at] === '"') ? at : -1;
}

function dollarQuoteEnd(text: string, index: number): { body: string; end: number } {
  const open = quoteAfterDollar(text, index);
  if (text[open] === '"') refuse(localeQuoteReason);
  const end = ansiQuoteEnd(text, open + 1);
  return { body: ansiDecoded(text.slice(open + 1, end)), end };
}

function ansiQuoteEnd(text: string, start: number): number {
  for (let index = start; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === "'") return index;
  }
  throw unclosed("a $' quote");
}

const backtickProgram = (inner: string) => inner.replace(/\\([`\\$])/g, "$1");

function braceEnd(text: string, start: number, inDoubleQuotes: boolean, level = 0): { end: number; programs: string[] } {
  checkExpansionDepth(level);
  const programs: string[] = [];
  for (let index = start; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === "}") return { end: index, programs };
    else if (text[index] === '"') {
      const quoted = doubleQuoted(text, index + 1, true, level + 1);
      programs.push(...quoted.substitutions);
      index = quoted.end;
    } else if (pairedDollar(text, index) >= 0) index = pairedDollar(text, index);
    else if (!inDoubleQuotes && quoteAfterDollar(text, index) >= 0) index = dollarQuoteEnd(text, index).end;
    else if (text[index] === "'" && inDoubleQuotes) throw new Error("a single quote inside ${…} inside double quotes, which shells read differently");
    else if (text[index] === "'") index = quoteEnd(text, index + 1, "'");
    else {
      const found = expansion(text, index, inDoubleQuotes, level + 1);
      if (found) {
        programs.push(...found.programs);
        index = found.end;
      }
    }
  }
  throw unclosed("a ${");
}

const parameterStart = /[\w@*#?$!{(-]/;
const outerSite = /[$`]/;
const startsParameter = (text: string, index: number) => {
  let at = index + 1;
  while (text.startsWith("\\\n", at)) at += 2;
  return text[index] === "$" && parameterStart.test(text[at] ?? "");
};
const programsInside = (inner: string, level = 0) => doubleQuoted(inner, 0, false, level).substitutions;

function expansion(text: string, index: number, inDoubleQuotes: boolean, level = 0): { end: number; programs: string[] } | undefined {
  if (text[index] === "`") {
    const end = quoteEnd(text, index + 1, "`");
    return { end, programs: [backtickProgram(text.slice(index + 1, end))] };
  }
  if (text[index] !== "$") return undefined;
  checkExpansionDepth(level);
  if (text.startsWith("$((", index)) {
    const end = parenEnd(text, index + 1, level + 1);
    return { end, programs: programsInside(text.slice(index + 3, end - 1), level + 1) };
  }
  if (text[index + 1] === "(") {
    const end = parenEnd(text, index + 1, level + 1);
    return { end, programs: [text.slice(index + 2, end)] };
  }
  if (text[index + 1] === "{") return braceEnd(text, index + 2, inDoubleQuotes, level + 1);
  return undefined;
}

function doubleQuoted(text: string, start: number, stopAtQuote: boolean, level = 0) {
  checkExpansionDepth(level);
  let value = "";
  const substitutions: string[] = [];
  let expands = false;
  let index = start;
  for (; index < text.length; index++) {
    const char = text[index];
    if (stopAtQuote && char === '"') break;
    if (char === "\\" && /[$`"\\\n]/.test(text[index + 1] ?? "")) {
      if (text[index + 1] !== "\n") value += text[index + 1];
      index++;
      continue;
    }
    const found = expansion(text, index, true, level + 1);
    if (found || startsParameter(text, index)) expands = true;
    if (found) {
      substitutions.push(...found.programs);
      value += text.slice(index, found.end + 1);
      index = found.end;
    } else value += char;
  }
  if (stopAtQuote && index >= text.length) throw unclosed('a " quote');
  return { value, substitutions, expands, end: index };
}

function readDelimiter(text: string, start: number) {
  let index = start;
  while (text[index] === " " || text[index] === "\t") index++;
  let delimiter = "";
  let literal = false;
  for (; index < text.length && !/[\s;&|()<>]/.test(text[index]); index++) {
    const char = text[index];
    if (pairedDollar(text, index) >= 0) {
      delimiter += "$$";
      index = pairedDollar(text, index);
    } else if (quoteAfterDollar(text, index) >= 0) {
      const quoted = dollarQuoteEnd(text, index);
      delimiter += quoted.body;
      literal = true;
      index = quoted.end;
    } else if (char === "'" || char === '"') {
      const end = quoteEnd(text, index + 1, char);
      delimiter += text.slice(index + 1, end);
      literal = true;
      index = end;
    } else if (char === "\\") {
      delimiter += text[++index] ?? "";
      literal = true;
    } else delimiter += char;
  }
  return { delimiter, literal, end: index };
}

function continues(line: string): boolean {
  let backslashes = 0;
  while (backslashes < line.length && line[line.length - 1 - backslashes] === "\\") backslashes++;
  return backslashes % 2 === 1;
}

function readBodies(text: string, start: number, pending: Heredoc[], mustClose = false, level = 0): number {
  let index = start;
  for (const heredoc of pending) {
    let closed = false;
    while (index < text.length && !closed) {
      const parts: string[] = [];
      let part = "";
      do {
        const lineEnd = text.indexOf("\n", index) < 0 ? text.length : text.indexOf("\n", index);
        if (parts.length > 0) parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1);
        part = text.slice(index, lineEnd);
        parts.push(part);
        index = lineEnd + 1;
      } while (!heredoc.literal && continues(part) && index < text.length);
      const line = parts.join("");
      closed = (heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter;
      if (!closed) heredoc.body += `${line}\n`;
    }
    if (mustClose && !closed) throw unclosed(`a heredoc that ${heredoc.delimiter} should end inside a substitution`);
    if (!heredoc.literal) {
      const quoted = doubleQuoted(heredoc.body, 0, false, level);
      heredoc.substitutions = quoted.substitutions;
      heredoc.expands = quoted.expands;
    }
  }
  pending.length = 0;
  return index;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const pending: Heredoc[] = [];
  let word: Word | undefined;
  let commentAt: number | undefined;
  const append = (value: string, raw: string, substitutions: string[] = [], bare = "_", processes: string[] = [], expands = false) => {
    word ??= { text: "", raw: "", bare: "", substitutions: [], processes: [], expands: false };
    word.expands ||= expands;
    word.text += value;
    word.raw += raw;
    word.bare += bare;
    word.substitutions.push(...substitutions);
    word.processes.push(...processes);
  };
  const endWord = () => {
    if (word) tokens.push({ word });
    word = undefined;
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === " " || char === "\t") {
      endWord();
      index++;
    } else if (char === "\\") {
      if (next !== "\n") append(next ?? "", text.slice(index, index + 2));
      index += 2;
    } else if (char === "#" && !word) {
      commentAt = index;
      while (index < text.length && text[index] !== "\n") index++;
    } else if (char === "'") {
      const end = quoteEnd(text, index + 1, "'");
      append(text.slice(index + 1, end), text.slice(index, end + 1));
      index = end + 1;
    } else if (pairedDollar(text, index) >= 0) {
      append("$$", text.slice(index, pairedDollar(text, index) + 1), [], "$$", [], true);
      index = pairedDollar(text, index) + 1;
    } else if (quoteAfterDollar(text, index) >= 0) {
      const quoted = dollarQuoteEnd(text, index);
      append(quoted.body, text.slice(index, quoted.end + 1));
      index = quoted.end + 1;
    } else if (char === '"') {
      const quoted = doubleQuoted(text, index + 1, true);
      append(quoted.value, text.slice(index, quoted.end + 1), quoted.substitutions, "_", [], quoted.expands);
      index = quoted.end + 1;
    } else if ((char === "<" || char === ">") && next === "(") {
      const end = parenEnd(text, index + 1);
      const program = text.slice(index + 2, end);
      append(text.slice(index, end + 1), text.slice(index, end + 1), [program], "_", [program]);
      index = end + 1;
    } else if (text.startsWith("<<<", index)) {
      endWord();
      tokens.push({ herestring: true });
      index += 3;
    } else if (text.startsWith("<<", index)) {
      endWord();
      const stripTabs = text[index + 2] === "-";
      const { delimiter, literal, end } = readDelimiter(text, index + (stripTabs ? 3 : 2));
      const heredoc: Heredoc = { delimiter, literal, stripTabs, body: "", substitutions: [] };
      tokens.push({ heredoc });
      pending.push(heredoc);
      index = end;
    } else if (char === "\n") {
      endWord();
      tokens.push({ operator: "\n", at: commentAt ?? index });
      commentAt = undefined;
      index = readBodies(text, index + 1, pending);
    } else if ((char === "&" && (next === ">" || /[<>]$/.test(word?.raw ?? ""))) || (char === "|" && /\d*>$/.test(word?.raw ?? ""))) {
      if (char === "&" && next === ">" && !/[<>]$/.test(word?.raw ?? "")) endWord();
      append(char, char);
      index++;
    } else if (char === "(" && next === "(" && !word) {
      const end = arithmeticEnd(text, index);
      append(text.slice(index, end + 1), text.slice(index, end + 1), programsInside(text.slice(index + 2, end - 1)));
      index = end + 1;
    } else if (/[;&|()]/.test(char)) {
      endWord();
      const operator = operators.find((candidate) => text.startsWith(candidate, index))!;
      tokens.push({ operator, at: index });
      index += operator.length;
    } else {
      if ((char === "<" || char === ">") && word && !/^\d+$|[<>&]$/.test(word.raw)) endWord();
      const found = expansion(text, index, false);
      const end = found?.end ?? index;
      append(text.slice(index, end + 1), text.slice(index, end + 1), found?.programs, found ? "_" : char, [], found !== undefined || startsParameter(text, index));
      index = end + 1;
    }
  }
  endWord();
  readBodies(text, text.length, pending);
  return tokens;
}

function withoutRedirects(words: Word[]) {
  const kept: Word[] = [];
  const outputs: string[] = [];
  const fileWrites: string[] = [];
  const redirects: string[] = [];
  const redirectTargets: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const match = words[index].raw.match(redirect);
    if (!match) {
      kept.push(words[index]);
      continue;
    }
    const [operator, descriptor = "", direction] = match;
    const attached = words[index].text.slice(operator.length);
    redirects.push(attached ? words[index].raw : `${words[index].raw}${words[index + 1]?.raw ?? ""}`);
    const targetWord = attached ? words[index] : words[index + 1];
    const target = attached || words[++index]?.text || "";
    const duplicates = (direction === "<&" || direction === ">&") && /^(?:\d+-?|-)$/.test(target);
    if (target && !duplicates && !targetWord?.processes.length) redirectTargets.push(target);
    const writes = direction !== "<" && direction !== "<&" && direction !== ">&" && (descriptor === "" || descriptor === "1" || descriptor === "&");
    if (writes) outputs.push(target);
    if (/^(?:>>|>\||<>|>)$/.test(direction) || (direction === ">&" && !/^(?:\d+-?|-)$/.test(target))) fileWrites.push(target);
  }
  return { kept, outputs, writes: fileWrites, redirects, redirectTargets };
}

function wrapperOption(texts: string[], index: number, valued: string[]): { width: number; name: string; value?: string } {
  const text = texts[index];
  const long = text.match(/^(--[^=]+)=(.*)$/s);
  if (long) return { width: 1, name: long[1], value: long[2] };
  if (valued.includes(text)) return { width: 2, name: text, value: texts[index + 1] };
  if (text.startsWith("--")) return { width: 1, name: text };
  for (let letter = 1; letter < text.length; letter++) {
    const name = `-${text[letter]}`;
    if (!valued.includes(name)) continue;
    return letter === text.length - 1 ? { width: 2, name, value: texts[index + 1] } : { width: 1, name, value: text.slice(letter + 1) };
  }
  return { width: 1, name: text };
}

function skipWrapper(texts: string[], start: number, env: Map<string, string>): { index: number; chdir?: string } {
  const { valued, operands = 0, chdir: chdirOptions = [] } = wrappers[basename(texts[start])];
  let index = start + 1;
  let chdir: string | undefined;
  while (index < texts.length) {
    const text = texts[index];
    const assigned = text.match(assignment);
    if (text === "--") {
      index++;
      break;
    }
    if (text.startsWith("-") && text.length > 1) {
      const option = wrapperOption(texts, index, valued);
      if (chdirOptions.includes(option.name)) chdir = option.value;
      index += option.width;
    } else if (assigned && (texts[start] === "env" || texts[start] === "sudo")) {
      env.set(assigned[1], assigned[2]);
      index++;
    } else break;
  }
  return { index: index + operands, chdir };
}

/** The simple commands of one shell program, grouped by pipeline in the order they run. Wrappers such as `sudo -u root`,
 * `env A=1`, `timeout 5`, `hedge heavy --`, `flox activate --` and keywords such as `then` are taken off, so `name` is the command that runs. */
export function parse(program: string, context: Context = { env: new Map(), inLoop: false }): Command[][] {
  const env = new Map(context.env);
  const expandsHere = (expands: boolean | undefined, raw: string) => expands === true || (context.expands === true && outerSite.test(raw));
  const pipelines: Command[][] = [];
  let pipeline: Command[] = [];
  let words: Word[] = [];
  let stdin: Command["stdin"];
  let hereString = false;
  let loopDepth = 0;
  let scope: Scope = context.scope ?? {};
  let closedGroup = false;
  const openLoop = () => {
    loopDepth++;
    // The `)` of a case pattern ends a scope too early, so the outer scopes count the loop as theirs too.
    for (let holder: Scope | undefined = scope; holder; holder = holder.parent) holder.loops = true;
  };

  const finishCommand = (after?: string, afterAt?: number) => {
    if (words.length === 0 && !stdin) {
      const group = closedGroup ? pipelines.at(-1)?.at(-1) : undefined;
      if (group && after) Object.assign(group, { after, afterAt });
      return;
    }
    const { kept, outputs, writes, redirects, redirectTargets } = withoutRedirects(words);
    const texts = kept.map((word) => word.text);
    const commandEnv = new Map(env);
    const assigned = new Map<string, string>();
    let chdir: string | undefined;
    let tested = false;
    let heavy = context.heavy === true;
    const stripped: string[] = [];
    const wrapperNames: string[] = [];
    let index = 0;
    while (index < texts.length) {
      const text = texts[index];
      const pair = text.match(assignment);
      if (pair) {
        assigned.set(pair[1], pair[2]);
        commandEnv.set(pair[1], pair[2]);
        index++;
      } else if (keywords.has(text)) {
        if (loops.has(text)) openLoop();
        if (tests.has(text)) tested = true;
        stripped.push(text);
        index++;
      } else if (wrappers[basename(text)]) {
        wrapperNames.push(basename(text));
        const wrapper = skipWrapper(texts, index, commandEnv);
        index = wrapper.index;
        chdir = wrapper.chdir ?? chdir;
      }
      else if (/^(?:hedge|fleet)$/.test(basename(text)) && texts[index + 1] === "heavy") {
        heavy = true;
        index = afterHeavy(texts, index);
      }
      else if (runsAfterDashes[basename(text)] === texts[index + 1] && texts.includes("--", index)) index = texts.indexOf("--", index) + 1;
      else break;
    }
    const name = texts[index] === undefined ? "" : basename(texts[index]);
    const args = texts.slice(index + 1);
    const inLoop = context.inLoop || loopDepth > 0;
    const loopInScope = inLoop && scope.loops === true;
    if (name === "for" || name === "select") openLoop();
    if (name === "done") loopDepth = Math.max(0, loopDepth - 1);
    if (declarations.has(name)) for (const pair of args.map((arg) => arg.match(assignment))) if (pair) assigned.set(pair[1], pair[2]);
    if (name === "" || declarations.has(name)) for (const [key, value] of assigned) env.set(key, value), commandEnv.set(key, value);
    const substitutions = [...words.flatMap((word) => word.substitutions), ...(stdin?.substitutions ?? [])];
    const leadingSubstitutions = kept.slice(0, index + 1).flatMap((word) => word.substitutions);
    const argSubstitutions = kept.slice(index + 1).map((word) => word.substitutions);
    const argExpands = kept.slice(index + 1).map((word) => expandsHere(word.expands, word.raw));
    const bare = kept.slice(index).map((word) => word.bare);
    const rawName = kept[index]?.raw ?? "";
    const rawArgs = kept.slice(index + 1).map((word) => word.raw);
    const rawPrefix = kept.slice(0, index).map((word) => word.raw);
    const prefix = kept.slice(0, index).map((word) => basename(word.text));
    pipeline.push({ name, args, env: commandEnv, substitutions, leadingSubstitutions, argSubstitutions, argExpands, fromExpansion: context.expands === true, stdin, outputs, writes, redirects, redirectTargets, bare, rawName, rawArgs, rawPrefix, prefix, ...(wrapperNames.length > 0 && { wrappers: wrapperNames }), keywords: stripped, processSubstitutions: words.flatMap((word) => word.processes), inLoop, loopInScope, tested, ...(after && { after, afterAt }), scope, chdir, ...(heavy && { heavy: true as const }) });
    words = [];
    stdin = undefined;
  };
  const finishPipeline = (after?: string, afterAt?: number) => {
    finishCommand(after, afterAt);
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };

  let opened = false;
  for (const token of tokenize(program)) {
    if (!("operator" in token)) closedGroup = false;
    const definition = opened && "operator" in token && token.operator === ")";
    opened = "operator" in token && token.operator === "(";
    if ("word" in token && hereString) {
      stdin = { body: token.word.text, substitutions: token.word.substitutions, expands: expandsHere(token.word.expands, token.word.raw) };
      hereString = false;
    } else if ("word" in token) words.push(token.word);
    else if ("herestring" in token) hereString = true;
    else if ("heredoc" in token) stdin = { body: token.heredoc.body, substitutions: [...(stdin?.substitutions ?? []), ...token.heredoc.substitutions], expands: expandsHere(token.heredoc.expands, token.heredoc.body) };
    else if (token.operator === "|" || token.operator === "|&") finishCommand("|");
    else {
      finishPipeline(token.operator === "(" || token.operator === ")" ? undefined : token.operator, token.at);
      if (token.operator === "(") scope = { parent: scope };
      if (token.operator === ")") scope = scope.parent ?? scope;
      const named = definition ? pipelines.at(-1)?.at(-1) : undefined;
      if (named?.name && named.args.length === 0 && !named.name.includes("=")) named.definesFunction = true;
    }
    if ("operator" in token) closedGroup = token.operator === ")";
  }
  finishPipeline();
  const last = pipelines.at(-1)?.at(-1);
  if (last?.after === ";" || last?.after === "\n") {
    delete last.after;
    delete last.afterAt;
  }
  return pipelines;
}

/** What a shell runs: a program given with `-c`, a script file, or the program on its standard input. */
export function shellInput(command: Command): { program: string; index: number } | { script: string; index: number } | { stdin: true } | undefined {
  if (!shells.has(command.name)) return undefined;
  let inline = false;
  for (let index = 0; index < command.args.length; index++) {
    const arg = command.args[index];
    if (arg === "--" || arg === "-") {
      const operand = command.args[index + 1];
      return inline ? { program: operand ?? "", index: index + 1 } : operand && arg === "--" ? { script: operand, index: index + 1 } : { stdin: true };
    }
    if (/^[-+][oO]$/.test(arg) || arg === "--rcfile" || arg === "--init-file") index++;
    else if (/^-[A-Za-z]+$/.test(arg)) {
      if (arg.includes("n")) return undefined;
      if (arg.includes("c")) inline = true;
      else if (arg.includes("s")) return { stdin: true };
    } else if (!/^(?:--|\+)/.test(arg)) return inline ? { program: arg, index } : { script: arg, index };
  }
  return inline ? { program: "", index: command.args.length } : { stdin: true };
}

const formatPiece = /\\[^%]|%(?:%|[-+ #0]*\d*(?:\.\d*)?[A-Za-z])/gs;
const unescaped = (text: string) => text.replace(/\\(.)/gs, (_, letter: string) => ({ n: "\n", t: "\t" })[letter] ?? letter);

/** What `printf FORMAT ARGS` writes: the format, repeated while arguments are left, with each conversion taking one. */
function printed([format = "", ...values]: string[]): string {
  let text = "";
  for (;;) {
    const left = values.length;
    text += format.replace(formatPiece, (part) => {
      if (part.startsWith("\\")) return unescaped(part);
      if (part === "%%") return "%";
      const value = values.shift() ?? "";
      return part.endsWith("b") ? unescaped(value) : value;
    });
    if (values.length === 0 || values.length === left) return text;
  }
}

/** The text a pipeline's command writes when the command line spells it out: `echo` and `printf` arguments, and `cat`
 * or `tee` passing on a heredoc, a here-string, or the text piped into them. Escapes count as `echo -e` reads them. */
export function output(pipeline: Command[], index: number): string | undefined {
  const command = pipeline[index];
  if (!command) return undefined;
  const { name, args } = command;
  const text = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
  if (name === "echo") return unescaped(args.slice(text < 0 ? args.length : text).join(" "));
  if (name === "printf") return printed(args[0] === "--" ? args.slice(1) : args);
  const passes = name === "tee" || (name === "cat" && args.every((arg) => arg === "-" || /^-[A-Za-z]+$/.test(arg)));
  return passes ? command.stdin?.body ?? output(pipeline, index - 1) : undefined;
}

function expandedBefore(pipeline: Command[]): boolean[] {
  let seen = false;
  return pipeline.map((command) => {
    const before = seen;
    seen ||= command.fromExpansion || (command.name !== "tee" && command.argExpands.includes(true)) || command.stdin?.expands === true;
    return before;
  });
}

function nestedPrograms(command: Command, piped?: string, pipedExpands = false): { program: string; scope: Scope; substituted?: true; expands?: boolean }[] {
  const input = shellInput(command);
  const child = { parent: command.scope, chdir: command.chdir };
  const stdin = command.stdin?.body ?? piped;
  const stdinExpands = command.fromExpansion || (command.stdin ? command.stdin.expands === true : pipedExpands);
  return [
    ...command.substitutions.map((program) => ({ program, scope: { parent: command.scope }, substituted: true as const, expands: command.fromExpansion })),
    ...(input && "program" in input ? [{ program: input.program, scope: child, expands: command.fromExpansion || command.argExpands[input.index] === true }] : []),
    ...(input && "stdin" in input && stdin !== undefined ? [{ program: stdin, scope: child, expands: stdinExpands }] : []),
    ...(command.name === "eval" ? [{ program: command.args.join(" "), scope: command.scope, expands: command.fromExpansion || command.argExpands.includes(true) }] : []),
  ];
}

export const nestedProgramsAt = (pipeline: Command[], index: number) => nestedPrograms(pipeline[index], output(pipeline, index - 1), expandedBefore(pipeline)[index]);

/** Every pipeline a command line runs, including those in `sh -c` programs, `$(...)` and backtick substitutions, `eval`,
 * heredocs fed to a shell, and `echo`, `printf` or `cat` text piped into one. A nested program comes before the command
 * that holds it. */
export function pipelinesIn(program: string, context?: Context, depth = 0): Command[][] {
  if (depth > maxDepth) throw new Error(`it nests more than ${maxDepth} shell programs`);
  return parse(program, context).flatMap((pipeline) => {
    const expanded = expandedBefore(pipeline);
    return [
      ...pipeline.flatMap((command, index) => nestedPrograms(command, output(pipeline, index - 1), expanded[index]).flatMap(({ program: nested, scope, expands }) => pipelinesIn(nested, { ...command, scope, expands }, depth + 1))),
      pipeline,
    ];
  });
}

export const commandsIn = (program: string) => pipelinesIn(program).flat();

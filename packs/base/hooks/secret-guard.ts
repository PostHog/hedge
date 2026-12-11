import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { type Hook, printing, runHook } from "../lib/hook.ts";
import { editPathField, patchTargets, patchTools } from "../lib/ledger-guard.ts";
import { type Command, commandsIn, pipelinesIn, type Scope, shellCommand, shellRefusal, shellTools } from "../lib/shell-words.ts";

export type Provider = "claude" | "codex";
export type HookEvent =
  | { hook_event_name: "UserPromptSubmit"; prompt: string }
  | { hook_event_name: "PreToolUse"; tool_name: string; tool_input: unknown; cwd?: string }
  | { hook_event_name: "PostToolUse"; tool_response: unknown };
export type HookDecision = {
  decision?: "block";
  reason?: string;
  hookSpecificOutput?:
    | { hookEventName: "UserPromptSubmit"; suppressOriginalPrompt: true }
    | { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string }
    | { hookEventName: "PostToolUse"; updatedToolOutput: unknown; additionalContext: string };
};

const start = String.raw`(?:(?<![A-Za-z0-9])|(?<=\x1b\[[0-9;]*m)|(?<=\\[rnt]))`;
const lineBreak = String.raw`(?:\s|\\[rn])`;
const lineEnd = String.raw`(?:\r?\n|(?:\\r)?\\n)`;
const coderToken = "[A-Za-z0-9]{10}-[A-Za-z0-9]{22}";
const colour = String.raw`(?:(?:\x1b|\\u001[bB])\[[0-9;]*m)*`;
const quote = String.raw`(?:\\?["'])?`;
const metabaseCookie = String.raw`metabase\.(?:SESSION|DEVICE)`;
const metabaseValue = "(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{20,}";
const gap = String.raw`(?:\s|\\[rnt]){0,16}`;
const cookieName = new RegExp(`^${metabaseCookie}$`);
const cookieMention = new RegExp(metabaseCookie);
const sessionId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const fieldSpace = String.raw`(?:\s|\\[rnt])*`;
const fieldKey = String.raw`(?:(?<!\w)|(?<=\x1b\[[0-9;]*m))(?:${metabaseCookie}|value)${quote}\]?`;
const fieldDelimiter = String.raw`(?:${fieldSpace}[=:]${fieldSpace}(?:[|>][1-9+-]{0,2}${fieldSpace})?|\t+)`;
const fieldValue = new RegExp(String.raw`${fieldKey}${fieldDelimiter}${colour}${quote}${colour}([A-Za-z0-9._~+/-]+={0,2})`, "gi");
const wholeValue = new RegExp(`^${metabaseValue}$`);
const jsonStart = /^\s*[[{"]/;
const jsonEscape = /\\u([0-9a-fA-F]{4})|\\(["\\/])/g;
const decodePasses = 8;

function cookieRecordValues(text: string): string[] {
  const json = jsonStart.test(text) ? parsedJson(text) : { parsed: false as const };
  if (json.parsed && keysIn(text) === parsedKeys(json.value)) return jsonCookieValues(json.value);
  const decoded = unescaped(text);
  return decoded !== undefined && cookieMention.test(decoded) ? looseCookieValues(decoded) : [];
}

const looseCookieValues = (text: string) => [...text.match(sessionId) ?? [], ...Array.from(text.matchAll(fieldValue), ([, value]) => withoutFullStop(value!)).filter((value) => wholeValue.test(value))];
function withoutFullStop(value: string) {
  let end = value.length;
  while (value[end - 1] === ".") end--;
  return value.slice(0, end);
}

function unescaped(text: string) {
  let current = text;
  for (let pass = 0; pass < decodePasses; pass++) {
    const next = decodeOnce(current);
    if (next === current) return current;
    current = next;
  }
  return undefined;
}

const decodeOnce = (text: string) => text.replace(jsonEscape, (_, code?: string, char?: string) => (code ? String.fromCharCode(parseInt(code, 16)) : char!));

function parsedJson(text: string): { parsed: true; value: unknown } | { parsed: false } {
  try {
    return { parsed: true, value: JSON.parse(text) };
  } catch {
    return { parsed: false };
  }
}

function keysIn(json: string) {
  let count = 0;
  let quoted = false;
  for (let at = 0; at < json.length; at++) {
    const char = json[at];
    if (quoted && char === "\\") at++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === ":") count++;
  }
  return count;
}

function parsedKeys(value: unknown) {
  let count = 0;
  for (const entry of jsonNodes(value)) if (!Array.isArray(entry) && entry && typeof entry === "object") count += Object.keys(entry).length;
  return count;
}

function jsonCookieValues(value: unknown) {
  const isCookieValue = (entry: unknown): entry is string => typeof entry === "string" && wholeValue.test(entry);
  const found: string[] = [];
  for (const entry of jsonNodes(value)) {
    if (typeof entry === "string") found.push(...cookieRecordValues(entry));
    if (Array.isArray(entry) || !entry || typeof entry !== "object") continue;
    const { name, value: cookie } = entry as { name?: unknown; value?: unknown };
    if (typeof name === "string" && cookieName.test(name) && isCookieValue(cookie)) found.push(cookie);
    for (const [key, field] of Object.entries(entry)) if (cookieName.test(key) && isCookieValue(field)) found.push(field);
  }
  return found;
}

function* jsonNodes(value: unknown) {
  const pending = [value];
  while (pending.length) {
    const entry = pending.pop();
    yield entry;
    if (entry && typeof entry === "object") for (const field of Object.values(entry)) pending.push(field);
  }
}

const routerCredentialShape = new RegExp(`${start}eyJ[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])`, "g");
const pairingClaims = ["fingerprint", "generation"];

function namesPairing(credential: string) {
  const claims = parsedJson(Buffer.from(credential.split(".")[0]!, "base64url").toString("utf8"));
  return claims.parsed && !!claims.value && typeof claims.value === "object" && pairingClaims.every((claim) => Object.hasOwn(claims.value as object, claim));
}

const routerCredentials = (text: string) => (text.match(routerCredentialShape) ?? []).filter(namesPairing);

type Shape = { kind: string; pattern: RegExp } | { kind: string; values: (text: string) => string[] };
const shapes: Shape[] = [
  { kind: "PostHog personal API key", pattern: new RegExp(`${start}phx_[A-Za-z0-9]{30,}`, "g") },
  { kind: "PostHog secret API key", pattern: new RegExp(`${start}phs_[A-Za-z0-9]{30,}`, "g") },
  { kind: "PostHog OAuth token", pattern: new RegExp(`${start}ph[ar]_[A-Za-z0-9]{30,}`, "g") },
  { kind: "GitHub token", pattern: new RegExp(`${start}(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})`, "g") },
  { kind: "OpenAI or Anthropic API key", pattern: new RegExp(`${start}sk-(?:(?:proj|svcacct|admin|ant|or)-(?=[A-Za-z0-9_-]{0,200}[0-9])[A-Za-z0-9_-]{32,}|(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{32,})`, "g") },
  { kind: "Slack token", pattern: new RegExp(`${start}x(?:ox[abposre]|app)-[0-9]+-[A-Za-z0-9-]{10,}`, "g") },
  { kind: "Slack webhook URL", pattern: /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g },
  { kind: "Convex deploy key", pattern: new RegExp(`(?<![A-Za-z0-9_-])(?:prod|dev|preview|project):[A-Za-z0-9:_-]{1,120}\\|[A-Za-z0-9+/=_-]{30,}`, "g") },
  { kind: "Coder session token", pattern: new RegExp(String.raw`(?<=(?:^${colour}[+-]?|\\[rn]${colour}[+-]?|["'])[ \t]*${colour})${coderToken}(?=${colour}[ \t]*(?:$|\\[rn]|\\?["']))`, "gm") },
  { kind: "Coder session token", pattern: new RegExp(String.raw`(?=${coderToken}(?![A-Za-z0-9]))(?<=(?:coder[_-]?session[_-]?token(?:\\?["'])?[ \t]*[:=]|--token[ \t=])[ \t]*(?:\\?["'])?)${coderToken}`, "gi") },
  { kind: "Metabase session cookie", pattern: new RegExp(String.raw`(?<=(?<![\w.-])${metabaseCookie}${quote}(?:${gap}[=:]${gap}|\t+)${quote})${metabaseValue}`, "g") },
  { kind: "Metabase session cookie", values: cookieRecordValues },
  { kind: "text escaped too deeply to check", values: (text) => (unescaped(text) === undefined ? [text] : []) },
  { kind: "Hedge router credential", values: routerCredentials },
  { kind: "private key", pattern: new RegExp(`${start}MIGHAgEAMBMGByqGSM49AgEG[A-Za-z0-9+/_-]{100,}={0,2}`, "g") },
  { kind: "private key", pattern: new RegExp(`-----BEGIN [A-Z ]*PRIVATE KEY-----(?:${lineBreak}*[A-Za-z-]+:[^\\r\\n\\\\]*${lineEnd})*${lineBreak}*[A-Za-z0-9+/=]{20,}(?:[A-Za-z0-9+/=\\s]|\\\\[rn])*(?:-----END [A-Z ]*PRIVATE KEY-----)?`, "g") },
];

function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, change));
  if (value && typeof value === "object") return mapProperties(value, change);
  return value;
}

function mapProperties(value: object, change: (text: string) => string) {
  const unusedName = uniqueNames();
  const name = (value as { name?: unknown }).name;
  const cookieOf = (key: string) => cookieName.test(key) ? key : key === "value" && typeof name === "string" && cookieName.test(name) ? name : undefined;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    const cookie = cookieOf(key);
    return [unusedName(change(key)), cookie && typeof entry === "string" ? cookieValue(cookie, entry, change) : mapStrings(entry, change)];
  }));
}

function cookieValue(cookie: string, entry: string, change: (text: string) => string) {
  const named = `${cookie}=`;
  const changed = change(`${named}${entry}`);
  return changed.startsWith(named) ? changed.slice(named.length) : changed;
}

function uniqueNames() {
  const taken = new Set<string>();
  const lastCopy = new Map<string, number>();
  return (name: string) => {
    let copy = lastCopy.get(name) ?? 1;
    let candidate = name;
    while (taken.has(candidate)) candidate = `${name} ${++copy}`;
    lastCopy.set(name, copy);
    taken.add(candidate);
    return candidate;
  };
}

export function secretKinds(value: unknown): string[] {
  const kinds = new Set<string>();
  mapStrings(value, (text) => {
    for (const { kind } of secretsIn(text)) kinds.add(kind);
    return text;
  });
  return [...kinds];
}

type Finding = { kind: string; value: string };
type Span = { kind: string; at: number; end: number };
const distinctLimit = 64;

const secretsIn = (text: string): Finding[] =>
  shapes.flatMap((shape) => ("pattern" in shape ? text.match(shape.pattern) ?? [] : shape.values(text)).map((value) => ({ kind: shape.kind, value })));

function spansOf(text: string, findings: Finding[]): { spans: Span[] } | { whole: string } {
  const kinds = new Map<string, string>();
  for (const { kind, value } of findings) if (!kinds.has(value)) kinds.set(value, kind);
  if (kinds.size > distinctLimit) return { whole: findings[0]!.kind };
  const spans: Span[] = [];
  for (const [value, kind] of kinds) {
    if (!text.includes(value)) return { whole: kind };
    for (const copy of copiesOf(text, value)) spans.push({ kind, ...copy });
  }
  return { spans };
}

function copiesOf(text: string, value: string) {
  const borders = bordersOf(value);
  const copies: Array<{ at: number; end: number }> = [];
  for (let at = 0, length = 0; at < text.length; at++) {
    while (length && text[at] !== value[length]) length = borders[length - 1]!;
    if (text[at] === value[length]) length++;
    if (length < value.length) continue;
    const last = copies.at(-1);
    if (last && at + 1 - value.length <= last.end) last.end = at + 1;
    else copies.push({ at: at + 1 - value.length, end: at + 1 });
    length = borders[length - 1]!;
  }
  return copies;
}

function bordersOf(value: string) {
  const borders = [0];
  for (let at = 1, length = 0; at < value.length; at++) {
    while (length && value[at] !== value[length]) length = borders[length - 1]!;
    if (value[at] === value[length]) length++;
    borders.push(length);
  }
  return borders;
}

function joined(spans: Span[]) {
  const regions: Span[] = [];
  for (const span of spans.sort((left, right) => left.at - right.at || right.end - left.end)) {
    const last = regions.at(-1);
    if (last && span.at < last.end) last.end = Math.max(last.end, span.end);
    else regions.push({ ...span });
  }
  return regions;
}

export function replaceSecrets(text: string, replace: (kind: string, value: string) => string) {
  const found = spansOf(text, secretsIn(text));
  if ("whole" in found) return replace(found.whole, text);
  if (!found.spans.length) return text;
  const parts: string[] = [];
  let from = 0;
  for (const { kind, at, end } of joined(found.spans)) {
    parts.push(text.slice(from, at), replace(kind, text.slice(at, end)));
    from = end;
  }
  const replaced = parts.join("") + text.slice(from);
  const left = secretsIn(replaced)[0];
  return left ? replace(left.kind, text) : replaced;
}

/** Replaces every secret-shaped value in a text with its kind. */
export const redactSecrets = (text: string) => replaceSecrets(text, (kind) => `[redacted ${kind}]`);

const redact = (value: unknown) => mapStrings(value, redactSecrets);

const storeHint = 'T3\'s `request_secret` tool and file delivery (`delivery: "file"`), then hand that file to `hedge secret put --file <path>` where this Hedge has `hedge secret`';

function promptReason(kinds: string[]) {
  return `Hedge held this message back: it looks like it carries a ${kinds.join(", ")}. Send it again without the value. `
    + `To give the agent a secret, let it ask with ${storeHint}, or save it in a file or an environment variable yourself and tell the agent its name. `
    + "If the value is real, rotate it: the app may have saved the message.";
}

function toolOutputReason(kinds: string[], action: string) {
  return `Hedge ${action} this tool output: it carries a ${kinds.join(", ")}. Never print a secret or repeat it in chat, commands, or files. `
    + "Rerun the command so its output leaves the value out, for example by reading it into an environment variable. "
    + `When you need a secret from the user, ask with ${storeHint}, or pass a \`request_secret\` secretRef to a T3 tool; never save the value by hand. `
    + "Without T3, ask the user to save it in a file or an environment variable and give you its name.";
}

function promptDecision(provider: Provider, kinds: string[]): HookDecision {
  const decision: HookDecision = { decision: "block", reason: promptReason(kinds) };
  if (provider === "claude") decision.hookSpecificOutput = { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true };
  return decision;
}

function toolOutputDecision(provider: Provider, kinds: string[], output: unknown): HookDecision {
  if (provider === "codex") return { decision: "block", reason: toolOutputReason(kinds, "withheld") };
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: redact(output), additionalContext: toolOutputReason(kinds, "redacted") } };
}

const protectedPaths = [
  /hedge\/(?:secrets|slack)(?![\w.-])/,
  /secrets\/slack(?![\w.-])/,
  /(?:\.config|\.local\/state|_HOME\}?)\/\S*?[*?[{][^/\s]*\/(?:secrets|slack)(?![\w.-])/,
];
const globUnderHedge = /(?:\.config|\.local\/state|_HOME\}?)\/hedge\/([^/\s;|&)<>]*[*?[{][^/\s;|&)<>]*)/g;
const bracketClass = /\[(?:[^\]]|\[:\w+:\])*\[:\w+:\](?:[^\]]|\[:\w+:\])*\]/g;
const reachesProtectedName = (glob: string) => ["secrets", "slack"].some((segment) => new Bun.Glob(glob.replace(bracketClass, "?")).match(segment));
const globReachesSecrets = (text: string) => [...text.matchAll(globUnderHedge)].some(([, glob]) => reachesProtectedName(glob!));
const askFirst = "Stop and ask the person who runs this machine.";
const readReason = "Hedge refused this call: it names a file or folder that holds Hedge's secrets and the Slack trigger's state, under ~/.config/hedge/secrets/ or ~/.local/state/hedge/slack/. "
  + `Agents never read or change them, and never look for them another way; Hedge's own commands do, such as hedge secret and hedge slack-reply. ${askFirst}`;
const searchReason = "Hedge refused this search: it can reach the folders that hold Hedge's secrets and the Slack trigger's state, ~/.config/hedge/secrets/ and ~/.local/state/hedge/slack/. "
  + `Search a folder that does not hold them, or narrow the search with a glob that cannot match them. ${askFirst}`;
const uncheckedReason = `Hedge refused this call: its secret guard could not check it. ${askFirst}`;
const unplacedReason = "Hedge refused this search: it searches a relative folder after a cd whose folder Hedge cannot tell, such as one from a variable or a command. "
  + "It could reach ~/.config/hedge/secrets/ or ~/.local/state/hedge/slack/. Give the search an absolute folder, or cd to a folder written out in full.";

const hubSecretReason = "Hedge refused this call: it names hedge hub-secret, which hands a pack's secret from the hub to a node's own hedge apply, never to an agent. To give this machine the hub's secret, run hedge apply here. To find the words in files, use your search tool, not a shell. "
  + askFirst;
const hubSecretWord = /(?<![\w-])hub-secret(?![\w-])/;
const namesHubSecret = (program: string) =>
  hubSecretWord.test(program.replace(/["'\\]/g, "")) || commandsIn(program).some((command) => [command.name, ...command.args].some((word) => hubSecretWord.test(word)));
const asPath = (text: string) => text.replace(/["'\\]/g, "").replace(/\/{2,}/g, "/").replace(/\/\.(?=\/)/g, "");
const stateFileName = /(?:^|[/\s=])slack-trigger\.json(?![\w.-])/;
function namesProtectedPath(text: string, target: boolean) {
  const path = asPath(text);
  return protectedPaths.some((pattern) => pattern.test(path)) || globReachesSecrets(path) || (!target && stateFileName.test(path));
}
const stringsIn = (value: unknown) => [...jsonNodes(value)].filter((entry): entry is string => typeof entry === "string");
const textOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const fieldsOf = (input: unknown) => (input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {});

const pathFields: Record<string, string[]> = { Read: ["file_path"], Grep: ["path", "glob"], Glob: ["path", "pattern"], ...Object.fromEntries(Object.entries(editPathField).map(([tool, field]) => [tool, [field]])) };

const home = () => process.env.HOME || homedir();

const realOrNot = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

function realTarget(path: string, cwd: string | undefined): string | undefined {
  const full = path.replace(/^~(?=\/|$)/, home());
  const start = isAbsolute(full) ? "/" : cwd;
  if (start === undefined) return undefined;
  let at = realOrNot(start) ?? start;
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue;
    const next = part === ".." ? dirname(at) : join(at, part);
    at = realOrNot(next) ?? next;
  }
  return at;
}

function pathsNamed(tool: string, input: unknown, cwd: string | undefined): string[] | undefined {
  if (patchTools.has(tool)) {
    const patch = textOf(fieldsOf(input).command) ?? textOf(input);
    const targets = patch ? patchTargets(patch) : undefined;
    return targets?.flatMap((target) => [target, realTarget(target, cwd) ?? target]);
  }
  const fields = pathFields[tool];
  if (!fields) return stringsIn(input);
  const [root, pattern] = fields.map((field) => textOf(fieldsOf(input)[field]));
  if (editPathField[tool] && !root) return undefined;
  const named = [root, pattern, pattern && join(root ?? cwd ?? "", pattern)].filter((path): path is string => !!path);
  return named.flatMap((path) => [path, realTarget(path, cwd) ?? path]);
}

const protectedFolders = () => [".config/hedge/secrets", ".local/state/hedge/slack"].map((folder) => join(home(), folder));
const entryLimit = 2000;
const below = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) ? rel : undefined;
};

function entriesUnder(folder: string): string[] {
  const found = [folder];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      found.push(join(dir, entry.name));
      if (found.length > entryLimit) throw new Error("too many entries to check");
      if (entry.isDirectory()) walk(join(dir, entry.name));
    }
  };
  try {
    walk(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return found;
}

function searchReachesSecrets(tool: string, input: unknown, cwd: string | undefined): boolean {
  const fields = fieldsOf(input);
  const root = realTarget(textOf(fields.path) ?? cwd ?? "/", cwd) ?? "/";
  const filter = textOf(tool === "Glob" ? fields.pattern : fields.glob)?.replace(/^~(?=\/|$)/, home());
  const glob = filter ? new Bun.Glob(filter.replace(bracketClass, "?")) : undefined;
  return protectedFolders().some((folder) => {
    const real = realTarget(folder, undefined) ?? folder;
    if (!below(root, real) && !(filter && isAbsolute(filter))) return false;
    if (!glob) return true;
    return entriesUnder(real).some((entry) => {
      const reached = below(root, entry);
      return (reached !== undefined && glob.match(reached)) || glob.match(entry) || (tool === "Grep" && !filter!.includes("/") && glob.match(basename(entry)));
    });
  });
}

type Reader = { valued: string[]; pattern: boolean; patternGiven?: string[]; recursive?: string[]; readsBareStdin?: true; listsFiles?: string[] };
const readers: Record<string, Reader> = {
  grep: { valued: ["-e", "-f", "-m", "-A", "-B", "-C", "-d", "-D", "--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--include", "--exclude", "--exclude-dir", "--directories", "--devices", "--label", "--binary-files", "--exclude-from", "--group-separator"], pattern: true, patternGiven: ["-e", "-f", "--regexp", "--file"], recursive: ["-r", "-R", "--recursive", "--dereference-recursive", "-d=recurse", "--directories=recurse"] },
  rg: { valued: ["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "-j", "-M", "-r", "-E", "-d", "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--context", "--after-context", "--before-context", "--replace", "--encoding", "--threads", "--max-depth", "--max-columns", "--sort", "--sortr", "--max-filesize", "--color", "--colors", "--context-separator", "--field-context-separator", "--field-match-separator", "--path-separator", "--pre", "--pre-glob", "--type-add", "--type-clear", "--ignore-file", "--engine", "--dfa-size-limit", "--regex-size-limit", "--hyperlink-format", "--hostname-bin", "--generate"], pattern: true, patternGiven: ["-e", "-f", "--regexp", "--file", "--files", "--type-list"], readsBareStdin: true, listsFiles: ["--files"] },
  ag: { valued: ["-A", "-B", "-C", "-G", "-g", "-m", "--file-search-regex", "--filename-pattern", "--ignore", "--max-count", "--context", "--depth", "-p", "--path-to-ignore", "--pager", "--workers"], pattern: true, patternGiven: ["-g", "--filename-pattern"], readsBareStdin: true, listsFiles: ["-g", "--filename-pattern"] },
  ack: { valued: ["-A", "-B", "-C", "-g", "-m", "--type", "--max-count", "--context", "--files-from", "--ignore-dir", "--noignore-dir", "--ignore-file", "--type-add", "--type-set", "--type-del", "--output", "--pager"], pattern: true, patternGiven: ["-f", "-g", "--files-from"], readsBareStdin: true, listsFiles: ["-f", "-g"] },
  cp: { valued: ["-t", "--target-directory", "-S", "--suffix"], pattern: false, recursive: ["-r", "-R", "-a", "--recursive", "--archive"] },
  rsync: { valued: ["-e", "--rsh", "--exclude", "--include", "--filter", "-f"], pattern: false },
  tar: { valued: ["-f", "--file", "-C", "--directory", "-T", "--files-from", "-X", "--exclude-from", "--exclude"], pattern: false },
  zip: { valued: ["-x", "-i", "-b", "-n", "-t", "-tt"], pattern: false, recursive: ["-r"] },
};
const findReads = (args: string[]) => args.some((arg) => /^-(?:exec|execdir|ok|okdir)$/.test(arg));

type Parsed = { options: Array<{ name: string; value?: string; at: number }>; words: Array<{ word: string; at: number }> };
function parsedArgs(reader: Reader, args: string[]): Parsed {
  const parsed: Parsed = { options: [], words: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      parsed.words.push(...args.slice(index + 1).map((word, offset) => ({ word, at: index + 1 + offset })));
      break;
    }
    if (arg.startsWith("--")) {
      const [name, value] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      const takes = value === undefined && reader.valued.includes(name);
      parsed.options.push({ name, value: takes ? args[index + 1] : value, at: index });
      if (takes) index++;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") {
      parsed.words.push({ word: arg, at: index });
      continue;
    }
    for (let letter = 1; letter < arg.length; letter++) {
      const name = `-${arg[letter]}`;
      if (!reader.valued.includes(name)) {
        parsed.options.push({ name, at: index });
        continue;
      }
      const attached = arg.slice(letter + 1);
      parsed.options.push({ name, value: attached || args[index + 1], at: index });
      if (!attached) index++;
      break;
    }
  }
  return parsed;
}

const optionNamed = (parsed: Parsed, names: string[] = []) => parsed.options.some((option) => names.includes(option.name) || names.includes(`${option.name}=${option.value}`));

function operandsOf(name: string, args: string[], fed = false, recursiveOnly = true): string[] | undefined {
  if (name === "find") {
    const roots = args.slice(0, Math.max(0, args.findIndex((arg) => /^[-(!]/.test(arg)))).filter(Boolean);
    const all = args.findIndex((arg) => /^[-(!]/.test(arg)) < 0 ? args : roots;
    return all.length ? all : ["."];
  }
  const reader = readers[name];
  if (!reader) return undefined;
  const parsed = parsedArgs(reader, args);
  if (recursiveOnly && reader.recursive && !optionNamed(parsed, reader.recursive)) return [];
  const words = reader.pattern && !optionNamed(parsed, reader.patternGiven) ? parsed.words.slice(1) : parsed.words;
  const operands = (name === "cp" && !optionNamed(parsed, ["-t", "--target-directory"])) || name === "rsync" ? words.slice(0, -1) : words;
  if (name === "tar") return operands.map(({ word, at }) => tarMember(word, parsed.options.filter((option) => ["-C", "--directory"].includes(option.name) && option.at < at && option.value !== undefined).map((option) => option.value!)));
  const found = operands.map(({ word }) => word);
  const readsStdin = fed && reader.readsBareStdin && !optionNamed(parsed, reader.listsFiles);
  return found.length || !reader.pattern || readsStdin || !recursiveOnly ? found : ["."];
}

const rooted = (word: string) => /^[/~]/.test(word);
function tarMember(word: string, directories: string[]): string {
  if (rooted(word)) return word;
  const base = directories.reduce<string | undefined>((at, directory) => (rooted(directory) || at === undefined ? directory : `${at}/${directory}`), undefined);
  return base === undefined ? word : `${base}/${word}`;
}

const knownVariables = (env: ReadonlyMap<string, string>) => new Map([["HOME", home()], ["XDG_CONFIG_HOME", process.env.XDG_CONFIG_HOME || join(home(), ".config")], ["XDG_STATE_HOME", process.env.XDG_STATE_HOME || join(home(), ".local/state")], ...env]);
function expandedWord(word: string, env: ReadonlyMap<string, string>, depth = 0): string | undefined {
  const variables = knownVariables(env);
  const expanded = word.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced: string | undefined, bare: string | undefined) => variables.get(braced ?? bare ?? "") ?? whole).replace(/^~(?=\/|$)/, home());
  if (!expanded.includes("$")) return expanded;
  return depth < 3 && expanded !== word ? expandedWord(expanded, env, depth + 1) : undefined;
}

const globChars = /[*?[{]/;
function operandReaches(operand: string, cwd: string): boolean {
  const absolute = isAbsolute(operand) ? operand : `${cwd}/${operand}`;
  return protectedFolders().some((spelled) => {
    const folder = realOrNot(spelled) ?? spelled;
    if (!globChars.test(absolute)) {
      const real = realTarget(absolute, cwd) ?? absolute;
      return [folder, spelled].some((protectedFolder) => real === protectedFolder || below(real, protectedFolder) !== undefined || below(protectedFolder, real) !== undefined);
    }
    const base = absolute.slice(0, absolute.search(globChars)).replace(/[^/]*$/, "") || "/";
    const root = realTarget(base, cwd) ?? base;
    const reachable = below(root, folder) ?? (root === folder ? "" : undefined);
    if (reachable === undefined && below(folder, root) === undefined && root !== folder) return false;
    const glob = new Bun.Glob(join(root, absolute.slice(base.length)).replace(bracketClass, "?"));
    const ancestors = (reachable ?? "").split("/").filter(Boolean).map((_, at, parts) => join(root, ...parts.slice(0, at + 1)));
    return [...ancestors, ...entriesUnder(folder)].some((path) => glob.match(path));
  });
}

type Directories = string[] | undefined;
type ShellPlace = { at: Directories; before: Directories; stack: Directories[] };
const maxDirectories = 8;

function movedTo(from: Directories, target: string | undefined, env: ReadonlyMap<string, string>): Directories {
  if (target === undefined || (from === undefined && !isAbsolute(target))) return undefined;
  const searched = isAbsolute(target) || /^\.\.?(?:\/|$)/.test(target) ? [] : (env.get("CDPATH") ?? "").split(":").filter(Boolean).map((entry) => expandedWord(entry, env) ?? "/");
  const moved = [...(from ?? ["/"]), ...searched].flatMap((base) => [isAbsolute(target) ? normalize(target) : join(base, target), realTarget(target, base) ?? join(base, target)]);
  const unique = [...new Set(moved)];
  return unique.length > maxDirectories ? undefined : unique;
}

function shellSearchRefusal(program: string, cwd: string | undefined): string | undefined {
  const places = new Map<Scope, ShellPlace>();
  const placeOf = (scope: Scope, env: ReadonlyMap<string, string>): ShellPlace => {
    const known = places.get(scope);
    if (known) return known;
    const parent = scope.parent ? placeOf(scope.parent, env) : { at: [cwd ?? process.cwd()], before: undefined, stack: [] };
    const at = scope.chdir === undefined ? parent.at : movedTo(parent.at, expandedWord(scope.chdir, env), env);
    const place = { at, before: parent.before, stack: [...parent.stack] };
    places.set(scope, place);
    return place;
  };
  for (const pipeline of pipelinesIn(program)) {
    for (const [index, command] of pipeline.entries()) {
      const place = placeOf(command.scope, command.env);
      const name = basename(command.name);
      if (["cd", "pushd", "popd"].includes(name)) {
        if (pipeline.length === 1) moveShell(place, name, command);
        continue;
      }
      const from = command.chdir === undefined ? place.at : movedTo(place.at, expandedWord(command.chdir, command.env), command.env);
      for (const word of fileWords(command)) {
        const expanded = expandedWord(word, command.env);
        if (expanded === undefined) continue;
        if (isAbsolute(expanded) ? landsInProtected(expanded, "/") : from?.some((directory) => landsInProtected(expanded, directory))) return readReason;
      }
      for (const operand of readsFrom(command, pipeline.slice(index + 1), index > 0 || command.stdin !== undefined || command.redirects.some((redirect) => /^0?<(?![>(])/.test(redirect)))) {
        const expanded = expandedWord(operand, command.env);
        if (expanded === undefined) continue;
        if (isAbsolute(expanded) && operandReaches(expanded, "/")) return searchReason;
        if (isAbsolute(expanded)) continue;
        if (from === undefined) return unplacedReason;
        if (from.some((directory) => operandReaches(expanded, directory))) return searchReason;
      }
    }
  }
  return undefined;
}

function moveShell(place: ShellPlace, name: string, command: Command) {
  const end = command.args.indexOf("--");
  const operands = [...(end < 0 ? command.args : command.args.slice(0, end)).filter((arg) => !/^-[LPe@]+$/.test(arg)), ...(end < 0 ? [] : command.args.slice(end + 1))];
  const from = place.at;
  if (name === "popd") {
    if (operands.length) place.stack = [];
    else if (place.stack.length) place.at = place.stack.pop();
  } else if (name === "pushd" && operands.length === 0) {
    if (!place.stack.length) return;
    const top = place.stack.pop();
    place.stack.push(from);
    place.at = top;
  } else if (name === "pushd" && /^[+-]\d+$/.test(operands[0]!)) {
    place.stack.push(from);
    place.at = undefined;
  } else {
    const target = operands[0] ?? "~";
    if (name === "pushd") place.stack.push(from);
    place.at = target === "-" ? place.before : movedTo(from, expandedWord(target, command.env), command.env);
  }
  place.before = from;
}

function fileWords(command: Command): string[] {
  const name = basename(command.name);
  const end = command.args.indexOf("--");
  const plain = [...(end < 0 ? command.args : command.args.slice(0, end)).filter((arg) => !arg.startsWith("-") || arg === "-"), ...(end < 0 ? [] : command.args.slice(end + 1))];
  return [...(operandsOf(name.replace(/^[ef]grep$/, "grep"), command.args, true, false) ?? plain), ...command.redirectTargets];
}

function landsInProtected(operand: string, cwd: string): boolean {
  const absolute = isAbsolute(operand) ? operand : `${cwd}/${operand}`;
  return protectedFolders().some((spelled) => {
    const folders = [...new Set([realOrNot(spelled) ?? spelled, spelled])];
    if (!globChars.test(absolute)) {
      const real = realTarget(absolute, cwd) ?? absolute;
      return folders.some((folder) => real === folder || below(folder, real) !== undefined);
    }
    const base = absolute.slice(0, absolute.search(globChars)).replace(/[^/]*$/, "") || "/";
    const pattern = join(realTarget(base, cwd) ?? base, absolute.slice(base.length)).replace(bracketClass, "?");
    const parts = pattern.split("/");
    return folders.some((folder) => {
      const depth = folder.split("/").length;
      return (parts.length >= depth && new Bun.Glob(parts.slice(0, depth).join("/")).match(folder)) || entriesUnder(folder).some((entry) => new Bun.Glob(pattern).match(entry));
    });
  });
}

function readsFrom(command: Command, rest: Command[], fed: boolean): string[] {
  const name = basename(command.name);
  if (name === "find") return findReads(command.args) || rest.some((next) => ["xargs", "parallel"].includes(basename(next.name))) ? operandsOf(name, command.args) ?? [] : [];
  return operandsOf(name.replace(/^[ef]grep$/, "grep"), command.args, fed) ?? [];
}

const reachesProtectedFolder = (path: string) => protectedFolders().some((spelled) => {
  const folder = realOrNot(spelled) ?? spelled;
  return [folder, spelled].some((protectedFolder) => path === protectedFolder || below(protectedFolder, path) !== undefined);
});

const deniedCall = (reason: string): HookDecision => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

function refusedCall(tool: string, input: unknown, cwd: string | undefined): HookDecision | undefined {
  const paths = pathsNamed(tool, input, cwd);
  if (!paths) return deniedCall(uncheckedReason);
  const target = patchTools.has(tool) || Object.hasOwn(pathFields, tool);
  if (paths.some((path) => namesProtectedPath(path, target) || (target && isAbsolute(path) && reachesProtectedFolder(path)))) return deniedCall(readReason);
  if ((tool === "Grep" || tool === "Glob") && searchReachesSecrets(tool, input, cwd)) return deniedCall(searchReason);
  if (!shellTools.has(tool)) return undefined;
  const program = shellCommand(fieldsOf(input));
  const unreadable = shellRefusal(program);
  if (unreadable) return deniedCall(unreadable);
  if (namesHubSecret(program)) return deniedCall(hubSecretReason);
  const refusal = shellSearchRefusal(program, cwd);
  return refusal ? deniedCall(refusal) : undefined;
}

export function guard(provider: Provider, event: HookEvent): HookDecision | undefined {
  try {
    return checkedGuard(provider, event);
  } catch {
    return uncheckedGuard(provider, event);
  }
}

function uncheckedGuard(provider: Provider, event: HookEvent): HookDecision {
  const kinds = ["value Hedge's secret guard could not check"];
  if (event.hook_event_name === "PreToolUse") return deniedCall(uncheckedReason);
  if (event.hook_event_name === "UserPromptSubmit") return promptDecision(provider, kinds);
  if (provider === "codex") return toolOutputDecision(provider, kinds, undefined);
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "[withheld: Hedge's secret guard could not check this output]", additionalContext: toolOutputReason(kinds, "withheld") } };
}

function checkedGuard(provider: Provider, event: HookEvent): HookDecision | undefined {
  if (event.hook_event_name === "PreToolUse") return refusedCall(event.tool_name, event.tool_input, event.cwd);
  if (event.hook_event_name === "UserPromptSubmit") {
    const kinds = secretKinds(event.prompt);
    return kinds.length ? promptDecision(provider, kinds) : undefined;
  }
  const kinds = secretKinds(event.tool_response);
  return kinds.length ? toolOutputDecision(provider, kinds, event.tool_response) : undefined;
}

export const hook: Hook = async (provider, readInput) =>
  provider === "claude" || provider === "codex" ? printing(guard(provider, JSON.parse(await readInput()) as HookEvent)) : { code: 1, stdout: "", stderr: "Usage: secret-guard.ts claude|codex\n" };

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook);

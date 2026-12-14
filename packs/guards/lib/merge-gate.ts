import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import { fold, keepOpenChoice, isMergeCard, mergeCardChoice, mergeCardQuestion, overrideChoice, gateOverride, parseEvents, type DecisionState, type Env, type LedgerEvent } from "../../pull-requests/lib/decision-ledger.ts";
import { decisionLedger } from "../../pull-requests/lib/decision-store.ts";
import { roundQuestion, type GateResult } from "../../pull-requests/lib/proof.ts";
import { NoMode, t3Threads, type Mode, type ReadThreads } from "../../pull-requests/lib/mode.ts";
import { normalized, t3ThreadWords } from "../../pull-requests/lib/proof-answers.ts";
import { answeredCap } from "../../base/lib/t3/index.ts";
import { agentGap, cardLayers, cardNames, directNeed, exactQuestion, fits, gateCommand, githubApi, githubGateIO, isExempt, heldGaps, heldName, inRepository, keptOpen, latestPassed, layersOf, overrideIn, sharedResults, tooLongLayer, type GateIO, type HeldLayer, type Layer, type Pull } from "../../pull-requests/lib/merge-card-question.ts";
import { endpointOf, expansionPattern, fieldName, ghGroups, inOrder, parseGh, values, type Gh } from "./gh.ts";
import { aliasesIn, githubSlug, operandsOf, stackArgs } from "./git.ts";
import { commandsIn, shellRefusal, shells, shellTools, type Command, type Scope } from "../../base/lib/shell-words.ts";

export type { GateIO, Grants, Pull } from "../../pull-requests/lib/merge-card-question.ts";
export { exemptList, isExempt } from "../../pull-requests/lib/merge-card-question.ts";

export type MergeTarget = { repository: string; pr: number; via: string; direct?: { head?: string; refusal?: string } };
export type MergeIntent = { targets: MergeTarget[]; exempt?: MergeTarget[]; refusal?: string; unreadOnly?: true };

const enqueueLine = /(?:^|\n)[ \t]*\/trunk[ \t]+merge\b/i;
const mentionsEnqueue = /\/trunk\s+merge\b/i;
const graphqlMerge = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/i;
const restMerge = /\/pulls\/[^/\s]+\/merge\b/i;

const oneShape = "`gh pr comment <number> --repo <owner>/<repo> --body '/trunk merge'`";
export const cliReason = `Hedge blocked this command: an agent enters the Trunk merge queue only with ${oneShape}, which the merge gate checks, and never runs the \`trunk\` CLI's merge commands. Use that form. `
  + "To read the queue state, read Trunk's comment on the PR: `gh api --paginate repos/<owner>/<repo>/issues/<number>/comments --jq '.[] | select(.user.login == \"trunk-io[bot]\") | .body'`.";
export const graphqlReason = `Hedge blocked this call: a GraphQL merge, auto-merge, enqueue, or comment that posts \`/trunk merge\` skips the merge gate, and a query read from piped input or an unreadable file, a query built from a shell variable or substitution, or a variable built that way for a mutation that posts a comment or review, may be one. Write the query as literal text and pass run-time values as its variables, such as \`-F n="$n"\`. A mutation that posts a comment or review takes only literal variables, such as a body file by its literal path, \`-F b=@body.md\`, written in a call of its own. Enqueue with ${oneShape}, or merge with \`gh pr merge <number> --repo <owner>/<repo> --squash --match-head-commit <full head sha>\`.`;
export const encodedEndpointReason = "Hedge blocked this call: its GitHub API endpoint holds a percent-encoded `/` or `\\`, such as `%2F`, so the merge gate cannot tell which route it writes to. Write the endpoint path with plain `/`, such as `repos/<owner>/<repo>/pulls/<number>`.";
export const rawReason = `Hedge blocked this command: it merges a PR or posts \`/trunk merge\` straight to the GitHub API, or sends GitHub a payload the merge gate cannot read, which skips the merge gate. Enqueue with ${oneShape}.`;
export const otherEndpointReason = `Hedge blocked this call: it writes \`/trunk merge\` somewhere other than a new PR comment, such as an edited comment or a review. Enqueue with ${oneShape}.`;
const bodyRewrite = "Write the body to a file in an earlier call, then pass it by its literal path in a call of its own, with the same command and target: `--body-file body.md` for a gh command, or `-F body=@body.md` for `gh api`, or `--input payload.json` when `gh api` sends a whole JSON payload";
export const unreadPayloadReason = `Hedge blocked this call: the merge gate cannot read what it sends, such as a body built from a shell variable or substitution, a file that this command writes before the call, or a path it cannot open, so it cannot tell whether the call posts \`/trunk merge\`. ${bodyRewrite}, or give the body as literal text.`;
export const splitStringReason = "Hedge blocked this command: `env -S` runs a command line that the merge gate cannot read. Write the gh, trunk, or curl command out as its own words, such as `env GH_REPO=<owner>/<repo> gh pr view <number>` in place of `env -S 'GH_REPO=<owner>/<repo> gh pr view <number>'`.";
export const ghConfigReason = "Hedge blocked this command: the merge gate cannot read gh's config.yml with its strict reader, so it cannot tell which gh aliases run, and it refuses every gh call until it can. Write each alias as a plain `name: expansion` line under one top-level `aliases:` key, without quotes around the name.";
const shown = (word: string) => word.length > 60 ? `${word.slice(0, 59)}…` : word;
export const runTimeNameReason = (word: string) => `Hedge blocked this command: \`${shown(word)}\` runs a command whose name or words are built at run time, such as from a variable, a substitution, a pattern, \`eval\`, \`xargs\`, \`"$@"\`, or a function or alias defined in the same call, and those words name a gh merge or a merge endpoint, so the merge gate cannot see whether it merges. `
  + `Write that command out as literal words, with the program's name in place of \`${shown(word)}\`, such as \`hedge\` or \`bun\`. To merge, run \`gh pr merge <number> --repo <owner>/<repo> --squash --match-head-commit <full head sha>\` in a call of its own.`;
export const shellAliasReason = (name: string) => `Hedge blocked this command: it runs the gh alias \`${name}\`, which the merge gate cannot read: a shell alias, one with arguments, quotes or a backslash, or a name of more than one word. Write what it stands for out as its own words. \`gh alias list\` prints it.`;
const unreadVia = " (unread body)";
export const unreadBodyNote = `The merge gate could not read the body of this comment, such as a piped body, a body built from a shell variable or substitution, or a file named by a shell variable, so it checks the comment as a \`/trunk merge\` enqueue. If the comment does not post \`/trunk merge\`, ${bodyRewrite[0]!.toLowerCase()}${bodyRewrite.slice(1)}, or give the body as literal text, and it posts without this check.`;
export const strictMergeReason = "Hedge blocked this merge: an agent merges only with `gh pr merge <number> --repo <owner>/<repo> --squash --match-head-commit <full head sha>`, with `--merge` or `--rebase` in place of `--squash` where the repository needs it, or the PR URL in place of the number and `--repo`, and no other flag or word but `--disable-auto`: no `--auto`, `--admin` or `--delete-branch`, so GitHub merges only the head the merge gate checked, and no `--body`, `--body-file`, `--subject` or `--author-email`, so no text the gate did not check goes into the merge commit. "
  + "The REST merge endpoint needs the full head sha as `-f sha=<full head sha>`, without `--input` and with no shell expansion in the call, and a GitHub MCP merge only as the GitHub server's `merge_pull_request` with the full head as `expectedHeadSha`. T3's merge tool merges one PR at its full `expectedHeadSha`, without `auto` or `stack`. Use one of those forms.";
export const batchReason = "Hedge blocked this command: it writes a decision with `hedge decision record`, `void` or `reverse` and merges in the same call, but the merge gate reads the ledger once, before the call runs. Write the decision in one call, then merge in a call of its own.";
export const stackMergeReason = "Hedge blocked this command: the `merge` of gh stack merges a whole stack, and the merge gate checks one PR at a time. Merge each PR on its own with `gh pr merge <number> --repo <owner>/<repo> --squash --match-head-commit <full head sha>`.";
export const heavyReason = "Hedge blocked this command: `hedge heavy --` runs builds and tests. A merge, a `/trunk merge` enqueue, or `hedge decision void` or `reverse` inside it skips the checks those calls get on their own. Run `hedge heavy -- <build or test>` in one call, and the merge, enqueue or decision in a call of its own.";
const fullSha = /^[0-9a-f]{40}$/;
const strictMergeFlags = new Set(["-R", "--repo", "-m", "--merge", "-s", "--squash", "-r", "--rebase", "--match-head-commit", "--disable-auto"]);
const directMerge = (head: string | undefined, loose: boolean) => ({ ...head === undefined ? {} : { head }, ...loose || !fullSha.test(head ?? "") ? { refusal: strictMergeReason } : {} });
const unnamedReason = (what: string) => `Hedge blocked this command: it ${what} without naming the PR, so the merge gate cannot check it. Name the PR by number and repository: ${oneShape}.`;

export type IntentIO = {
  readText: (path: string) => string | undefined;
  checkoutRepo: (cwd: string) => string | undefined;
  ghRepo?: string;
  aliases?: () => Record<string, string> | undefined;
};

const ghConfig = () => join(process.env.GH_CONFIG_DIR || (process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "gh") : join(homedir(), ".config/gh")), "config.yml");

export function ghAliases(config = ghConfig()): Record<string, string> | undefined {
  if (!isAbsolute(config)) return undefined;
  let text: string;
  try { text = readFileSync(config, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined; }
  const aliases = aliasesIn(text);
  return aliases && Object.values(aliases).every((alias) => typeof alias === "string") ? aliases as Record<string, string> : undefined;
}

/** The repository gh picks in a checkout from its remotes: the one `gh repo set-default` resolved, or the only GitHub remote. More than one without a default is no answer, so the PR must be named with its repository. */
export function ghBaseRepo(remoteConfig: string): string | undefined {
  const remotes = new Map<string, { url?: string; resolved?: string }>();
  for (const line of remoteConfig.split("\n")) {
    const entry = line.match(/^remote\.(.+)\.(url|gh-resolved) (.+)$/);
    if (!entry) continue;
    const remote = remotes.get(entry[1]!) ?? {};
    if (entry[2] === "url") remote.url = entry[3]!.trim(); else remote.resolved = entry[3]!.trim();
    remotes.set(entry[1]!, remote);
  }
  const resolved = [...remotes.values()].find((remote) => remote.resolved);
  if (resolved) return resolved.resolved === "base" ? githubSlug(resolved.url ?? "") : repoSlug.test(resolved.resolved!) ? resolved.resolved : undefined;
  const slugs = new Set([...remotes.values()].flatMap((remote) => githubSlug(remote.url ?? "") ?? []).map((slug) => slug.toLowerCase()));
  return slugs.size === 1 ? [...remotes.values()].map((remote) => githubSlug(remote.url ?? "")).find(Boolean) : undefined;
}

const maxPayload = 1 << 20;

export function readPayload(path: string, afterCheck = () => {}): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > maxPayload) return undefined;
    afterCheck();
    return readFileSync(fd, "utf8");
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export const realIntentIO: IntentIO = {
  readText: (path) => readPayload(path),
  checkoutRepo: (cwd) => {
    const child = Bun.spawnSync(["git", "-C", cwd, "config", "--get-regexp", "^remote\\..*\\.(url|gh-resolved)$"], { stdout: "pipe", stderr: "ignore" });
    return child.exitCode === 0 ? ghBaseRepo(child.stdout.toString()) : undefined;
  },
  ghRepo: process.env.GH_REPO,
  aliases: () => ghAliases(),
};

const prUrl = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)\/?$/i;
const repoSlug = /^[\w.-]+\/[\w.-]+$/;

function namedPr(gh: Gh, found: Command, cwd: string | undefined, io: IntentIO): { repository: string; pr: number } | undefined {
  const target = gh.operands.find((operand) => !operand.startsWith("-"));
  const url = target?.match(prUrl);
  if (url) return { repository: url[1]!, pr: Number(url[2]) };
  if (!target || !/^\d+$/.test(target)) return undefined;
  const repository = repositoryOf(gh, found, cwd, io);
  return repository ? { repository, pr: Number(target) } : undefined;
}

function repositoryOf(gh: Gh, found: Command, cwd: string | undefined, io: IntentIO) {
  const flagged = values(gh, "-R", "--repo").at(-1);
  const named = flagged ?? found.env.get("GH_REPO") ?? io.ghRepo;
  if (named) return repoSlug.test(named) ? named : named.match(/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
  return cwd ? io.checkoutRepo(resolve(cwd, found.chdir ?? ".")) : undefined;
}

const stdinPath = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/(?:self|\d+)\/fd\/\d+)$/;
const home = (path: string) => path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

const builtAtRunTime = /[$`]/;
const runTimeMark = "\u0000";
const isRunTime = (value: string) => value.endsWith(runTimeMark);
const ghPlaceholder = /\{(?:owner|repo|branch)\}|:(?:owner|repo|branch)\b/;
const unreadByTrunk = /^repos\/[\w.-]+\/[\w.-]+\/(?:pulls\/(?:\d+\/comments(?:\/\d+\/replies)?|comments\/\d+)|stacks)$/;
const graphqlCall = /(?<!\w)(?:(?<=(?:^|\})[\s,]*)(mutation|query|subscription)[\s,]+)?([A-Za-z_]\w*)[\s,]*\(/g;
const postingField = (name: string) => (/^(?:add|update|submit)/.test(name) && /Comment|Review/.test(name)) || /^update(?:PullRequest|Issue)$/.test(name);
const lineEnd = (char: string | undefined) => char === "\n" || char === "\r";

function graphqlCode(query: string): string {
  let code = "";
  let index = 0;
  while (index < query.length) {
    if (query[index] === "#") {
      while (index < query.length && !lineEnd(query[index])) index++;
      code += " ";
    } else if (query.startsWith('"""', index)) {
      index += 3;
      while (index < query.length && !query.startsWith('"""', index)) index += query.startsWith('\\"""', index) ? 4 : 1;
      index += 3;
      code += " ";
    } else if (query[index] === '"') {
      index++;
      while (index < query.length && query[index] !== '"' && !lineEnd(query[index])) index += query[index] === "\\" && !lineEnd(query[index + 1]) ? 2 : 1;
      if (query[index] === '"') index++;
      code += " ";
    } else code += query[index++];
  }
  return code;
}

const postsText = (query: string) => [...graphqlCode(query).matchAll(graphqlCall)].some(([, keyword, name]) => !keyword && postingField(name!));
const readAt = (found: Command, cwd: string | undefined, io: IntentIO, path: string) => io.readText(resolve(cwd ?? ".", found.chdir ?? ".", home(path)));

function sentTexts(found: Command, cwd: string | undefined, io: IntentIO, inline: string[], files: string[], built: boolean) {
  const paths = files.map((path) => stdinPath.test(path) ? "-" : path);
  const piped = paths.includes("-") && !found.stdin;
  const read = paths.map((path) => path === "-" ? found.stdin?.body ?? "" : readAt(found, cwd, io, path));
  const texts = [...inline, ...read.filter((text) => text !== undefined)];
  const runTime = built || found.name === "xargs" || (paths.includes("-") && found.stdin?.expands === true);
  return { texts: [...texts, ...texts.flatMap(jsonStrings)], unread: read.includes(undefined) || runTime, missing: read.includes(undefined), built: runTime, dollar: texts.some((text) => builtAtRunTime.test(text)), piped };
}

function runTimeFields(fields: string[], typed: string[], graphql: boolean, bodyFromInput: boolean, readQuery: (path: string) => string | undefined) {
  const built = fields.filter(isRunTime);
  const key = (field: string) => field.replace(/=.*$/s, "");
  const named = (field: string, name: string) => builtAtRunTime.test(key(field)) || fieldName(key(field)).toLowerCase() === name;
  if (bodyFromInput) return false;
  if (!graphql) return built.some((field) => named(field, "body"));
  const queries = fields.filter((field) => key(field) === "query").map((field) => field.slice("query=".length)).map((query) => query.startsWith("@") ? readQuery(query.slice(1)) : query);
  const filled = typed.some((field) => key(field) === "query" && !field.startsWith("query=@") && ghPlaceholder.test(field));
  const quiet = !filled && queries.length > 0 && queries.every((query) => query !== undefined && !postsText(query));
  return built.some((field) => named(field, "query")) || (built.length > 0 && !quiet);
}

function jsonStrings(text: string): string[] {
  if (!/^\s*[{[]/.test(text)) return [];
  try { return strings(JSON.parse(text)); } catch { return []; }
}

type Sent = { texts: string[]; unread: boolean; missing: boolean; built: boolean; dollar: boolean; piped: boolean };
const readsEnqueue = ({ texts, built, dollar }: Sent, raw: string) => texts.some((text) => enqueueLine.test(text)) || ((built || dollar) && mentionsEnqueue.test(raw));
const sendsEnqueue = (sent: Sent, raw: string) => sent.unread || sent.piped || readsEnqueue(sent, raw);
const elsewhere = (sent: Sent, raw: string): MergeIntent => ({ targets: [], refusal: readsEnqueue(sent, raw) ? otherEndpointReason : unreadPayloadReason });

const readOptions = {
  curl: { flags: "sSiILfvk", valued: "HoAwm", long: ["silent", "show-error", "include", "head", "location", "fail", "verbose", "insecure", "compressed"], longValued: ["header", "output", "user-agent", "write-out", "max-time", "connect-timeout"] },
  wget: { flags: "qvNS", valued: "OoUT", long: ["quiet", "verbose", "no-verbose", "server-response"], longValued: ["header", "output-document", "output-file", "user-agent", "timeout"] },
};
const readMethod = /^(?:GET|HEAD)$/i;

function httpWrites(tool: "curl" | "wget", args: string[]): boolean {
  const { flags, valued, long, longValued } = readOptions[tool];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("-") || arg === "-" || (tool === "wget" && arg === "-nv")) continue;
    if (arg.startsWith("--")) {
      const [name = "", value] = arg.slice(2).split(/=(.*)/s);
      if (long.includes(name) && value === undefined) continue;
      if (longValued.includes(name)) { if (value === undefined) index++; continue; }
      if (["request", "method"].includes(name) && readMethod.test(value ?? args[++index] ?? "")) continue;
      return true;
    }
    let at = 1;
    while (at < arg.length && flags.includes(arg[at]!)) at++;
    if (at === arg.length) continue;
    if (valued.includes(arg[at]!)) { if (at === arg.length - 1) index++; continue; }
    if (tool === "curl" && arg[at] === "X" && readMethod.test(arg.slice(at + 1) || args[++index] || "")) continue;
    return true;
  }
  return false;
}

const payloadFiles = (args: string[]) => args.flatMap((arg, index) => {
  const attached = arg.match(/^(?:--data(?:-\w+)?|--json|--form|-F|-d)=?(.+)$/)?.[1] ?? arg.match(/^-T(.+)$/)?.[1];
  const value = /^(?:-d|--data(?:-\w+)?|--json|-F|--form)$/.test(arg) ? args[index + 1] : attached;
  if (/^(?:-T|--upload-file)$/.test(arg)) return args[index + 1] ?? [];
  if (attached !== undefined && arg.startsWith("-T")) return attached;
  return value?.match(/^(?:[^=@]*=)?[@<](.+)$/)?.[1] ?? [];
});

function ghArguments({ name, args }: Command) {
  if (name === "gh") return args;
  return name === "xargs" && args.includes("gh") ? args.slice(args.indexOf("gh") + 1) : undefined;
}

function unreadAlias(args: string[], io: IntentIO) {
  const said = `${args.join(" ")} `;
  const spaced = Object.keys(io.aliases?.() ?? {}).find((name) => /\s/.test(name) && said.startsWith(`${name.trim().split(/\s+/).join(" ")} `));
  return spaced ?? args[0] ?? "";
}

function expandAlias(args: string[], io: IntentIO): string[] | undefined {
  const [first = "", ...rest] = args;
  const aliases = io.aliases ? io.aliases() : {};
  if (!aliases) return undefined;
  const said = `${args.join(" ")} `;
  if (Object.keys(aliases).some((name) => /\s/.test(name) && said.startsWith(`${name.trim().split(/\s+/).join(" ")} `))) return undefined;
  if (ghGroups.has(first) || first.startsWith("-")) return args;
  const alias = aliases[first];
  if (alias === undefined) return args;
  if (alias.startsWith("!") || /\$\d|\$@|['"\\]/.test(alias)) return undefined;
  return [...alias.split(/\s+/).filter(Boolean), ...rest];
}

const mergesStack = (args: string[]) => operandsOf(stackArgs("gh", args) ?? [])[1] === "merge";

function commandIntent(found: Command, raw: string, cwd: string | undefined, io: IntentIO): MergeIntent {
  const name = basename(found.name);
  if (name === "trunk" && found.args.includes("merge")) return { targets: [], refusal: cliReason };
  if (["curl", "wget", "http", "https", "xh"].includes(name)) {
    const payloads = payloadFiles(found.args).map((path) => path === "-" ? found.stdin?.body : io.readText(resolve(cwd ?? ".", found.chdir ?? ".", path)));
    const sent = [...found.args, found.stdin?.body ?? "", ...payloads.filter((text) => text !== undefined)].join("\n");
    const writes = name === "curl" || name === "wget" ? httpWrites(name, found.args) : true;
    const opaque = payloads.includes(undefined) && /github/i.test(raw);
    return writes && (opaque || mentionsEnqueue.test(sent) || graphqlMerge.test(sent) || restMerge.test(sent)) ? { targets: [], refusal: rawReason } : { targets: [] };
  }
  if (mergesStack(name === "gh-stack" ? ["stack", ...found.args] : [])) return { targets: [], refusal: stackMergeReason };
  const written = ghArguments(found);
  if (!written) return { targets: [] };
  if (io.aliases && !io.aliases()) return { targets: [], refusal: ghConfigReason };
  const args = expandAlias(written, io);
  if (!args) return { targets: [], refusal: shellAliasReason(unreadAlias(written, io)) };
  if (mergesStack(args)) return { targets: [], refusal: stackMergeReason };
  const gh = parseGh(inOrder(args));
  const offset = found.args.length - written.length;
  const markedArgs = expandAlias(written.map((arg, index) => found.argExpands[offset + index] ? `${arg}${runTimeMark}` : arg), io) ?? [];
  const marked = parseGh(inOrder(markedArgs));
  const unfixed = found.args.some((_, index) => index >= offset && (found.argExpands[index] || found.argSubstitutions[index]?.length || /[*?[{]|^~|=~/.test((found.rawArgs[index] ?? "").replace(/'[^']*'|"(?:[^"\\]|\\.)*"|\\.|\{(?:owner|repo|branch)\}/gs, "x"))));
  const builtBody = () => values(marked, "-b", "--body", "-F", "--body-file").some(isRunTime);
  if ((gh.group === "pr" || gh.group === "issue") && gh.action === "comment") {
    const sent = sentTexts(found, cwd, io, values(gh, "-b", "--body"), values(gh, "-F", "--body-file"), builtBody());
    if (!sendsEnqueue(sent, raw)) return { targets: [] };
    const named = namedPr(gh, found, cwd, io);
    const reads = readsEnqueue(sent, raw);
    const unread = reads ? {} : { unreadOnly: true as const };
    if (!named) return { targets: [], refusal: unnamedReason(reads ? "posts `/trunk merge`" : "posts a comment"), ...unread };
    return { targets: [{ ...named, via: `gh ${gh.group} comment${reads ? "" : unreadVia}` }], ...unread };
  }
  if (gh.group === "pr" && gh.action === "review") {
    const sent = sentTexts(found, cwd, io, values(gh, "-b", "--body"), values(gh, "-F", "--body-file"), builtBody());
    return sendsEnqueue(sent, raw) ? elsewhere(sent, raw) : { targets: [] };
  }
  if (gh.group === "pr" && gh.action === "merge") {
    const unlisted = gh.operands.length > 1 || gh.operands.some((operand) => /^\$?-/.test(operand)) || [...gh.flags.keys()].some((flag) => !strictMergeFlags.has(flag));
    if (!unfixed && !unlisted && found.name !== "xargs" && /^(?:|1|t|true)$/i.test(values(gh, "--disable-auto").at(-1) ?? "false")) return { targets: [] };
    const named = namedPr(gh, found, cwd, io);
    if (!named) return { targets: [], refusal: unnamedReason("merges a PR") };
    const byUrl = prUrl.test(gh.operands.find((operand) => !operand.startsWith("-")) ?? "");
    const strategies = parseGh(inOrder(markedArgs.map((arg) => arg.replace(/^--(merge|squash|rebase)(?==|$)/, (_, name: string) => `-${name[0]}`))));
    const methods = ["-m", "-s", "-r"].map((name) => strategies.flags.get(name)?.at(-1)).filter((last) => last !== undefined && !/^(?:false|f|0)$/i.test(last));
    const loose = unfixed || methods.length !== 1 || !(byUrl || values(gh, "-R", "--repo").length) || values(gh, "-R", "--repo").some((repo) => !repo.trim()) || new Set(values(gh, "-R", "--repo")).size > 1 || gh.operands.length !== 1 || unlisted;
    return { targets: [{ ...named, via: "gh pr merge", direct: directMerge(values(marked, "--match-head-commit").at(-1), loose || found.name === "xargs") }] };
  }
  if (gh.group !== "api") return { targets: [] };
  const fields = values(gh, "-f", "--raw-field", "-F", "--field");
  const inline = [...fields, ...fields.map((field) => field.replace(/^[^=]*=/, ""))];
  const fieldFiles = values(gh, "-F", "--field").flatMap((field) => field.match(/^[^=]*=@(.+)$/s)?.[1] ?? []);
  let endpoint = endpointOf(gh).replace(/[?#].*$/s, "").replace(/\/$/, "");
  const sent = sentTexts(found, cwd, io, inline, values(gh, "--input").length > 0 ? values(gh, "--input") : fieldFiles, values(marked, "--input").some(isRunTime) || runTimeFields(values(marked, "-f", "--raw-field", "-F", "--field"), values(marked, "-F", "--field"), endpoint === "graphql", values(gh, "--input").length > 0, (path) => stdinPath.test(path) ? found.stdin?.body : readAt(found, cwd, io, path)));
  if (endpoint === "graphql") return sent.piped || sent.unread || sent.texts.some((text) => mentionsEnqueue.test(text) || graphqlMerge.test(text)) || mentionsEnqueue.test(raw) ? { targets: [], refusal: graphqlReason } : { targets: [] };
  if (/\{owner\}|\{repo\}|:owner|:repo/.test(endpoint)) {
    const [owner, repo] = (repositoryOf(gh, found, cwd, io) ?? "/").split("/");
    endpoint = endpoint.replace(/\{owner\}|:owner/, owner ?? "").replace(/\{repo\}|:repo/, repo ?? "");
  }
  const method = values(parseGh(inOrder(args).map((arg) => arg.replace(/^--method(?==|$)/, "-X"))), "-X").at(-1)?.toUpperCase() ?? (fields.length || values(gh, "--input").length ? "POST" : "GET");
  const namesMerge = [gh.action, ...gh.operands].some((word) => /^(?:https?:\/\/[^/]+\/(?:api\/v3\/)?|\/)?repos\/.+\/pulls\/[^/]+\/merge(?:-async)?\/?$/i.test(word.replace(/[?#].*$/s, "")));
  if (namesMerge && unfixed) return { targets: [], refusal: strictMergeReason };
  if ((method === "GET" || method === "HEAD") && found.name !== "xargs") return { targets: [] };
  if (/%(?:2f|5c)/i.test(endpointOf(gh))) return { targets: [], refusal: encodedEndpointReason };
  const opaque = !unreadByTrunk.test(endpoint) || isRunTime(endpointOf(marked)) || found.name === "xargs";
  const scoped = opaque ? sent : { ...sent, unread: sent.missing, built: false, piped: false };
  const comment = endpoint.match(/^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/comments$/);
  const posted = (reads: boolean): MergeIntent => ({ targets: [{ repository: comment![1]!, pr: Number(comment![2]), via: `gh api issues/<n>/comments${reads ? "" : unreadVia}` }], ...reads ? {} : { unreadOnly: true as const } });
  if (comment && method === "POST" && sent.piped) return posted(false);
  const merge = endpoint.match(/^repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)\/merge$/);
  if (!merge && /(?:^|\/)pulls\/[^/]+\/merge(?:-async)?$/i.test(endpoint)) return { targets: [], refusal: strictMergeReason };
  const shas = values(marked, "-f", "--raw-field").flatMap((field) => field.match(/^sha=(.*)$/s)?.[1] ?? []);
  const sha = shas.length === 1 ? shas[0] : undefined;
  if (merge) return { targets: [{ repository: merge[1]!, pr: Number(merge[2]), via: "gh api pulls/<n>/merge", direct: directMerge(sha, values(gh, "--input").length > 0 || found.name === "xargs" || values(gh, "-F", "--field").some((field) => /^sha(?:[=[]|$)/.test(field))) }] };
  if (!sendsEnqueue({ ...scoped, piped: false }, raw)) return { targets: [] };
  if (comment && method === "POST") return posted(readsEnqueue(scoped, raw));
  return elsewhere(scoped, raw);
}

function strings(value: unknown): string[] {
  const found: string[] = [];
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === "string") found.push(next);
    else if (next && typeof next === "object") for (const inner of Object.values(next)) pending.push(inner);
  }
  return found;
}

const reads = /(?:^|_|__)(?:get|list|search|read|fetch)(?:_|$)/i;
const repositoryKeys = ["repository_full_name", "repo_full_name", "full_name", "repository", "nameWithOwner"];
const numberKeys = ["pull_number", "pullNumber", "pr_number", "prNumber", "issue_number", "issueNumber", "number"];

function serverPr({ owner, repo, pullNumber }: Record<string, unknown>): { repository: string; pr: number } | undefined {
  if (typeof owner !== "string" || typeof repo !== "string" || !/^\d+$/.test(typeof pullNumber === "number" || typeof pullNumber === "string" ? String(pullNumber) : "")) return undefined;
  return repoSlug.test(`${owner}/${repo}`) ? { repository: `${owner}/${repo}`, pr: Number(pullNumber) } : undefined;
}

function mcpPr(input: Record<string, unknown>): { repository: string; pr: number } | undefined {
  const full = repositoryKeys.map((key) => input[key]).find((value): value is string => typeof value === "string" && repoSlug.test(value));
  const repository = full ?? (typeof input.owner === "string" && typeof input.repo === "string" ? `${input.owner}/${input.repo}` : undefined);
  const number = numberKeys.map((key) => input[key]).find((value) => /^\d+$/.test(String(value ?? "")));
  return repository && repoSlug.test(repository) && number !== undefined ? { repository, pr: Number(number) } : undefined;
}

const t3Tool = /^mcp__t3[-_]code__/;

function t3Pr(input: Record<string, unknown>): { repository: string; pr: number } | undefined {
  const { repository, number } = input;
  return typeof repository === "string" && repoSlug.test(repository) && Number.isSafeInteger(number) && Number(number) > 0 ? { repository, pr: Number(number) } : undefined;
}

const trimmed = (value: unknown) => typeof value === "string" ? [value.trim()] : [];

function t3Posts(name: string, input: Record<string, unknown>): string[] {
  if (name === "pull_request_respond") return trimmed(input.body);
  if (name !== "pull_request_review") return [];
  const comments = Array.isArray(input.comments) ? input.comments as unknown[] : [];
  return [...typeof input.body === "string" ? [input.body] : [], ...comments.flatMap((comment) => trimmed((comment as { body?: unknown } | null)?.body))];
}

function mcpIntent(tool: string, input: Record<string, unknown>): MergeIntent {
  const name = tool.replace(/^mcp__.*?__/, "");
  if (reads.test(name)) return { targets: [] };
  const merges = /merge/i.test(name) && !/disable|update_pull_request_branch/i.test(name);
  const t3 = t3Tool.test(tool);
  const writesComment = t3 || /comment|review/i.test(name);
  const sent = () => t3 ? t3Posts(name, input) : strings(input);
  if (!merges && !(writesComment && sent().some((text) => enqueueLine.test(text)))) return { targets: [] };
  if (!merges && (/review/i.test(name) || input.reviewThreadId != null)) return { targets: [], refusal: otherEndpointReason };
  const named = t3 ? t3Pr(input) : name === "merge_pull_request" ? serverPr(input) : mcpPr(input);
  if (!named) return { targets: [], refusal: unnamedReason(merges ? "merges a PR" : "posts `/trunk merge`") };
  if (!merges) return { targets: [{ ...named, via: `${tool} comment` }] };
  const head = t3 || name === "merge_pull_request" ? input.expectedHeadSha : undefined;
  return { targets: [{ ...named, via: tool, direct: directMerge(typeof head === "string" ? head : undefined, t3 && ["auto", "stack"].some((key) => key in input && input[key] !== false)) }] };
}

const isDecision = (word: string) => /(?:^|\/)decision(?:\.[cm]?[jt]s)?$/.test(word);
const decides = (verbs: RegExp) => (found: Command) => [found.name, ...found.args].some((word, index, words) => {
  const next = words[index + 1] ?? "";
  return (isDecision(word) && (verbs.test(next) || /[$`*?[{~]/.test(next))) || (/[$`*?[{~]/.test(word) && verbs.test(next));
});
const writesDecision = decides(/^(?:record|void|reverse)$/);
const runsAround = (found: Command) => decides(/^(?:void|reverse)$/)(found) || [found.name, ...found.args].some((word) => /[$`]/.test(found.name) && /^(?:merge|void|reverse)$/.test(word));

const programRunners = new Set([...shells, "eval", "source", ".", "env", "sudo", "doas", "exec", "command", "builtin", "nohup", "nice", "timeout", "time", "stdbuf", "setsid", "xargs"]);

const xargsValued = new Set([..."adEIJLnPRsS"]);
const xargsOptional = new Set([..."eil"]);
const xargsLongValued = new Set(["arg-file", "delimiter", "max-args", "max-chars", "max-procs", "process-slot-var"]);
const xargsLongFlags = new Set(["null", "no-run-if-empty", "verbose", "interactive", "open-tty", "exit", "show-limits", "version", "help", "max-lines", "eof"]);

function xargsScan(args: string[]): { program?: string; replacement?: string } | undefined {
  let replacement: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") return { program: args[index + 1], replacement };
    if (!arg.startsWith("-") || arg === "-") return { program: arg, replacement };
    if (arg.startsWith("--")) {
      const [name, value] = arg.slice(2).split(/=(.*)/s);
      if (name === "replace") replacement = value || "{}";
      else if (!xargsLongValued.has(name!) && !xargsLongFlags.has(name!)) return undefined;
      else if (value === undefined && xargsLongValued.has(name!)) index++;
      continue;
    }
    for (let at = 1; at < arg.length; at++) {
      const letter = arg[at]!;
      const rest = arg.slice(at + 1);
      if (xargsOptional.has(letter)) { if (letter === "i") replacement = rest || "{}"; break; }
      if (!xargsValued.has(letter)) continue;
      const value = rest || args[++index] || "";
      if (letter === "I" || letter === "J") replacement = value;
      break;
    }
  }
  return { replacement };
}

const xargsBuildsCommand = (found: Command) => {
  if (basename(found.name) !== "xargs") return false;
  const scan = xargsScan(found.args);
  if (!scan) return true;
  const { program, replacement } = scan;
  const gh = ghArguments(found);
  if (gh) return replacement !== undefined || !ghGroups.has(parseGh(inOrder(gh)).group) || !parseGh(inOrder(gh)).action;
  if (program === undefined) return false;
  const name = basename(program);
  return (!!replacement && program.includes(replacement)) || /[$`{]/.test(program) || ghWord(name) || programRunners.has(name) || httpClients.has(name);
};
const sourcesUnread = (found: Command) => ["source", "."].includes(basename(found.name)) && (found.rawArgs.some((arg) => /[$`]/.test(arg) || arg.startsWith("<(")) || found.args.some((arg) => stdinPath.test(arg)));
const shellPositional = (found: Command) => shells.has(basename(found.name)) && found.args.some((arg) => /\$(?:0|@|\*|\{[0@*])/.test(arg));
const builtName = (found: Command) => /[$`]/.test(found.rawName) || expansionPattern.test(found.bare[0] ?? "") || xargsBuildsCommand(found) || sourcesUnread(found) || shellPositional(found);
const wordsOf = (found: Command) => [found.rawName, ...found.rawArgs, ...found.args];
const stdinReaders = new Set(["read", "mapfile", "readarray", "done", "}", ")", "fi", "esac"]);
const textRunners = new Set(["eval", "source", ".", ...shells]);
const reference = /\$\{?([!]?)([A-Za-z_]\w*|[@*0-9])/g;
const mergeEndpoint = (text: string) => /pulls\/[^/\s]+\/merge/i.test(text) || graphqlMerge.test(text) || restMerge.test(text) || mentionsEnqueue.test(text);
const tokensOf = (text: string) => text.toLowerCase().replace(/['"\\]/g, "").split(/(?:[\s;&|()<>{}`$=,]|:[-=+?]?)+/).filter(Boolean);
function ghWord(word: string) { return /(?:^|\/)gh(?:-[\w-]+)?$/.test(word); }
const httpClients = new Set(["curl", "wget", "http", "https", "xh"]);

type Signs = { gh: boolean; group: boolean; client: boolean; merge: boolean; endpoint: boolean; runner: boolean };
const noSigns: Signs = { gh: false, group: false, client: false, merge: false, endpoint: false, runner: false };
const joined = (one: Signs, other: Signs): Signs => ({ gh: one.gh || other.gh, group: one.group || other.group, client: one.client || other.client, merge: one.merge || other.merge, endpoint: one.endpoint || other.endpoint, runner: one.runner || other.runner });
const merges = (signs: Signs, unknownName: boolean) => ((signs.gh || (unknownName && signs.group)) && signs.merge) || (signs.endpoint && (signs.gh || signs.client || unknownName));

type RunTimeCall = {
  commands: Command[];
  functions: Set<string>;
  mergeAliases: Set<string>;
  setOtherwise: Set<string>;
  computed: Set<string>;
  written: Set<string>;
  assigned: Map<string, Set<string>>;
  nestedMerges: (text: string) => boolean;
};

const signsOf = (words: string[], text: string, mergeAliases: Set<string>): Signs => ({
  gh: words.some(ghWord),
  group: words.includes("pr"),
  client: words.some((word) => httpClients.has(basename(word))),
  merge: words.some((word) => word === "merge" || mergeAliases.has(word)),
  endpoint: mergeEndpoint(text),
  runner: words.some((word) => textRunners.has(basename(word))),
});
const splitSigns = (texts: string[], mergeAliases: Set<string>) => texts.reduce((signs, text) => joined(signs, signsOf(tokensOf(text), text, mergeAliases)), noSigns);
const wholeSigns = (words: string[], mergeAliases: Set<string>) => words.reduce((signs, word) => joined(signs, signsOf([word.toLowerCase()], word, mergeAliases)), noSigns);

const namesSetOtherwise = (raw: string) => new Set([...raw.matchAll(/(?<![\w$!{#/.-])([A-Za-z_]\w*)(?!\w|=(?!\())/g)].map(([, name]) => name!));
const declarers = new Set(["declare", "typeset", "local"]);

function namesComputed(commands: Command[]) {
  const computed = new Set<string>();
  for (const found of commands) {
    if (declarers.has(basename(found.name)) && found.args.some((arg) => /^-\w*n/.test(arg))) for (const arg of found.args) computed.add(arg.replace(/=.*$/s, ""));
    for (const [name, value] of found.env) if (/[$`]/.test(value)) computed.add(name);
  }
  return computed;
}

function assignedValues(commands: Command[]) {
  const assigned = new Map<string, Set<string>>();
  for (const { env } of commands) for (const [name, value] of env) assigned.set(name, (assigned.get(name) ?? new Set()).add(value));
  return assigned;
}

const writtenBy = (found: Command) => [...found.writes, ...basename(found.name) === "tee" ? found.args : []];
const filesWritten = (commands: Command[]) => new Set(commands.flatMap(writtenBy).map(normalize));

type Reach = { signs: Signs; unknownName: boolean };

function reachOf(found: Command, piped: boolean, call: RunTimeCall, valueSigns: Map<string, Signs>): Reach | "everything" {
  if (piped || found.args.some((arg) => call.written.has(normalize(arg)))) return "everything";
  const refs = [found.rawName, ...found.rawArgs, found.stdin?.body ?? ""].flatMap((word) => [...word.matchAll(reference)]);
  if (refs.some(([, indirect, name]) => indirect || !/^[A-Za-z_]/.test(name!) || call.setOtherwise.has(name!) || call.computed.has(name!))) return "everything";
  const own = splitSigns([found.rawName, ...found.rawArgs.filter((arg) => /[$`]|[<>]\(/.test(arg)), found.stdin?.body ?? ""], call.mergeAliases);
  const signs = refs.reduce((all, [, , name]) => joined(all, valueSigns.get(name!) ?? noSigns), own);
  const named = /^"?\$\{?([A-Za-z_]\w*)\}?"?$/.exec(found.rawName)?.[1];
  return signs.runner ? "everything" : { signs: joined(signs, wholeSigns(found.args, call.mergeAliases)), unknownName: !named || !call.assigned.has(named) };
}

function runTimeName(call: RunTimeCall): string | undefined {
  let everything: boolean | undefined;
  const runs = (found: Command) => builtName(found) || call.functions.has(found.name) || stdinReaders.has(basename(found.name));
  const read = () => {
    const runArgs = new Set(call.commands.filter(runs).flatMap((found) => found.args.map(normalize)));
    const feedsRun = (found: Command) => writtenBy(found).some((file) => runArgs.has(normalize(file)));
    return [...call.commands.flatMap(wordsOf), ...call.commands.filter((found, index) => runs(found) || feedsRun(found) || (found.after === "|" && runs(call.commands[index + 1]!))).map((found) => found.stdin?.body ?? ""), ...[...call.assigned.values()].flatMap((values) => [...values])];
  };
  const mergesAnywhere = () => everything ??= merges(splitSigns(read(), call.mergeAliases), true);
  if (call.functions.size && mergesAnywhere()) return [...call.functions][0];
  const valueSigns = new Map([...call.assigned].map(([name, values]) => [name, splitSigns([...values], call.mergeAliases)]));
  for (const [index, found] of call.commands.entries()) {
    if (!builtName(found)) continue;
    const reach = reachOf(found, call.commands[index - 1]?.after === "|", call, valueSigns);
    if (reach === "everything" ? mergesAnywhere() : merges(reach.signs, reach.unknownName) || [found.args.join(" "), ...found.args].some((text) => /[\s;&|`$()<>]/.test(text) && call.nestedMerges(text))) return found.rawName;
  }
  return undefined;
}

const definedName = (found: Command) => {
  if (found.definesFunction) return [found.name];
  if (found.name === "function" && found.args[0]) return [found.args[0].replace(/\(\)$/, "")];
  return found.name === "alias" ? found.args.map((arg) => arg.replace(/=.*$/s, "")) : [];
};
const functionsIn = (commands: Command[]) => new Set(commands.flatMap(definedName));
const mergeAliasesIn = (io: IntentIO) => new Set(Object.entries(io.aliases?.() ?? {}).flatMap(([name, expansion]) => tokensOf(expansion).includes("merge") || mergeEndpoint(expansion) || expansion.startsWith("!") ? [name.toLowerCase()] : []));

function runTimeIn(call: ToolCall, command: string, commands: Command[], exempt: string[], io: IntentIO) {
  const functions = functionsIn(commands);
  if (!functions.size && !commands.some(builtName)) return undefined;
  const mergeAliases = mergeAliasesIn(io);
  const nestedMerges = (text: string) => {
    try { commandsIn(text); }
    catch { return merges(splitSigns([text], mergeAliases), true); }
    const inner = mergeIntent({ ...call, tool_input: { ...call.tool_input, command: text } }, text, exempt, io);
    return inner.targets.length > 0 || (inner.exempt?.length ?? 0) > 0 || inner.refusal !== undefined;
  };
  return runTimeName({ commands, functions, mergeAliases, setOtherwise: namesSetOtherwise(command), computed: namesComputed(commands), written: filesWritten(commands), assigned: assignedValues(commands), nestedMerges });
}

export type ToolCall = { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };

/** What a tool call would enqueue in the Trunk merge queue or merge; targets in exempt repositories skip the gate pass and keep only the hold on gaps an agent accepted. */
export function mergeIntent(call: ToolCall, command: string, exempt: string[], io: IntentIO = realIntentIO): MergeIntent {
  const tool = call.tool_name ?? "";
  let intent: MergeIntent = { targets: [] };
  if (shellTools.has(tool)) {
    if (!command) return intent;
    const refused = shellRefusal(command);
    if (refused) return { targets: [], refusal: refused };
    if (/(?:^|[\s;&|(/])env\b[^\n;&|]*\s(?:-[a-zA-Z]*S|--split-string)/.test(command) && /\b(?:gh|trunk|curl|wget)\b/.test(command)) return { targets: [], refusal: splitStringReason };
    let commands: Command[];
    try { commands = commandsIn(command); }
    catch { return mentionsEnqueue.test(command) || graphqlMerge.test(command) || restMerge.test(command) ? { targets: [], refusal: rawReason } : intent; }
    const dirs = new Map<Scope, string[]>();
    const cwdIn = (scope: Scope | undefined): string | undefined => scope === undefined ? call.cwd : dirs.get(scope)?.at(-1) ?? cwdIn(scope.parent);
    let parts = 0;
    let unreadParts = 0;
    for (const found of commands) {
      const name = basename(found.name);
      if (name === "cd" || name === "pushd" || name === "popd") {
        const stack = dirs.get(found.scope) ?? [cwdIn(found.scope) ?? "."];
        const to = found.args.find((arg) => !arg.startsWith("-") && !arg.startsWith("+"));
        if (name === "popd") { if (stack.length > 1) stack.pop(); }
        else if (name === "pushd") stack.push(resolve(stack.at(-1)!, home(to ?? "~")));
        else stack.splice(-1, 1, resolve(stack.at(-1)!, home(to ?? "~")));
        dirs.set(found.scope, stack);
        continue;
      }
      const read = commandIntent(found, command, cwdIn(found.scope), io);
      const one = found.heavy && (read.targets.length || read.refusal || runsAround(found)) ? { targets: [], refusal: heavyReason } : read;
      if (one.targets.length || one.refusal) { parts++; if (one.unreadOnly) unreadParts++; }
      intent = { targets: [...intent.targets, ...one.targets], refusal: intent.refusal ?? one.refusal };
    }
    if (parts > 0 && parts === unreadParts) intent.unreadOnly = true;
    if (intent.targets.some((target) => target.direct) && commands.some(writesDecision)) return { targets: [], refusal: batchReason };
    const runTime = intent.refusal ? undefined : runTimeIn(call, command, commands, exempt, io);
    if (runTime) return { targets: [], refusal: runTimeNameReason(runTime) };
  } else if (/github/i.test(tool) || t3Tool.test(tool)) intent = mcpIntent(tool, call.tool_input ?? {});
  const skipping = intent.targets.filter((target) => isExempt(target.repository, exempt));
  return { ...intent, targets: intent.targets.filter((target) => !skipping.includes(target)), ...skipping.length ? { exempt: skipping } : {} };
}

async function directRisk(target: MergeTarget, pull: Pull, io: GateIO, events: LedgerEvent[], decisions: DecisionState[], person: string): Promise<string | undefined> {
  const layer = { repository: target.repository, pr: target.pr, head: pull.head };
  const ref = `${target.repository}#${target.pr}`;
  const card = `Ask ${person} on a merge card with exactly the question "${mergeCardQuestion(layer, pull.head)}", with the options "${mergeCardChoice}" and "${keepOpenChoice}", and record their answer, either one, in this thread with \`hedge decision record --mark 👤 --class merge --pr ${ref} --condition '${pull.head}: merge card'\`.`;
  if (target.direct?.head !== undefined && target.direct.head !== pull.head) return `Hedge blocked this merge: the merge names the head ${target.direct.head}, but ${ref} is at ${pull.head} on GitHub, the head the merge gate checked. Check that head, then name it.`;
  if (!io.thread) return `Hedge blocked this merge: T3CODE_THREAD_ID is not set, so the merge gate cannot tell which thread merges, or which grant or merge card counts. Merge from a T3 thread, or ask ${person} to merge.`;
  const need = await directNeed(layer, pull, io, events, decisions);
  if (!need.card) return undefined;
  if (need.why === "unread-hold") return `Hedge blocked this merge: ${person}'s "${keepOpenChoice}" for ${ref} (${need.hold}) has a time the hook cannot read, so no merge card counts as newer. Fix its time in the decision ledger, then ask again. ${card}`;
  if (need.why === "kept") return `Hedge blocked this merge: ${person} chose "${keepOpenChoice}" for ${ref} (${need.hold}). Only their newer "${mergeCardChoice}" on a merge card at its head, asked in this thread, lifts that. ${card}`;
  if (need.why === "dream") return `Hedge blocked this merge: ${ref} is a dream PR, with a dream/ or deep/ branch or a dream or deep-dream label. It merges only on ${person}'s "${mergeCardChoice}" at its head in this thread, or in a thread ${person} granted mode full itself, not by inheritance or a default. ${card}`;
  return `Hedge blocked this merge: ${ref} needs ${person}'s word. This thread runs in mode ${need.mode}${need.grants.granted ? "" : ` (${need.grants.repository.from})`}. An agent merges on its own only in a thread granted mode full, or in mode auto or full in a repository with its own grant at mode full, not the grant for *, when the GitHub login of this machine opened the PR and it is no dream PR. ${card}`;
}

const heldLayer = (decisions: DecisionState[], layer: Layer, gaps: string[]) => gaps.length ? [`${layer.repository}#${layer.pr} at ${layer.head.slice(0, 12)} (🤖 ${gaps.map((id) => heldName(decisions, id)).join(", ")})`] : [];

const overrideHint = (person: string) => `For an incident fix that cannot wait for the gate, ask ${person} with the question tool, naming the PR and its full head sha, with the options "${overrideChoice}" and "Keep the gate closed", and record the answer `
  + `with \`hedge decision record --mark 👤 --class merge --kind ${gateOverride} --pr <owner/repo#n> --condition '<full head sha>: <incident and why>'\`.`;

const heldReason = (held: string[], person: string) => `Hedge blocked this merge: an agent accepted proof gaps of ${held.join("; ")} itself, so it merges only on ${person}'s word for that head, whatever else lets it merge: own tooling or a standing merge grant. Only a thread that runs in mode full, which ${person} granted with \`hedge mode set full\`, merges it on its own decision. `
  + `Show it on a merge card: ask ${person} with the question tool, with exactly the question \`Merge [<owner/repo>#<n>](https://github.com/<owner/repo>/pull/<n>) at <full head sha>? An agent accepted <each held decision as this message names it, such as d-1a2b3c4d for live-run/prod-shape, joined by commas>.\`, with the options "${mergeCardChoice}" and "${keepOpenChoice}". Record their answer, either one, in this thread with \`hedge decision record --mark 👤 --class merge --pr <owner/repo#n> --condition '<full 40-character head sha>: merge card'\`, and merge again only after "${mergeCardChoice}". The answer lifts only the decisions its question named that way, only in the T3 thread that asked it, and a push leaves it behind; a gate pass at the new head that saw no such gap lifts the hold.`;

const unreadReason = (repositories: string[], why: string) => `Hedge blocked this merge: the decision ledger could not be read (${why}), so no gate pass counts, and the merge gate cannot tell whether an agent accepted a proof gap in ${repositories.join(", ")} itself, and such a gap holds a merge until the person's word. Try again when the ledger can be read.`;

/** Why the call may not go out, or undefined when every open layer of every target passed the gate at its head and none holds a gap an agent accepted without the person's merge word. */
export async function mergeGateRisk(intent: MergeIntent, given: GateIO, person: string): Promise<string | undefined> {
  const direct = [...intent.targets, ...intent.exempt ?? []].filter((target) => target.direct);
  const loose = intent.refusal ?? direct.find((target) => target.direct?.refusal)?.direct?.refusal;
  if (loose) return loose;
  const io = { ...given, pull: once(given.pull) };
  let events: LedgerEvent[] | undefined;
  let decisions: DecisionState[] = [];
  let hubError: string | undefined;
  const missing: string[] = [];
  const held: string[] = [];
  const modeOf = async (repository: string): Promise<Mode> => io.mode ? io.mode(repository, events ?? []) : "supervised";
  const hold = (results: GateResult[], layer: Layer, mode: Mode) => {
    if (mode !== "full") held.push(...heldLayer(decisions, layer, heldGaps(results, decisions, layer, io.thread)));
  };
  const readLedger = async () => {
    if (events !== undefined || hubError !== undefined) return;
    try { events = await io.ledger(); decisions = fold(events); } catch (error) { hubError = (error as Error).message; }
  };
  const resultsAt = (layer: Layer) => events ? sharedResults(events, layer) : [];
  try {
    for (const target of intent.targets) {
      for (const layer of await layersOf(target, io)) {
        await readLedger();
        if (hubError !== undefined) return unreadReason([...new Set(intent.targets.map((one) => one.repository))], hubError);
        const results = resultsAt(layer);
        const mode = await modeOf(layer.repository);
        if (overrideIn(decisions, layer) || latestPassed(results, mode !== "supervised")) { hold(results, layer, mode); continue; }
        const top = layer.pr === target.pr ? "" : ` (a lower layer of ${target.repository}#${target.pr})`;
        missing.push(`${layer.repository}#${layer.pr}${top} at ${layer.head.slice(0, 12)}: run \`${gateCommand(layer)}\``);
      }
    }
    for (const target of intent.exempt ?? []) {
      await readLedger();
      if (hubError !== undefined) return unreadReason([...new Set((intent.exempt ?? []).map((one) => one.repository))], hubError);
      if (!decisions.some((decision) => agentGap(decision) && inRepository(decision, target.repository))) continue;
      for (const layer of await layersOf(target, io)) hold(resultsAt(layer), layer, await modeOf(layer.repository));
    }
    if (!missing.length && !held.length) for (const target of direct) {
      await readLedger();
      if (hubError !== undefined) return unreadReason([target.repository], hubError);
      const pull = await io.pull(target.repository, target.pr);
      if (!pull?.open) return `Hedge blocked this merge: ${target.repository}#${target.pr} is not an open PR on GitHub.`;
      const refusal = await directRisk(target, pull, io, events ?? [], decisions, person);
      if (refusal) return refusal;
    }
  } catch (error) {
    if (error instanceof NoMode) return `Hedge blocked this merge: ${error.message}.`;
    return `Hedge blocked this merge: the merge gate could not check it (${(error as Error).message}). A merge needs a \`hedge proof gate\` pass at each PR's head on GitHub; try again when GitHub answers.`;
  }
  if (hubError !== undefined) return unreadReason([...new Set(intent.targets.map((target) => target.repository))], hubError);
  if (!missing.length) return held.length ? heldReason(held, person) : undefined;
  return `Hedge blocked this merge: \`hedge proof gate\` has not passed at the head of ${missing.join("; ")}. A missing proof store, a pass at an older head, or a pass that a later failed run at the same head replaced does not count, nor a pass from while the mode let the agent decide alone, auto or full, once it is supervised again. `
    + `Run the gate on each head until it exits 0, then enqueue again. ${overrideHint(person)}`;
}

export type CardAsk = { question: string; options: string[]; multiSelect: boolean };
export type CardCheck = { refusal?: string; unchecked?: string };

const recorded = (choice: string) => [choice, `${choice} (Recommended)`].map(normalized);
const offers = (ask: CardAsk, choice: string) => ask.options.some((label) => recorded(choice).includes(normalized(label)));
export const isCardAsk = (ask: CardAsk) => offers(ask, mergeCardChoice) && offers(ask, keepOpenChoice);
const choicesFit = (ask: CardAsk) => !ask.multiSelect && ask.options.length === 2;

const prRefs = (question: string) => [...question.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)/gi)]
  .map((match) => ({ repository: (match[1] ?? match[3])!, pr: Number(match[2] ?? match[4]) }));

function askedPr(question: string): { repository: string; pr: number } | undefined {
  const refs = prRefs(question);
  return new Set(refs.map(({ repository, pr }) => `${repository.toLowerCase()}#${pr}`)).size === 1 ? refs[0] : undefined;
}

const cardLifts = (decisions: DecisionState[], layer: Layer, gaps: string[], ask: CardAsk) => fits(ask.question) && choicesFit(ask) && isMergeCard(ask.question, layer, layer.head) && gaps.every((id) => cardNames(decisions, id, ask.question));
const cardTemplate = `Merge [<owner/repo>#<n>](https://github.com/<owner/repo>/pull/<n>) at <full head sha>?`;
const choicesText = `two single-select options, "${mergeCardChoice}" and "${keepOpenChoice}"`;

async function checkCard(ask: CardAsk, io: GateIO, exempt: string[], person: string): Promise<CardCheck> {
  const ref = askedPr(ask.question);
  if (!ref) return { refusal: `Hedge blocked this merge card: its question ${prRefs(ask.question).length ? "names more than one PR" : "names no PR"}, and a merge card names exactly one, as owner/repo#n or by its URL. Run \`hedge proof gate\` at the PR's head; the merge hook's refusal names the exact question. A merge card asks exactly \`${cardTemplate}\`, followed by " An agent accepted <each held decision>." when the hook names held decisions, with ${choicesText}.` };
  const pull = await io.pull(ref.repository, ref.pr);
  if (!pull) return { unchecked: `GitHub shows this machine no PR ${ref.repository}#${ref.pr}` };
  if (!pull.open) return { refusal: `Hedge blocked this merge card: ${ref.repository}#${ref.pr} is not an open PR on GitHub, so the merge hook would refuse its merge. Name the open PR to merge.` };
  const events = await io.ledger();
  const decisions = fold(events);
  const layered = await cardLayers(ref, io, events, decisions, (repository) => isExempt(repository, exempt));
  const { top, gaps, lower } = layered;
  const ungated = layered.ungated.map((layer) => `\`${gateCommand(layer)}\``);
  const name = `${top.repository}#${top.pr}`;
  if (ungated.length) return { refusal: `Hedge blocked this merge card: \`hedge proof gate\` has not passed at the head of ${name} or a layer below it, so the hook cannot tell yet which held decisions the card must name. Run ${ungated.join(", ")} until it exits 0, then ask the card the merge hook names.` };
  const exactFor = (held: HeldLayer) => exactQuestion(decisions, held);
  const exact = exactFor({ layer: top, gaps });
  const long = tooLongLayer(decisions, layered, io.thread);
  const tooLong = long && exactFor(long);
  if (tooLong) return { refusal: `Hedge blocked this merge card: the exact question "${tooLong.slice(0, 80)}…" is ${tooLong.length} characters, and T3 keeps ${answeredCap}, so the recorded answer would not name every held decision. Clear some held decisions with a gate pass that does not rely on them, then ask again.` };
  const recordFor = ({ repository, pr, head }: Layer) => `\`hedge decision record --mark 👤 --class merge --pr ${repository}#${pr} --condition '${head}: merge card'\``;
  const lowerCard = (held: HeldLayer) => {
    const kept = keptOpen(decisions, held.layer, io.thread);
    const ref = `${held.layer.repository}#${held.layer.pr}`;
    return kept ? `${ref} is held by ${person}'s "${keepOpenChoice}" (${kept}): ask ${person} what should change before you ask its card again` : `ask "${exactFor(held)}" and record it with ${recordFor(held.layer)}`;
  };
  const stack = lower.length ? ` Each lower layer that holds a gap needs its own card, asked alone and recorded before this one: ${lower.toReversed().map(lowerCard).join("; ")}.` : "";
  if (!cardLifts(decisions, top, gaps, ask)) {
    return { refusal: `Hedge blocked this merge card, so ${person} sees no card that the merge hook would not count. Ask exactly the question "${exact}" with ${choicesText}, and put any context in your message before the card. Record ${person}'s answer, either one, in this thread with ${recordFor(top)}.${stack}` };
  }
  if (lower.length) return { refusal: `Hedge blocked this merge card: the card for ${name} is right, but the merge hook also holds a lower layer of its stack, so ${person} would be asked again.${stack}` };
  return {};
}

const isRoundCard = (ask: CardAsk) => normalized(ask.question).startsWith(normalized(roundQuestion));
function roundRepository(ask: CardAsk): string | undefined {
  const [, repository, pr] = /^\s*\S+(?:\s+\S+){4}\s+([\w.-]+\/[\w.-]+)#([1-9]\d*):/.exec(ask.question) ?? [];
  return repository && normalized(ask.question).startsWith(normalized(`${roundQuestion} ${repository}#${pr}:`)) ? repository : undefined;
}
const roundCardReason = (repository: string, mode: Mode, person: string) => `Hedge blocked this card: this thread runs ${repository} in mode ${mode}, where you decide each review round within the caps that hedge proof review --help prints, and ${person} sees no round card. `
  + "Run the read yourself while the cap allows one. A refusal at the cap is a stop, not a card: revert the unread commit, list its finding under Known issues, and report it. "
  + `Ask this card only right after ${person} asks for another round in a message they type in this thread.`;

const roundCardForm = `Hedge blocked this card: a review-round card names its PR as owner/repo#number, as hedge proof printed it, such as "${roundQuestion} PostHog/hedge#12: <why>", so hedge proof review --override can read the answer. Ask it again in that form.`;

async function roundCardCheck(asks: CardAsk[], io: GateIO, person: string): Promise<CardCheck> {
  const rounds = asks.filter(isRoundCard);
  if (!rounds.length) return {};
  if (rounds.some((ask) => !roundRepository(ask))) return { refusal: roundCardForm };
  const events = await io.ledger();
  for (const ask of rounds) {
    const repository = roundRepository(ask)!;
    const mode = io.mode ? await io.mode(repository, events) : "supervised";
    if (mode === "supervised") continue;
    const latest = (await io.words?.() ?? []).at(-1);
    if (latest?.source !== "typed") return { refusal: roundCardReason(repository, mode, person) };
  }
  return {};
}

export async function roundCardRisk(asks: CardAsk[], io: GateIO, person: string, deadline: Promise<void> = after(cardDeadlineMs)): Promise<CardCheck> {
  const unchecked = { unchecked: "the review-round card could not be checked" };
  const checked = roundCardCheck(asks, io, person).catch(() => unchecked);
  return await Promise.race([checked, deadline.then(() => unchecked)]);
}

const cardDeadlineMs = 8_000;

export async function mergeCardRisk(asks: CardAsk[], given: GateIO, exempt: string[], person: string, deadline: Promise<void> = after(cardDeadlineMs)): Promise<CardCheck> {
  let events: Promise<LedgerEvent[]> | undefined;
  const io = { ...given, pull: once(given.pull), ledger: () => events ??= given.ledger() };
  const refusals: string[] = [];
  const unchecked: string[] = [];
  const cards = asks.filter(isCardAsk);
  const check = async (ask: CardAsk) => {
    try {
      const found = await checkCard(ask, io, exempt, person);
      if (found.refusal) refusals.push(found.refusal);
      if (found.unchecked) unchecked.push(found.unchecked);
    } catch { unchecked.push("a read of the hub, GitHub or T3 failed"); }
  };
  if (!await Promise.race([Promise.all(cards.map(check)).then(() => true), deadline.then(() => false)])) unchecked.push("the check did not finish in time");
  return { ...refusals.length ? { refusal: refusals.join(" ") } : {}, ...unchecked.length ? { unchecked: unchecked.join("; ") } : {} };
}

function once<R>(read: (repository: string, pr: number) => Promise<R>) {
  const reads = new Map<string, Promise<R>>();
  return (repository: string, pr: number) => {
    const key = `${repository.toLowerCase()}#${pr}`;
    if (!reads.has(key)) reads.set(key, read(repository, pr));
    return reads.get(key)!;
  };
}

export const unreadBody = (intent: MergeIntent) => intent.unreadOnly === true;

export const mergeGateDeadlineMs = 15_000;
const after = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms).unref(); });
const deadlineReason = "Hedge blocked this merge: the merge gate could not read GitHub and the decision ledger in time. Try again; a merge needs a `hedge proof gate` pass at each PR's head.";

/** The check's answer, or a refusal when it fails or runs past the deadline: the hook must answer before its host's timeout lets the call through. */
export async function beforeDeadline(check: () => Promise<string | undefined>, deadline: Promise<void> = after(mergeGateDeadlineMs), now = Date.now, endsAt = now() + mergeGateDeadlineMs): Promise<string | undefined> {
  try {
    const answer = await Promise.race([check(), deadline.then(() => deadlineReason)]);
    return now() > endsAt ? deadlineReason : answer;
  }
  catch (error) { return `Hedge blocked this merge: the merge gate failed (${(error as Error).message}).`; }
}

const mergeSyncMs = 8_000;

export async function sharedEvents(home: string, env: Env): Promise<LedgerEvent[]> {
  const ledger = decisionLedger(home, env, () => {});
  if (!ledger.sync || !ledger.view) return ledger.read();
  const synced = await ledger.sync(mergeSyncMs);
  if (!synced.shared) throw new Error(`the merge gate needs a fresh fetch of the shared ledger and could not get one: ${synced.why}`);
  const { shared, pending } = await ledger.view();
  if (pending.length) throw new Error(`this machine holds decision ledger lines it has not shared yet. Share them first with hedge decision sync, which also runs every five minutes`);
  return parseEvents(shared.join("\n"));
}

export function realGateIO(home: string, env: Env, threads: ReadThreads = t3Threads(home), ledger: () => Promise<LedgerEvent[]> = () => decisionLedger(home, env).read()): GateIO {
  const thread = env.T3CODE_THREAD_ID;
  return { ...githubGateIO(env, threads, githubApi(env), ledger), words: async () => thread ? t3ThreadWords(home, true)(thread) : [] };
}

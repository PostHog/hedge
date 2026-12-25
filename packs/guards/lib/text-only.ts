import type { Command } from "../../base/lib/shell-words.ts";

/** gh commands that send their arguments to GitHub or print them. Others can pass them on to git, a shell or an extension. */
const ghReads = /^(?:api|issue|label|pr|release|run|search|workflow) |^repo (?:list|view) /;
/** Long options of `git grep`, `grep` and `rg` that run no program and read no config. */
const searchOption = /^--(?:after-context|all-match|and|before-context|break|cached|colou?r|context|count|exclude|exclude-dir|extended-regexp|files|files-with-matches|files-without-match|fixed-strings|glob|heading|hidden|ignore-case|include|invert-match|line-number|max-count|max-depth|name-only|no-heading|no-ignore|no-index|not|only-matching|or|perl-regexp|recursive|regexp|sort|type|untracked|word-regexp)?(?:=|$)/s;
const gitText = new Set(["diff", "log", "show"]);
const gitRefs = new Set(["add", "branch", "checkout", "fetch", "push", "status", "switch", "worktree"]);
const refLike = /^\+?[\w-][\w.-]*(?:[/:][\w.-]+)+$/;
const configWord = /\b(?:env|exec|sudo|doas|GH_CONFIG_DIR|XDG_CONFIG_HOME|HOME)\b/;
/** Git options that name a program, as Git also reads them shortened, and a transport helper such as `ext::`. */
const runsHelper = /^--(?:up|rece|e)|::/;

/** A `$` that only reads a variable, opens `$(…)`, or stands for itself. The rest, such as `${x@P}`, `$((x))` and `$[x]`, can run text. */
const plainDollar = /\$(?:\w+\b(?!\[)|\{\w+\}|\((?!\()|[?"\s)|\\]|$)/g;
const singleQuoted = /^'[^']*'$/;
const expandsPlainly = (raw: string) => singleQuoted.test(raw) || !raw.replace(/\\\r?\n/g, "").replace(plainDollar, "").includes("$");

/** Whether the first `count` arguments reach the program as written, so that no expansion, glob or brace can add an option. */
const literal = ({ argExpands, bare }: Command, count = argExpands.length) => !argExpands.slice(0, count).includes(true)
  && !bare.slice(1, count + 1).some((word) => /^[*?[{]|^-[^=]*[*?[{]/.test(word));

const searches = (args: string[]) => args.every((arg) => arg.startsWith("--") ? searchOption.test(arg) : !/^-.*O/s.test(arg));

function gitHandlesText(command: Command): boolean {
  const { args } = command;
  const at = args[0] === "-C" ? 2 : 0;
  const sub = args[at] ?? "";
  if (sub === "commit") return literal(command, at);
  if (!literal(command)) return false;
  const rest = args.slice(at + 1);
  if (sub === "grep") return searches(rest);
  if (gitText.has(sub)) return !rest.some((arg) => arg.startsWith("--ou"));
  return gitRefs.has(sub) && rest.every((arg) => !runsHelper.test(arg) && (!configWord.test(arg) || refLike.test(arg)));
}

const flagsOnly = (flags: RegExp) => ({ args }: Command) => args.every((arg) => flags.test(arg));
const search = (command: Command) => literal(command) && searches(command.args);
const always = () => true;

/** The programs that only print, search or send their arguments, each with the check that its options keep it so. */
const readers = new Map<string, (command: Command) => boolean>([
  ["gh", ({ args }) => ghReads.test(`${args.slice(0, 2).join(" ")} `)],
  ["git", gitHandlesText],
  ...["grep", "egrep", "fgrep", "rg"].map((name) => [name, search] as const),
  ...["cat", "cd", "cut", "echo", "head", "jq", "ls", "pwd", "tail", "tr", "true", "wc"].map((name) => [name, always] as const),
  ["sed", (command) => literal(command) && command.args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(command.args[1] ?? "") && !command.args.slice(2).some((arg) => arg.startsWith("-"))],
  ["sort", flagsOnly(/^-[bfghnruV]+$/)],
  ["uniq", flagsOnly(/^-[cdiu]+$/)],
]);

function runsMore(command: Command): boolean {
  const { name, rawName, rawPrefix, writes, rawArgs, redirects, stdin } = command;
  return rawName !== name || rawPrefix.length > 0
    || writes.some((target) => target !== "/dev/null")
    || ![...rawArgs, ...redirects, stdin && (stdin.expands || stdin.body.includes("$[")) ? stdin.body : ""].every(expandsPlainly)
    || !readers.get(name)?.(command);
}

/**
 * The first command that may run text from the call, or keep it where another program runs it. When there is none, a
 * word such as `sudo` in the call is text: no command has a wrapper, an assignment, a shell keyword or a file it
 * writes, and each is a known reader. `calls` must hold the nested commands too, as `commandsIn` gives them.
 */
export const firstNonReader = (calls: Command[]): Command | undefined => calls.find(runsMore);

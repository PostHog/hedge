/** The only syntax this reader accepts: blanks, a separator, two kinds of quotes, and characters that no shell expands. */
const piece = /[ \t]+|(&&|\|\||[;|\n])|'([^']*)'|"((?:[^"\\$`!]|\\[^"\\$`!\n])*)"|([\w./:@%+,-][\w./:@%+,=-]*)/y;

/** The words of each command, or undefined when the call holds anything that shells could read in another way. */
function plainCommands(call: string): string[][] | undefined {
  const commands: string[][] = [[]];
  let inWord = false;
  piece.lastIndex = 0;
  while (piece.lastIndex < call.length) {
    const found = piece.exec(call);
    if (!found) return undefined;
    const text = found[2] ?? found[3] ?? found[4];
    const words = commands.at(-1)!;
    if (found[1]) commands.push([]);
    else if (text !== undefined) words.push((inWord ? words.pop()! : "") + text);
    inWord = text !== undefined;
  }
  return commands.filter((words) => words.length > 0);
}

type Check = (args: string[]) => boolean;
const only = (allowed: RegExp): Check => (args) => args.every((arg) => allowed.test(arg));
const any: Check = () => true;
/** Long options that run no program, load no config and write no file, and short ones without `-O`, which runs a program in `git grep`. */
const search = only(/^(?:[^-]|-(?!-)[^O]*$|--(?:(?:after-context|all|author|before-context|cached|colou?r|context|count|exclude|exclude-dir|extended-regexp|files-with-matches|fixed-strings|format|glob|grep|hidden|ignore-case|include|invert-match|line-number|max-count|name-only|oneline|only-matching|perl-regexp|recursive|regexp|since|stat|type|word-regexp)(?:=|$)|$))|^$/);
const ghCommand = /^(?:api|search \w+|(?:issue|label|pr|release|repo|run|workflow) (?:list|view)|(?:issue|label|pr|release) (?:create|edit)|(?:issue|pr) (?:close|comment|reopen|status)|pr (?:checks|diff|ready|review)) /;
const gitCommands = new Map<string, Check>([
  ["add", only(/^(?:-[Au]|\w[\w./-]*|\.)$/)],
  ["commit", only(/^(?:[^-]|-[amq]+$|--message(?:=|$))/)],
  ["diff", search],
  ["grep", search],
  ["log", search],
  ["push", only(/^(?:-u|\w[\w./-]*)$/)],
  ["show", search],
]);
const git: Check = ([sub = "", ...args]) => sub === "-C" ? git(args.slice(1)) : gitCommands.get(sub)?.(args) ?? false;

/** Programs that only print, search or send their arguments, each with the check that its options keep it so. */
const readers = new Map<string, Check>([
  ["gh", (args) => ghCommand.test(`${args.slice(0, 2).join(" ")} `)],
  ["git", git],
  ...["egrep", "fgrep", "grep", "rg"].map((name) => [name, search] as const),
  ...["cat", "cd", "cut", "echo", "head", "ls", "pwd", "tail", "tr", "true", "wc"].map((name) => [name, any] as const),
  ["jq", only(/^(?:[^-]|-[cenrs]+$)/)],
  ["sed", ([quiet, script = "", ...files]) => quiet === "-n" && /^\d+(?:,\d+)?p$/.test(script) && only(/^[^-]/)(files)],
  ["sort", only(/^-[bfghnruV]+$/)],
  ["uniq", only(/^-[cdiu]+$/)],
]);

/**
 * Whether a word such as `sudo` in the call can only be text: the whole call is plain enough to read with certainty,
 * and each command is a known reader. Anything else keeps the refusal: a wrong reading would let a hidden command run.
 */
export const onlyReadsText = (call: string): boolean =>
  plainCommands(call)?.every(([name = "", ...args]) => readers.get(name)?.(args)) ?? false;

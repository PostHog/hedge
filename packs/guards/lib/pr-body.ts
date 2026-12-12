import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { type Command, commandsIn } from "../../base/lib/shell-words.ts";
import { countWords, report, smallChangeCap, wordCap } from "../../pull-requests/lib/word-count.ts";
import { withDirectories } from "./directories.ts";
import { parseGh, values } from "./gh.ts";

const publishesBody = new Set(["pr create", "pr edit"]);
const bodyFlags = new Set(["-b", "--body", "-F", "--body-file"]);
const directoryCommands = new Set(["cd", "pushd"]);

const emptyReason = (source: string) => `Hedge blocked this command: the PR body ${source} is empty, so gh would publish a blank PR description. `
  + "Write the body again, check that the file holds it, and run the gh command once more.";

const overReason = (source: string, counted: string) => `Hedge blocked this command: the PR body ${source} has ${counted} `
  + `Cut it to ${wordCap} words, or ${smallChangeCap} for a small change, as the pr-description skill says, and count it again before you publish.`;

const expandedReason = "Hedge blocked this command: the PR body or its file name comes from a shell expansion, such as `$(cat body.md)` or `$BODY`, "
  + "so the guard cannot read what gh publishes. Write the body to a file and pass its path to --body-file, spelled out.";

const sharedCallReason = (file: string) => `Hedge blocked this command: gh publishes ${file} as the PR body in a call that also runs other commands, `
  + "and the guard reads the file before any of them runs, so it cannot check the body gh sends. "
  + "Write and count the body in one call, then run the gh command alone in the next call.";

const oldBunReason = `Hedge blocked this command: Bun ${Bun.version} cannot render Markdown, so the guard cannot count the PR body's words. `
  + "Run bun upgrade to Bun 1.3.8 or newer, then run the gh command again.";

const unknownDirectoryReason = (file: string) => `Hedge blocked this command: the guard cannot tell which directory ${file} is in, so it cannot read the PR body gh publishes. `
  + "Pass the body file as an absolute path.";

const expandedBody = (command: Command) => command.args.some((arg, index) => {
  if (bodyFlags.has(arg)) return command.argExpands[index + 1] === true;
  return /^(?:--body(?:-file)?=|-[bF].)/.test(arg) && command.argExpands[index] === true;
});

function bodyRisk(text: string, source: string): string | undefined {
  if (!text.trim()) return emptyReason(source);
  if (typeof Bun.markdown?.render !== "function") return oldBunReason;
  const count = countWords(text);
  return count.counted > wordCap ? overReason(source, report(count)) : undefined;
}

export function prBodyRisk(command: string, cwd: string): string | undefined {
  const commands = [...withDirectories(commandsIn(command), cwd)];
  for (const [gh, directory] of commands) {
    if (gh.name !== "gh") continue;
    const parsed = parseGh(gh.args);
    if (!publishesBody.has(`${parsed.group} ${parsed.action}`)) continue;
    if (expandedBody(gh)) return expandedReason;
    for (const body of values(parsed, "-b", "--body")) {
      const risk = bodyRisk(body, "given with --body");
      if (risk) return risk;
    }
    for (const file of values(parsed, "-F", "--body-file")) {
      if (file === "-") continue;
      if (commands.some(([other]) => other !== gh && (!directoryCommands.has(other.name) || other.writes.length > 0)) || gh.writes.some((target) => target !== "/dev/null")) return sharedCallReason(file);
      if (!isAbsolute(file) && directory === undefined) return unknownDirectoryReason(file);
      const path = resolve(directory ?? "/", file);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const risk = bodyRisk(readFileSync(path, "utf8"), `in ${file}`);
      if (risk) return risk;
    }
  }
  return undefined;
}

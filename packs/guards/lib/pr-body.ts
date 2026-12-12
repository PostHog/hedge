import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { type Command, commandsIn } from "../../base/lib/shell-words.ts";
import { countWords, smallChangeCap, wordCap } from "../../pull-requests/lib/word-count.ts";
import { withDirectories } from "./directories.ts";
import { parseGh, values } from "./gh.ts";

const publishesBody = new Set(["pr create", "pr edit"]);
const inPlaceEditors = new Set(["sed", "gsed", "perl"]);
const copiers = new Set(["cp", "mv", "install", "ln"]);

const emptyReason = (source: string) => `Hedge blocked this command: the PR body ${source} is empty, so gh would publish a blank PR description. `
  + "Write the body again, check that the file holds it, and run the gh command once more.";

const overReason = (source: string, counted: number) => `Hedge blocked this command: the PR body ${source} has ${counted} words counted, over the ${wordCap}-word cap. `
  + `Cut it to ${wordCap} words, or ${smallChangeCap} for a small change, as the pr-description skill says, and count it again before you publish.`;

const sameCallReason = (file: string) => `Hedge blocked this command: another command in this call writes ${file}, which gh then publishes as the PR body, `
  + "so the guard cannot read the body gh sends. Write the body file in a call of its own, then publish it with gh in the next call.";

function pathIn(directory: string | undefined, path: string): string | undefined {
  if (isAbsolute(path)) return resolve(path);
  return directory === undefined ? undefined : resolve(directory, path);
}

function writtenPaths(command: Command, directory: string | undefined): string[] {
  const operands = command.args.filter((arg) => !arg.startsWith("-"));
  const inPlace = inPlaceEditors.has(command.name) && command.args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place"));
  const named = command.name === "tee" || command.name === "truncate" || inPlace ? operands : copiers.has(command.name) ? operands.slice(-1) : [];
  return [...command.writes, ...named].flatMap((path) => pathIn(directory, path) ?? []);
}

function bodyRisk(text: string, source: string): string | undefined {
  if (!text.trim()) return emptyReason(source);
  const { counted } = countWords(text);
  if (counted > wordCap) return overReason(source, counted);
  return undefined;
}

export function prBodyRisk(command: string, cwd: string): string | undefined {
  const commands = [...withDirectories(commandsIn(command), cwd)];
  for (const [index, [gh, directory]] of commands.entries()) {
    if (gh.name !== "gh") continue;
    const parsed = parseGh(gh.args);
    if (!publishesBody.has(`${parsed.group} ${parsed.action}`)) continue;
    for (const body of values(parsed, "-b", "--body")) {
      const risk = bodyRisk(body, "given with --body");
      if (risk) return risk;
    }
    for (const file of values(parsed, "-F", "--body-file")) {
      if (file === "-") continue;
      const path = pathIn(directory, file);
      if (!path) continue;
      const writers = commands.filter((_, other) => other !== index).flatMap(([other, otherDirectory]) => writtenPaths(other, otherDirectory));
      if (writers.includes(path)) return sameCallReason(file);
      if (!existsSync(path) || !statSync(path).isFile()) continue;
      const risk = bodyRisk(readFileSync(path, "utf8"), `in ${file}`);
      if (risk) return risk;
    }
  }
  return undefined;
}

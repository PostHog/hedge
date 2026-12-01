import { join } from "node:path";
import { runGh } from "./gh.ts";
import { parseBlockerArgs, prBlockers } from "./pr-blockers.ts";
import { liveDeps, organizeRefusal, parseSettleCheck } from "./organize-guard.ts";
import { readT3Threads, recordHandover } from "./pr-owners.ts";
import { mergeCommand } from "./pr-merge.ts";
import { prSize } from "./pr-size.ts";
import { botThreads, parsePrArgs } from "./pr-threads.ts";
import { askReviewBot, parseReviewBotArgs, runHandler } from "./review-bot.ts";

export const help = `hedge pr: review threads, blockers, review bots, and handovers of a pull request

  hedge pr bot-threads --repo <owner/repo> --pr <number> [--resolve] [--fixed <thread URL>]...
                     List a PR's unresolved review threads as bot or human; a 👍 from you answers one.
                     --resolve resolves answered bot threads; --fixed resolves the named bot threads a push fixed.
                     Neither ever resolves a thread a person opened
  hedge pr blockers --repo <owner/repo> --pr <number> [--record]
                     List what blocks a PR; with --record, exit 3 when a fix left the same blockers
  hedge pr review --repo <owner/repo> --pr <number> [--deep] [--minutes <n>]
                     Ask the review bot to review the PR's head and print its findings; exit 1 on findings, 2 without a bot.
                     It asks for a Deep review when you pass --deep or the merge-risk Tier of the PR body is critical
  hedge pr stamp --repo <owner/repo> --pr <number> [--minutes <n>]
                     Ask the review bot to approve the PR and print its verdict; exit 0 only when it approved, 2 without a bot
  hedge pr forecast --repo <owner/repo> (--pr <number> [--request] | --branch <name> | --paths <file>)
                     Ask the review bot whether it will likely refuse the PR and who owns it; with --request, request those owners;
                     with --branch or --paths, forecast work that has no PR yet and exit 1 when it needs splitting;
                     2 without a bot, 3 when the bot's forecast fails
  hedge pr size --base <ref> [--lines <n>] [--concepts <n>]
                     Count the branch's authored non-test lines, new files, and new flags, env vars and config keys;
                     exit 1 when it is over 1.5 times the Cost estimate, so the delete pass runs before the PR opens
  hedge pr handover --pr <PR URL> --to <thread id>
                     Record that another open thread took over the PR, so this thread may settle; that thread must link the PR first
  hedge pr merge <owner/repo#number> --head <full head sha>
                     Merge the PR, or enter the Trunk merge queue where only the queue updates its base, and nothing else.
                     It refuses when the head moved, when the user chose "Keep it open" for the PR, when the thread runs in no
                     mode full and the user chose no "Merge" on a merge card at that head in this thread, or when the merge gate
                     refuses that head, and it refuses every other argument
  hedge pr settle-check --action <settle|snooze|archive> --thread <thread id>
                     Print, as JSON, why this machine's organize guard refuses the action on the thread, or null.
                     The guard on another machine asks it over SSH before it settles a thread here`;

const engineSubcommands = ["bot-threads", "blockers", "review", "stamp", "forecast", "handover", "merge", "settle-check", "size"];

type Env = Record<string, string | undefined>;

/** The pack that adds hedge pr subcommands: its handler, and the words it declared in its pack.json. Engine words always stay with the engine. */
function packCommands(env: Env): { handler: string; words: string[] } | undefined {
  const handler = (JSON.parse(env.HEDGE_HANDLERS || "{}") as Record<string, string>)["pr-command"];
  const declared = (JSON.parse(env.HEDGE_HANDLER_SUBCOMMANDS || "{}") as Record<string, string[]>)["pr-command"] ?? [];
  return handler ? { handler, words: declared.filter((word) => !engineSubcommands.includes(word)) } : undefined;
}

export async function prCommand(args: string[], home: string, env: Env = Bun.env, now = new Date()): Promise<number> {
  const pack = packCommands(env);
  const word = args[0] ?? "";
  if (pack && pack.words.includes(word)) return runHandler(pack.handler, args, env);
  if (word === "help" || word === "--help") {
    console.log(help);
    if (!pack?.words.length) return 0;
    console.log(`\nFrom packs: ${pack.words.join(", ")}\n`);
    await runHandler(pack.handler, ["help"], env);
    return 0;
  }
  if (!engineSubcommands.includes(word)) throw new Error(`Usage: hedge pr <subcommand>, one of ${[...engineSubcommands, ...(pack?.words ?? [])].join(", ")}. Run hedge pr --help for each one's flags.`);
  if (word === "settle-check") {
    const { action, threadId } = parseSettleCheck(args.slice(1));
    return console.log(JSON.stringify({ refusal: (await organizeRefusal(action, threadId, home, liveDeps(), undefined, false)) ?? null })), 0;
  }
  if (word === "merge") return console.log(await mergeCommand(args.slice(1), home, env)), 0;
  if (word === "handover") return console.log(JSON.stringify(await recordHandover(args.slice(1), home, env.T3CODE_THREAD_ID, now, () => readT3Threads(home)))), 0;
  if (args[0] === "review" || args[0] === "stamp" || args[0] === "forecast") return askReviewBot(parseReviewBotArgs(args[0], args.slice(1)));
  const report = args[0] === "size" ? await prSize(args.slice(1), process.cwd()) : args[0] === "blockers"
    ? await prBlockers(parseBlockerArgs(args.slice(1)), runGh, join(home, ".local/state/hedge/pr-blockers"), new Date())
    : await botThreads(parsePrArgs(args), runGh);
  console.log(report.output);
  return report.exitCode;
}

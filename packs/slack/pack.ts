import { homedir } from "node:os";
import type { Context, Pack, Setting, Workflow } from "../../src/sdk/index.ts";
import { sharedSourceChoices, sharedSourceDefault } from "./lib/source-mode.ts";

type PagerHandles = { flow: Workflow; timeZone: Setting<string>; from: Setting<number>; until: Setting<number>; ignoredUsers: Setting<string>; ignoredChannels: Setting<string>; githubLogin: Setting<string>; githubRepo: Setting<string> };

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function pagerSettings(ctx: Context, pager?: PagerHandles) {
  if (!pager || !ctx.isOn(pager.flow)) return {};
  return { pager: { timeZone: ctx.get(pager.timeZone), from: ctx.get(pager.from), until: ctx.get(pager.until), ignoredUsers: words(ctx.get(pager.ignoredUsers)), ignoredChannels: words(ctx.get(pager.ignoredChannels)).map((name) => name.replace(/^#/, "")), githubLogin: ctx.get(pager.githubLogin).trim(), githubRepo: ctx.get(pager.githubRepo).trim() } };
}

async function commandDeps(ctx: Context, userId: Setting<string>, emoji: Setting<string>, captureEmoji: Setting<string>, pager?: PagerHandles) {
  const { everyOn } = await import("./lib/command.ts");
  return {
    ...pagerSettings(ctx, pager),
    env: process.env, home: homedir(), slackUserId: () => ctx.get(userId), slackEmoji: () => ctx.get(emoji),
    slackCaptureEmoji: () => ctx.get(captureEmoji), secrets: ctx.secrets, stateDir: ctx.stateDir, threads: ctx.threads,
    print: ctx.print, now: ctx.now, sleep: ctx.sleep, every: everyOn(ctx.sleep), readStdin: () => Bun.stdin.text(), onHub: ctx.onHub,
  };
}

export default {
  sdk: 1,
  name: "slack",
  title: "Slack",
  summary: "Your own message, reaction, or mention in Slack starts a T3 thread about it.",
  day: "A teammate reports a bug in a Slack thread. You react with your trigger emoji (default :t3code:), and a thread starts to find the cause, with the whole Slack thread as its context.",
  cost: "You need your own Slack app, which you make from a manifest in a few minutes. One small process stays connected to Slack.",
  risk: "Your Slack messages and the threads they belong to become agent prompts. Only your own messages, reactions, and mentions start a thread, and the prompt treats the rest of the Slack thread as data.",
  skills: ["skills/slack-pair"],
  register(hedge) {
    const userId = hedge.setting({
      key: "slack.userId",
      type: "string",
      question: "What is your Slack member ID, so only your own messages start threads? In Slack, open your profile, then More, then Copy member ID.",
    });
    const emoji = hedge.setting({
      key: "slack.emoji",
      type: "string",
      default: "t3code",
      question: "Which Slack emoji starts a thread? Give its name, such as eye or +1.",
    });
    const captureEmoji = hedge.setting({
      key: "slack.captureEmoji",
      type: "string",
      default: "brain",
      ask: "never",
      question: "Which Slack emoji saves a message and its thread to your context library? Give its name, such as brain. It works while the context library of the Memory pack is on.",
    });
    const sharedSource = hedge.setting({
      key: "slack.sharedSource",
      type: "choice",
      choices: [...sharedSourceChoices],
      default: sharedSourceDefault,
      ask: "never",
      question: "Does the shared Slack app start your threads? On stops your own app from starting threads at once, so set it only once the shared app runs on this hub.",
    });
    const nodes = hedge.setting({
      key: "slack.nodes",
      type: "string",
      optional: true,
      ask: "never",
      question: "Which nodes start the threads that Slack asks for, as SSH names separated by spaces, such as devbox-1 devbox-2? Hedge takes them in turn. Leave it empty to start them on the hub, or on a box while Boxes is on.",
    });
    hedge.setting({
      key: "slack.router",
      type: "string",
      optional: true,
      ask: "never",
      question: "Which https:// address does the shared Hedge Slack app's router have? hedge slack-trigger pair pairs this hub with it.",
    });
    hedge.setting({
      key: "slack.sharedBotId",
      type: "string",
      optional: true,
      ask: "never",
      question: "What is the shared Hedge Slack app's Slack member ID, such as U012ABCDEF? A mention of the shared app counts only when it names this ID.",
    });
    const threads = hedge.workflow({
      id: "slack-thread",
      name: "Start a thread from Slack",
      default: true,
      settings: [userId, emoji, captureEmoji, nodes, sharedSource],
      sentence: "Your own Slack message or reaction with your trigger emoji (default :t3code:), or a mention of your Slack app starts a T3 thread, and Slack shows you its link. With the context library of the Memory pack on, your :brain: reaction saves the thread to your notes.",
      risk: "Your Slack messages and the threads they belong to become agent prompts. Only your own messages, reactions, and mentions start a thread.",
    });
    const pagerTimeZone = hedge.setting({
      key: "slack.pagerTimeZone",
      type: "string",
      question: "Which time zone are your paging hours in, such as Europe/Berlin? The mention pager pages you only on weekdays within those hours.",
    });
    const pagerFrom = hedge.setting({ key: "slack.pagerFrom", type: "number", default: 5, ask: "never", question: "At which hour do your paging hours start, from 0 to 23?" });
    const pagerUntil = hedge.setting({ key: "slack.pagerUntil", type: "number", default: 21, ask: "never", question: "At which hour do your paging hours end, from 1 to 24?" });
    const pagerIgnoredUsers = hedge.setting({
      key: "slack.pagerIgnoredUsers",
      type: "string",
      default: "",
      ask: "never",
      question: "Which Slack member IDs belong to bots that @-mention you on their own, such as an incident bot, separated by spaces? The mention pager ignores them.",
    });
    const pagerIgnoredChannels = hedge.setting({
      key: "slack.pagerIgnoredChannels",
      type: "string",
      default: "github",
      ask: "never",
      question: "In which Slack channels should an @-mention never page you, as names separated by spaces, such as github?",
    });
    const pagerGithubLogin = hedge.setting({
      key: "slack.pagerGithubLogin",
      type: "string",
      default: "",
      ask: "never",
      question: "What is your GitHub login, so the mention pager tells Haiku which PRs in a conversation you wrote and merged? Leave it empty to leave those facts out.",
    });
    const pagerGithubRepo = hedge.setting({
      key: "slack.pagerGithubRepo",
      type: "string",
      default: "",
      ask: "never",
      question: "Which GitHub repository do people mean by a bare PR number such as #12345, as owner/repo? The mention pager looks for your merged PRs across its owner. Leave it empty to leave those facts out.",
    });
    const pagerFlow = hedge.workflow({
      id: "mention-pager",
      name: "Page you for an urgent Slack mention",
      default: false,
      requires: ["slack-thread", "page-owner", "slack-bridge"],
      offUntilSet: ["slack.pagerTimeZone"],
      settings: [userId, pagerTimeZone, pagerFrom, pagerUntil, pagerIgnoredUsers, pagerIgnoredChannels, pagerGithubLogin, pagerGithubRepo],
      sentence: "When a person @-mentions you in Slack and you do not answer, Haiku reads the conversation at 5, 15, and 30 minutes, and when 2 of its 3 reads say it is urgent, you get a page through incident.io, at most once per channel in 3 hours and only on weekdays within your paging hours. Your answer in Slack withdraws the page.",
      risk: "The conversations around your mentions go to Haiku. A wrong judgement can page you for nothing or miss an urgent mention. The pager reads Slack as you through the Slack bridge, private conversations included, and never writes to it. It needs the Slack bridge of the MCP gateway pack turned on and signed in as you, and stays off until it is.",
    });
    const pager = { flow: pagerFlow, timeZone: pagerTimeZone, from: pagerFrom, until: pagerUntil, ignoredUsers: pagerIgnoredUsers, ignoredChannels: pagerIgnoredChannels, githubLogin: pagerGithubLogin, githubRepo: pagerGithubRepo };
    const hub = { on: "hub", when: threads } as const;
    const app = hedge.check({
      ...hub,
      id: "slack-app",
      say: "Make your own Slack app for Start a thread from Slack, then paste its two tokens. Hedge keeps them where only you can read them.",
      test: async (ctx) => {
        const [{ appSecret }, { slackApp }] = await Promise.all([import("./lib/command.ts"), import("./lib/slack.ts")]);
        const saved = await ctx.secrets.read(appSecret);
        try {
          return slackApp(saved), true;
        } catch {
          return false;
        }
      },
      repair: { ask: "Run this command and follow its steps.", command: "hedge slack-trigger setup", interactive: true },
    });
    hedge.command("slack-trigger", {
      summary: "Set up or check your Slack app",
      subcommands: ["manifest", "setup", "pair", "check", "launch", "title"],
      run: async (args, ctx) => (await import("./lib/command.ts")).slackTrigger(args, { ...(await commandDeps(ctx, userId, emoji, captureEmoji)), sharedSource: args.length === 1 && args[0] === "check" ? ctx.get(sharedSource) : undefined }),
    });
    hedge.command("slack-reply", {
      ...hub,
      summary: "Post a reply in the Slack thread that started this T3 thread",
      run: async (args, ctx) => (await import("./lib/reply-command.ts")).slackReply(args, { home: homedir(), stateDir: ctx.stateDir, stdin: ctx.stdin(), print: ctx.print }),
    });
    hedge.service({
      ...hub,
      after: app,
      id: "slack-trigger",
      run: async (ctx) => (await import("./lib/command.ts")).listen({ ...(await commandDeps(ctx, userId, emoji, captureEmoji, pager)), sharedSource: ctx.get(sharedSource) }),
    });
  },
} satisfies Pack;

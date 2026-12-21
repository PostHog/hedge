import { homedir } from "node:os";
import type { Context, Pack, Setting, Workflow } from "../../src/sdk/index.ts";

type PagerHandles = { flow: Workflow; timeZone: Setting<string>; from: Setting<number>; until: Setting<number>; ignoredUsers: Setting<string>; ignoredChannels: Setting<string>; alertChannels: Setting<string>; githubLogin: Setting<string>; githubRepo: Setting<string> };

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function optional(ctx: Context, setting: Setting<string>): string | undefined {
  try {
    return ctx.get(setting) || undefined;
  } catch {
    return undefined;
  }
}

function pagerSettings(ctx: Context, pager?: PagerHandles) {
  if (!pager || !ctx.isOn(pager.flow)) return {};
  return { pager: { timeZone: ctx.get(pager.timeZone), from: ctx.get(pager.from), until: ctx.get(pager.until), ignoredUsers: words(ctx.get(pager.ignoredUsers)), ignoredChannels: words(ctx.get(pager.ignoredChannels)).map((name) => name.replace(/^#/, "")), alertChannels: words(ctx.get(pager.alertChannels)).map((name) => name.replace(/^#/, "")), githubLogin: ctx.get(pager.githubLogin).trim(), githubRepo: ctx.get(pager.githubRepo).trim() } };
}

async function commandDeps(ctx: Context, userId: Setting<string>, emoji: Setting<string>, captureEmoji: Setting<string>, pager?: PagerHandles) {
  const { everyOn } = await import("./lib/command.ts");
  const { wait } = await import("./lib/slack.ts");
  const { digestingSecrets } = await import("./lib/digest-writer.ts");
  return {
    ...pagerSettings(ctx, pager),
    env: process.env, home: homedir(), slackUserId: () => ctx.get(userId), slackEmoji: () => ctx.get(emoji),
    slackCaptureEmoji: () => ctx.get(captureEmoji), secrets: digestingSecrets(ctx.secrets, homedir()), stateDir: ctx.stateDir, threads: ctx.threads,
    print: ctx.print, now: ctx.now, sleep: (ms: number, signal?: AbortSignal) => (signal ? wait(ms, signal) : ctx.sleep(ms)), every: everyOn(ctx.sleep), readStdin: () => Bun.stdin.text(), onHub: ctx.onHub,
  };
}

export default {
  sdk: 1,
  name: "slack",
  title: "Slack",
  summary: "Your own reaction or @Hedge mention in Slack starts a T3 thread about it, through the shared Hedge Slack app. Mention @Hedge again in that Slack thread to follow up.",
  day: "A teammate reports a bug in a Slack thread. You react with your trigger emoji (default :t3code:), or mention @Hedge, and a T3 thread starts to find the cause. Its prompt holds the message you marked and asks the agent to read the Slack thread around it. When the teammate adds a detail, you mention @Hedge again in that Slack thread, and the same T3 thread gets your message.",
  cost: "You pair your hub with the shared Hedge Slack app once, with a Slack sign-in. One small process on the hub stays connected to the app's router.",
  risk: "Your Slack messages and the threads they belong to become agent prompts. Only your own reactions and mentions start a thread, and the prompt treats the rest of the Slack thread as data. The shared app's router passes your marks to your hub. Replies stay private to you until you turn on visible replies in the app's Home tab, where the router allows them. Then a T3 thread can post in the Slack thread for everyone in the channel to see.",
  skills: ["skills/slack-pair", "skills/slack-reply"],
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
    const nodes = hedge.setting({
      key: "slack.nodes",
      type: "string",
      optional: true,
      ask: "never",
      question: "Which nodes start the threads that Slack asks for, as SSH names separated by spaces, such as devbox-1 devbox-2? Hedge takes them in turn. Leave it empty to start them on the hub, or on a box while Boxes is on.",
    });
    const router = hedge.setting({
      key: "slack.router",
      type: "string",
      optional: true,
      ask: "never",
      question: "Which https:// address does the shared Hedge Slack app's router have? hedge slack-trigger pair pairs this hub with it.",
    });
    const sharedBotId = hedge.setting({
      key: "slack.sharedBotId",
      type: "string",
      optional: true,
      ask: "never",
      question: "What is the shared Hedge Slack app's Slack member ID, such as U012ABCDEF? A mention of the shared app counts only when it names this ID.",
    });
    const shortcuts = hedge.setting({
      key: "slack.shortcuts",
      type: "string",
      optional: true,
      ask: "never",
      question: "Do you turn on the Send to Hedge thread message shortcut? It is off by default. To turn it on, give the exact https:// address of your router, the same as slack.router, such as https://router.example.com. Then that router's operator can read the titles of your open T3 Code threads and send instructions to them, full-access threads included, because Slack has no API that lets Hedge check a shortcut's form. When you change slack.router, the shortcut stays off until you set this again.",
    });
    const forwardStarts = hedge.setting({
      key: "slack.forwardStarts",
      type: "string",
      optional: true,
      ask: "never",
      question: "May the Slack router start a new T3 Code thread when you forward a message to Hedge? To allow it, set this and slack.shortcuts to the exact https:// address of slack.router. Hedge can verify the message but cannot check your button click with Slack.",
    });
    const verbosity = hedge.setting({
      key: "slack.verbosity",
      type: "choice",
      choices: [
        { value: "quiet", label: "Quiet: a T3 thread posts in Slack only when you ask it to" },
        { value: "updates", label: "Updates: a T3 thread also adds reactions and short replies at milestones" },
        { value: "live", label: "Live: a T3 thread also keeps one status message up to date" },
      ],
      default: "quiet",
      ask: "never",
      question: "How much work should Hedge show in Slack when you mention it? Turn on visible replies in the app's Home tab first. Emoji reactions always start work silently.",
    });
    const threads = hedge.workflow({
      id: "slack-thread",
      name: "Start a thread from Slack",
      default: true,
      settings: [userId, emoji, captureEmoji, nodes, verbosity, shortcuts, forwardStarts],
      sentence: "Your reaction with your trigger emoji (default :t3code:), or your mention of `@Hedge`, starts a T3 thread. Its prompt holds the message you marked and asks the agent to read the Slack thread around it. A reaction starts work silently. Ask in T3 if you want a Slack reply. For a mention, the app reacts with :eyes: and shows you a private link. Mention `@Hedge` again in that Slack thread, and your message goes to the same T3 thread while Hedge still tracks it: for 31 days after its last message from Slack, and while the T3 thread exists. After that, a mention starts a new T3 thread. When the router allows visible replies, turn them on in the app's Home tab once your hub is paired, and the T3 thread can post replies in the Slack thread. For mentions, `slack.verbosity` sets how much more it shows: `quiet` posts only when you ask, `updates` also adds reactions and short replies at milestones, and `live` also keeps one status message up to date. With the context library of the Memory pack on, your :brain: reaction saves the thread to your notes.",
      risk: "Your Slack messages and the threads they belong to become agent prompts. Your own reactions and mentions start a thread or send a follow-up. With slack.forwardStarts on, you also trust the router to start new threads with instructions from a forwarded message. With visible replies on, everyone in the channel sees what the T3 thread posts. When you set slack.shortcuts to your router's address, you trust that router's operator to read the titles of your open T3 Code threads and to send instructions to them, full-access threads included, because Slack has no API that lets Hedge check a shortcut's form. Hedge reads the selected message from Slack itself with your token.",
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
    const pagerAlertChannels = hedge.setting({
      key: "slack.pagerAlertChannels",
      type: "string",
      default: "",
      ask: "never",
      question: "In which Slack channels should the mention pager page you when it cannot judge a mention, as names or IDs separated by spaces, such as wiz-alerts?",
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
      settings: [userId, pagerTimeZone, pagerFrom, pagerUntil, pagerIgnoredUsers, pagerIgnoredChannels, pagerAlertChannels, pagerGithubLogin, pagerGithubRepo],
      sentence: "When a person @-mentions you in Slack and you do not answer, Haiku reads the conversation at 5, 15, and 30 minutes, and when 2 of its 3 reads say it is urgent, you get a page through incident.io on weekdays within your paging hours: at most 3 an hour, 1 an hour per author, and 1 in 3 hours per author and channel. It searches only the public channels you are a member of. Your answer in Slack withdraws the page.",
      risk: "The conversations around your mentions go to Haiku. A wrong judgement can page you for nothing or miss an urgent mention. The pager reads Slack as you through the Slack bridge, private conversations included, and never writes to it. It needs the Slack bridge of the MCP gateway pack turned on and signed in as you, and stays off until it is.",
    });
    const pager = { flow: pagerFlow, timeZone: pagerTimeZone, from: pagerFrom, until: pagerUntil, ignoredUsers: pagerIgnoredUsers, ignoredChannels: pagerIgnoredChannels, alertChannels: pagerAlertChannels, githubLogin: pagerGithubLogin, githubRepo: pagerGithubRepo };
    const hub = { on: "hub", when: threads } as const;
    hedge.check({
      ...hub,
      id: "slack-pair",
      say: "Pair this machine with the shared Hedge Slack app, so your Slack marks start threads here. Set slack.router and slack.sharedBotId first.",
      test: async (ctx) => {
        const { checkedPairing, sharedSecret } = await import("./lib/shared-link.ts");
        const settings = { router: optional(ctx, router), userId: optional(ctx, userId) ?? "", botId: optional(ctx, sharedBotId) };
        const renewal = await ctx.secrets.read("shared.renewal").catch(() => undefined);
        return !("problem" in (await checkedPairing(await ctx.secrets.read(sharedSecret), settings, renewal)));
      },
      repair: { ask: "Run this command and follow its steps.", command: "hedge slack-trigger pair", interactive: true },
    });
    hedge.command("slack-trigger", {
      summary: "Pair with the shared Slack app, or check the pairing",
      subcommands: ["pair", "check", "launch", "title", "send"],
      run: async (args, ctx) => (await import("./lib/command.ts")).slackTrigger(args, await commandDeps(ctx, userId, emoji, captureEmoji)),
    });
    hedge.command("slack-reply", {
      ...hub,
      summary: "Post or edit a reply, a reaction, or a status in the Slack thread that started this T3 thread, or unmute Hedge there",
      subcommands: ["react", "status", "edit", "unmute"],
      prepareHubArgs: async (args, io) => (await import("./lib/reply-command.ts")).slackReplyHubArgs(args, io),
      run: async (args, ctx) => (await import("./lib/reply-command.ts")).slackReply(args, { home: homedir(), stateDir: ctx.stateDir, stdin: ctx.stdin(), print: ctx.print }),
    });
    hedge.service({
      ...hub,
      id: "slack-trigger",
      run: async (ctx) => (await import("./lib/command.ts")).listenUntilSignalled(await commandDeps(ctx, userId, emoji, captureEmoji, pager)),
    });
  },
} satisfies Pack;

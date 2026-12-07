import type { Counts } from "./counts.ts";
import { createIntroLimit, type IntroLimits } from "./intro-limit.ts";
import { isAllowed, type Allowlist } from "./pairing.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackCall } from "./slack-api.ts";
import { isSignedBySlack } from "./slack-signature.ts";
import type { After, Choice, Store } from "./store.ts";
import { mayHaveSent, quiet, siteLink, writeBudgetMs } from "./writes.ts";

export const slackPairPrompt = [
  "Pair my Hedge hub with the shared @Hedge Slack app.",
  "Follow the Slack pack's slack-pair skill: run `hedge slack-trigger pair` on my hub, and ask me for the six words from Slack's page on a secret card.",
  "Then run `hedge slack-trigger check` on the hub, and tell me what it says.",
].join("\n");
export const t3PairLink = `https://app.t3.codes/new?prompt=${encodeURIComponent(slackPairPrompt)}`;
const linkTo = (url: string, label: string) => `<${url.replaceAll("&", "&amp;")}|${label}>`;
export const clickDeadlineMs = 2_500;
export const visibleRepliesAction = "hedge_visible_replies";
export const homeText = {
  notEnabled: "Hedge is not enabled for your account yet.",
  unpaired: `Your hub is not paired yet. Run \`hedge slack-trigger pair\` on your Hedge hub to pair it, or ${linkTo(t3PairLink, "pair it from T3 Code")} in one click.`,
  offline: "Your hub is paired, but it is not connected right now.",
  connected: "Your hub is connected.",
  visibleReplies: "Allow Hedge to post visible replies in threads you react to or mention @Hedge in.",
  links: `${linkTo(siteLink("slack/", "home"), "How the Hedge app works")} · ${linkTo(siteLink("", "home"), "What is Hedge?")}`,
};
export const introText = {
  unpaired: `Hedge is not set up for you yet. ${linkTo(t3PairLink, "Pair your hub from T3 Code")} in one click, or ${linkTo(siteLink("slack/", "intro"), "see how to pair your hub")}.`,
  notEnabled: `Hedge is not enabled for your Slack account yet. Ask your workspace's Hedge admin to add your Slack account to the allowlist. ${linkTo(siteLink("slack/", "intro"), "See how the Hedge app works")}.`,
  offline: "Your Hedge hub is not connected, so it did not get this mention. Check that your hub is running.",
};

type HomeOptions = { signingSecret: string; allow: Allowlist; allowVisibleReplies: boolean; store: Store; slack: SlackCall; counts: Counts; routes: ReturnType<typeof createRoutes>; now: () => number; monotonic: () => number; after: After; permit: (person: Person, choice: Choice) => void; introLimits: IntroLimits };
type Click = Person & { on: boolean; actionTs: number };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text, verbatim: true } });
const answer = (status: number) => new Response(null, { status });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function actionTsOf(value: unknown) {
  const match = typeof value === "string" ? /^(\d{1,10})\.(\d{1,6})$/.exec(value) : null;
  if (!match?.[1] || !match[2]) return undefined;
  const micros = Number(match[1]) * 1_000_000 + Number(match[2].padEnd(6, "0"));
  return micros > 0 && Number.isSafeInteger(micros) ? micros : undefined;
}

function clickOf(payload: unknown, team: string): Click | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions" || !isRecord(payload.view) || payload.view.type !== "home") return undefined;
  const { team: from, user, actions } = payload;
  if (!isRecord(from) || from.id !== team || !isRecord(user) || !isText(user.id) || (user.team_id !== undefined && user.team_id !== team)) return undefined;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!isRecord(action) || action.type !== "button" || action.action_id !== visibleRepliesAction || (action.value !== "on" && action.value !== "off")) return undefined;
  const actionTs = actionTsOf(action.action_ts);
  return actionTs === undefined ? undefined : { team, user: user.id, on: action.value === "on", actionTs };
}

export function createHome({ signingSecret, allow, allowVisibleReplies, store, slack, counts, routes, now, monotonic, after, permit, introLimits }: HomeOptions) {
  const allowedIntros = { limit: createIntroLimit(monotonic, introLimits.allowed), count: "intro" };
  const deniedIntros = { limit: createIntroLimit(monotonic, introLimits.denied), count: "notEnabledIntro" };
  const publishing = new Map<string, { again: boolean }>();

  const withBudget = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    try {
      return await work(budget.signal);
    } finally {
      stop();
    }
  };

  const viewFor = async (person: Person) => [...(await statusFor(person)), section(homeText.links)];

  const statusFor = async (person: Person) => {
    if (!isAllowed(allow, person)) return [section(homeText.notEnabled)];
    const settings = await store.answered(store.settingsOf(person));
    if (settings.paired) permit(person, settings);
    if (!settings.paired && !settings.issued) return [section(homeText.unpaired)];
    const blocks = [section(routes.isConnected(person) ? homeText.connected : homeText.offline)];
    if (!allowVisibleReplies || !settings.paired) return blocks;
    const on = settings.visibleReplies;
    const button = { type: "button", action_id: visibleRepliesAction, value: on ? "off" : "on", text: { type: "plain_text", text: on ? "Turn off" : "Turn on" } };
    return [...blocks, { ...section(`${homeText.visibleReplies}\nVisible replies are ${on ? "on" : "off"}.`), accessory: button }];
  };

  const publishOnce = async (person: Person) => {
    const blocks = await viewFor(person).catch(() => undefined);
    if (!blocks) return;
    const published = await withBudget((signal) => slack("views.publish", { user_id: person.user, view: { type: "home", blocks } }, signal)).catch(() => undefined);
    counts.wrote("home", published?.ok ? "ok" : "failed");
  };

  const publish = (person: Person) => {
    const key = eventKey(person, "");
    const running = publishing.get(key);
    if (running) return void (running.again = true);
    const state = { again: true };
    publishing.set(key, state);
    void (async () => {
      while (state.again) {
        state.again = false;
        await publishOnce(person);
      }
      publishing.delete(key);
    })();
  };

  const applied = (person: Person, click: Click, choice: Choice | undefined) => {
    if (choice) permit(person, choice);
    counts.wrote("visibleReplies", choice ? (click.on ? "on" : "off") : "unchanged");
    publish(person);
  };

  const postIntro = async (person: Person, channel: string, threadTs: string | undefined, text: string, { limit, count }: typeof allowedIntros) => {
    const sent = await withBudget((signal) => slack("chat.postEphemeral", { channel, user: person.user, text, ...(threadTs ? { thread_ts: threadTs } : {}), ...quiet }, signal));
    if (!sent.ok && sent.error !== "ratelimited" && !mayHaveSent(sent)) limit.forget(eventKey(person, ""));
    counts.wrote(count, sent.ok ? "ok" : "failed");
  };

  const introduce = async (person: Person, channel: string, threadTs: string | undefined) => {
    const settings = await store.answered(store.settingsOf(person)).catch(() => undefined);
    if (!settings) return allowedIntros.limit.forget(eventKey(person, ""));
    await postIntro(person, channel, threadTs, settings.paired || settings.issued ? introText.offline : introText.unpaired, allowedIntros);
  };

  return {
    opened(person: Person) {
      publish(person);
    },
    mentioned(person: Person, channel: string, threadTs: string | undefined, fromLocalActor: boolean) {
      if (!isAllowed(allow, person)) {
        if (fromLocalActor && deniedIntros.limit.take(eventKey(person, ""))) void postIntro(person, channel, threadTs, introText.notEnabled, deniedIntros);
        return;
      }
      if (routes.takesEventsFor(person) || !allowedIntros.limit.take(eventKey(person, ""))) return;
      void introduce(person, channel, threadTs);
    },
    async interact(request: Request) {
      const body = await request.text();
      if (!isSignedBySlack(request.headers, body, signingSecret, now())) return answer(401);
      const click = clickOf(parseJson(new URLSearchParams(body).get("payload") ?? ""), allow.team);
      if (!click) return answer(400);
      if (!isAllowed(allow, click) || !allowVisibleReplies) return answer(403);
      const person = { team: click.team, user: click.user };
      const update = store.chooseVisibleReplies(person, click.on, click.actionTs);
      const stored = await store.answered(update, clickDeadlineMs).then(
        (choice) => ({ choice }),
        () => undefined,
      );
      if (stored) {
        applied(person, click, stored.choice);
        return answer(200);
      }
      update.then(
        (choice) => applied(person, click, choice),
        () => publish(person),
      );
      return answer(500);
    },
    sweep() {
      allowedIntros.limit.sweep();
      deniedIntros.limit.sweep();
    },
  };
}

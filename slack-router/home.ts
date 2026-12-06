import type { Counts } from "./counts.ts";
import { isAllowed, type Allowlist } from "./pairing.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackCall } from "./slack-api.ts";
import { isSignedBySlack } from "./slack-signature.ts";
import type { After, Choice, Store } from "./store.ts";
import { quiet, writeBudgetMs } from "./writes.ts";

export const introGapMs = 24 * 60 * 60_000;
export const visibleRepliesAction = "hedge_visible_replies";
export const homeText = {
  notEnabled: "Hedge is not enabled for your account yet.",
  unpaired: "Your hub is not paired yet. Run `hedge slack-trigger pair` on your Hedge hub to pair it.",
  offline: "Your hub is paired, but it is not connected right now.",
  connected: "Your hub is connected.",
  visibleReplies: "Allow Hedge to post visible replies in threads you react to or mention @Hedge in.",
};
export const introText = {
  unpaired: "Hedge is not set up for you yet. Open the Home tab of the Hedge app to see how to pair your hub.",
  offline: "Your Hedge hub is not connected, so it did not get this mention. Check that your hub is running.",
};

type HomeOptions = { signingSecret: string; allow: Allowlist; allowVisibleReplies: boolean; store: Store; slack: SlackCall; counts: Counts; routes: ReturnType<typeof createRoutes>; now: () => number; monotonic: () => number; after: After; permit: (person: Person, choice: Choice) => void };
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

export function actionTsOf(value: unknown) {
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
  if (!isRecord(action) || action.action_id !== visibleRepliesAction || (action.value !== "on" && action.value !== "off")) return undefined;
  const actionTs = actionTsOf(action.action_ts);
  return actionTs === undefined ? undefined : { team, user: user.id, on: action.value === "on", actionTs };
}

export function createHome({ signingSecret, allow, allowVisibleReplies, store, slack, counts, routes, now, monotonic, after, permit }: HomeOptions) {
  const introduced = new Map<string, number>();

  const withBudget = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    try {
      return await work(budget.signal);
    } finally {
      stop();
    }
  };

  const viewFor = async (person: Person) => {
    if (!isAllowed(allow, person)) return [section(homeText.notEnabled)];
    const settings = await store.answered(store.settingsOf(person));
    if (!settings.paired) return [section(homeText.unpaired)];
    const blocks = [section(routes.isConnected(person) ? homeText.connected : homeText.offline)];
    if (!allowVisibleReplies) return blocks;
    const on = settings.visibleReplies;
    const button = { type: "button", action_id: visibleRepliesAction, value: on ? "off" : "on", text: { type: "plain_text", text: on ? "Turn off" : "Turn on" } };
    return [...blocks, { ...section(`${homeText.visibleReplies}\nVisible replies are ${on ? "on" : "off"}.`), accessory: button }];
  };

  const publish = async (person: Person) => {
    const blocks = await viewFor(person).catch(() => undefined);
    if (!blocks) return;
    const published = await withBudget((signal) => slack("views.publish", { user_id: person.user, view: { type: "home", blocks } }, signal));
    counts.wrote("home", published.ok ? "ok" : "failed");
  };

  const introduce = async (person: Person, channel: string, threadTs: string | undefined) => {
    const settings = await store.answered(store.settingsOf(person)).catch(() => undefined);
    if (!settings) return introduced.delete(eventKey(person, ""));
    const text = settings.paired ? introText.offline : introText.unpaired;
    const sent = await withBudget((signal) => slack("chat.postEphemeral", { channel, user: person.user, text, ...(threadTs ? { thread_ts: threadTs } : {}), ...quiet }, signal));
    counts.wrote("intro", sent.ok ? "ok" : "failed");
  };

  return {
    opened(person: Person) {
      void publish(person);
    },
    mentioned(person: Person, channel: string, threadTs: string | undefined) {
      if (!isAllowed(allow, person) || routes.takesEventsFor(person)) return;
      const key = eventKey(person, "");
      const last = introduced.get(key);
      if (last !== undefined && monotonic() - last < introGapMs) return;
      introduced.set(key, monotonic());
      void introduce(person, channel, threadTs);
    },
    async interact(request: Request) {
      const body = await request.text();
      if (!isSignedBySlack(request.headers, body, signingSecret, now())) return answer(401);
      const click = clickOf(parseJson(new URLSearchParams(body).get("payload") ?? ""), allow.team);
      if (!click) return answer(400);
      if (!isAllowed(allow, click) || !allowVisibleReplies) return answer(403);
      const person = { team: click.team, user: click.user };
      const stored = await store.answered(store.chooseVisibleReplies(person, click.on, click.actionTs)).then(
        (choice) => ({ choice }),
        () => undefined,
      );
      if (!stored) return answer(500);
      if (stored.choice) permit(person, stored.choice);
      counts.wrote("visibleReplies", stored.choice ? (click.on ? "on" : "off") : "unchanged");
      void publish(person);
      return answer(200);
    },
    sweep() {
      for (const [key, at] of introduced) if (monotonic() - at >= introGapMs) introduced.delete(key);
    },
  };
}

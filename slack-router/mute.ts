import type { Counts } from "./counts.ts";
import { actionTsOf, clickDeadlineMs } from "./home.ts";
import { muteAction, readMute } from "./mute-button.ts";
import { eventKey, type Person } from "./routes.ts";
import type { SlackCall } from "./slack-api.ts";
import { actorOf } from "./shortcuts.ts";
import type { After, Muting, Store, ThreadPlace } from "./store.ts";
import { isSlackTs, quiet, writeBudgetMs } from "./writes.ts";

export const muteText = {
  notOwner: "Only the person who started this Hedge thread can mute it.",
  muted: "Muted Hedge in this thread. To turn updates back on, run `hedge slack-reply unmute` from the T3 thread.",
};
export const mutedSuffix = " · Muted";
export const muteClickLimits = { perClicker: 20, windowMs: 60_000, clickers: 10_000, section: 3_000, footer: 2_000 };

type MuteOptions = { team: string; key: Buffer; store: Store; slack: SlackCall; counts: Counts; monotonic: () => number; after: After };
type Clicked = { ts: string; blocks: unknown };
type Click = { clicker: Person; place: ThreadPlace; actionTs: number; where?: string; message?: Clicked };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const channelPattern = /^[CDG][A-Z0-9]{1,30}$/;
const answer = (status: number) => new Response(null, { status });

export const isMuteClick = (payload: Record<string, unknown>) => payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && action.action_id === muteAction);

function whereOf(payload: Record<string, unknown>) {
  if (payload.channel === undefined || payload.channel === null) return { where: undefined };
  const id = isRecord(payload.channel) ? payload.channel.id : undefined;
  return typeof id === "string" && channelPattern.test(id) ? { where: id } : undefined;
}

function clickOf(payload: Record<string, unknown>, team: string, key: Buffer): Click | undefined {
  const clicker = actorOf(payload, team);
  const { actions } = payload;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!clicker || !isRecord(action) || action.type !== "button" || action.action_id !== muteAction) return undefined;
  const actionTs = actionTsOf(action.action_ts);
  const place = readMute(key, team, action.value);
  const located = whereOf(payload);
  if (actionTs === undefined || !place || !located) return undefined;
  const { where } = located;
  if (where !== undefined && !where.startsWith("D") && where !== place.channel) return undefined;
  const ephemeral = isRecord(payload.container) && payload.container.is_ephemeral === true;
  const message = !ephemeral && isRecord(payload.message) && isSlackTs(payload.message.ts) ? { ts: payload.message.ts, blocks: payload.message.blocks } : undefined;
  return { clicker, place, actionTs, ...(where ? { where } : {}), ...(message ? { message } : {}) };
}

const mrkdwnOf = (value: unknown, limit: number) => (isRecord(value) && value.type === "mrkdwn" && typeof value.text === "string" && value.text !== "" && value.text.length <= limit ? value.text : undefined);

export function mutedMessageOf(blocks: unknown) {
  if (!Array.isArray(blocks)) return undefined;
  const section = blocks.find((block) => isRecord(block) && block.type === "section");
  const context = blocks.find((block) => isRecord(block) && block.type === "context");
  const text = isRecord(section) ? mrkdwnOf(section.text, muteClickLimits.section) : undefined;
  const elements = isRecord(context) && Array.isArray(context.elements) && context.elements.length === 1 ? context.elements : undefined;
  const shown = elements ? mrkdwnOf(elements[0], muteClickLimits.footer) : undefined;
  if (text === undefined || shown === undefined) return undefined;
  const footer = shown.endsWith(mutedSuffix) ? shown : `${shown}${mutedSuffix}`;
  return {
    text: `${text}\n${footer}`,
    blocks: [
      { type: "section", expand: true, text: { type: "mrkdwn", text, verbatim: true } },
      { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ],
  };
}

export function createMuteClicks({ team, key, store, slack, counts, monotonic, after }: MuteOptions) {
  const clicks = new Map<string, number[]>();

  const recentOf = (times: number[]) => times.filter((at) => monotonic() - at < muteClickLimits.windowMs);

  const mayClick = (clicker: Person) => {
    const id = eventKey(clicker, "");
    const times = recentOf(clicks.get(id) ?? []);
    if (times.length >= muteClickLimits.perClicker) return false;
    clicks.delete(id);
    const oldest = clicks.keys().next();
    if (clicks.size >= muteClickLimits.clickers && !oldest.done) clicks.delete(oldest.value);
    clicks.set(id, [...times, monotonic()]);
    return true;
  };

  const withBudget = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    try {
      return await work(budget.signal);
    } finally {
      stop();
    }
  };

  const tell = async (where: string | undefined, user: string, place: ThreadPlace, text: string) => {
    if (where === undefined) return;
    await withBudget((signal) => slack("chat.postEphemeral", { channel: where, user, text, ...(where === place.channel ? { thread_ts: place.rootTs } : {}), ...quiet }, signal)).catch(() => undefined);
  };

  const strip = async ({ place, message, where }: Click) => {
    if (!message || where !== place.channel) return false;
    const shown = mutedMessageOf(message.blocks);
    const live = shown && (await store.answered(store.isLiveStatus(place, message.ts)).catch(() => false));
    if (!shown || !live) return false;
    const updated = await withBudget((signal) => slack("chat.update", { channel: place.channel, ts: message.ts, link_names: false, parse: "none", ...shown }, signal)).catch(() => undefined);
    return updated?.ok === true;
  };

  const confirm = async (click: Click) => {
    if (!(await strip(click))) await tell(click.where, click.place.user, click.place, muteText.muted);
  };

  const outcomeOf = (muting: Muting) => (muting === "muted" ? "ok" : muting === "stale" ? "unchanged" : "denied");

  return {
    async click(payload: Record<string, unknown>) {
      const click = clickOf(payload, team, key);
      if (!click) return answer(400);
      if (!mayClick(click.clicker)) {
        counts.wrote("mute", "limited");
        return answer(200);
      }
      if (click.clicker.user !== click.place.user) {
        counts.wrote("mute", "denied");
        void tell(click.where, click.clicker.user, click.place, muteText.notOwner);
        return answer(200);
      }
      const update = store.muteThread(click.place, click.actionTs);
      const stored = await store.answered(update, clickDeadlineMs).then(
        (muting) => ({ muting }),
        () => undefined,
      );
      if (!stored) {
        counts.wrote("mute", "failed");
        update.then(
          (muting) => void (muting === "muted" && confirm(click)),
          () => undefined,
        );
        return answer(500);
      }
      counts.wrote("mute", outcomeOf(stored.muting));
      if (stored.muting === "muted") void confirm(click);
      return answer(200);
    },
    sweep() {
      for (const [id, times] of clicks) {
        const recent = recentOf(times);
        if (recent.length === 0) clicks.delete(id);
        else clicks.set(id, recent);
      }
    },
  };
}

import { allowRevokeAction, allowRevokeKeyOf, allowRevokeLifetimeMs, readAllowRevoke, type AllowRevokeButton } from "./allow-button.ts";
import type { Counts } from "./counts.ts";
import { allowEventPrefix } from "./events.ts";
import { actionTsOf, clickDeadlineMs } from "./home.ts";
import { isLocal, muteButtonSkewMs, whereOf } from "./mute.ts";
import { eventKey, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackAnswer, type SlackCall } from "./slack-api.ts";
import { trustedActorOf } from "./shortcuts.ts";
import type { After, AllowRevoke, Store } from "./store.ts";
import { isSlackTs, quiet, writeBudgetMs } from "./writes.ts";

export const allowRevokeText = {
  notOwner: "Only the person who granted this access can revoke it.",
  expired: "This revoke button expired.",
  revoked: "Access revoked. That Hedge thread can no longer post here with this grant.",
  already: "This grant was already revoked or expired.",
  failed: "Hedge could not revoke that access right now. Try again in a moment.",
};
export const allowRevokeLimits = { perPerson: 20, windowMs: 60_000, people: 10_000, feedbackInFlight: 10 };

type AllowRevokeOptions = { team: string; muteKey: Buffer; store: Store; slack: SlackCall; counts: Counts; now: () => number; monotonic: () => number; after: After; endLocal: (person: Person, id: string, revoked: boolean) => void };
type Click = { clicker: Person; button: AllowRevokeButton; local: boolean; where?: string; threadTs?: string };
type Method = "chat.postEphemeral" | "chat.postMessage";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const answer = (status: number) => new Response(null, { status });

export const isAllowRevokeClick = (payload: Record<string, unknown>) => payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && action.action_id === allowRevokeAction);

const threadTsOf = (payload: Record<string, unknown>) => [payload.container, payload.message].map((part) => (isRecord(part) && isSlackTs(part.thread_ts) ? part.thread_ts : undefined)).find((ts) => ts !== undefined);

function clickOf(payload: Record<string, unknown>, team: string, key: Buffer, now: number): Click | undefined {
  const clicker = trustedActorOf(payload, team);
  const { actions } = payload;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!clicker || !isRecord(action) || action.type !== "button" || action.action_id !== allowRevokeAction || actionTsOf(action.action_ts) === undefined) return undefined;
  const button = readAllowRevoke(key, team, action.value);
  const located = whereOf(payload);
  if (!button || !located || button.issuedAt * 1000 > now + muteButtonSkewMs) return undefined;
  const { where } = located;
  const threadTs = threadTsOf(payload);
  return { clicker, button, local: isLocal(payload, team), ...(where ? { where } : {}), ...(threadTs ? { threadTs } : {}) };
}

export function createAllowRevokes({ team, muteKey, store, slack, counts, now, monotonic, after, endLocal }: AllowRevokeOptions) {
  const key = allowRevokeKeyOf(muteKey);
  const acts = new Map<string, number[]>();
  const blockedUntil: Record<Method, number> = { "chat.postEphemeral": Number.NEGATIVE_INFINITY, "chat.postMessage": Number.NEGATIVE_INFINITY };
  let feedbackInFlight = 0;

  const recentOf = (times: number[]) => times.filter((at) => monotonic() - at < allowRevokeLimits.windowMs);

  const mayAct = (person: Person) => {
    const id = eventKey(person, "");
    const times = recentOf(acts.get(id) ?? []);
    if (times.length >= allowRevokeLimits.perPerson) return false;
    acts.delete(id);
    const oldest = acts.keys().next();
    if (acts.size >= allowRevokeLimits.people && !oldest.done) acts.delete(oldest.value);
    acts.set(id, [...times, monotonic()]);
    return true;
  };

  const call = async (method: Method, args: Record<string, unknown>, signal: AbortSignal): Promise<SlackAnswer | undefined> => {
    if (monotonic() < blockedUntil[method]) return undefined;
    const answered = await slack(method, args, signal).catch(() => undefined);
    if (answered && !answered.ok && answered.error === "ratelimited") {
      blockedUntil[method] = Math.max(blockedUntil[method], monotonic() + retrySecondsOf(answered.retryAfter) * 1000);
      counts.add("slackRateLimited");
    }
    return answered;
  };

  const tell = (click: Click, canonical: string, user: string, text: string, directFallback: boolean) => {
    if (feedbackInFlight >= allowRevokeLimits.feedbackInFlight) return counts.wrote("allowRevokeNote", "skipped");
    feedbackInFlight += 1;
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    const direct = () => call("chat.postMessage", { channel: user, text, ...quiet }, budget.signal);
    const work = async () => {
      if (click.where?.startsWith("D")) return direct();
      const answered = await call("chat.postEphemeral", { channel: canonical, user, text, ...(click.threadTs ? { thread_ts: click.threadTs } : {}), ...quiet }, budget.signal);
      if (directFallback && answered && !answered.ok && answered.error === "not_in_channel") return direct();
      return answered;
    };
    void work()
      .catch(() => undefined)
      .finally(() => {
        stop();
        feedbackInFlight -= 1;
      });
  };

  const canonicalOf = async (click: Click, deadlineMs: number) => {
    const { where, button } = click;
    const asked = where === undefined || where.startsWith("D") ? [button.channel] : [button.channel, where];
    const found = await store.answered(Promise.all(asked.map((channel) => store.canonicalChannelOf(team, channel))), deadlineMs).catch(() => undefined);
    if (!found) return { failed: true as const };
    const [canonical, here] = found;
    return { failed: false as const, canonical: canonical ?? button.channel, matches: here === undefined || here === canonical };
  };

  const textOf = (outcome: AllowRevoke | undefined) => (outcome === "revoked" ? allowRevokeText.revoked : outcome === "already_revoked" || outcome === "expired" ? allowRevokeText.already : allowRevokeText.failed);

  return {
    handles: isAllowRevokeClick,
    async click(payload: Record<string, unknown>) {
      const click = clickOf(payload, team, key, now());
      if (!click) return answer(400);
      const startedAt = monotonic();
      const resolved = await canonicalOf(click, clickDeadlineMs);
      if (resolved.failed) {
        counts.wrote("allowRevoke", "failed");
        return answer(500);
      }
      if (!resolved.matches) return answer(400);
      const { canonical } = resolved;
      const { button } = click;
      const owner: Person = { team, user: button.user };
      if (click.clicker.user !== button.user) {
        counts.wrote("allowRevoke", "denied");
        if (click.local && mayAct(click.clicker)) tell(click, canonical, click.clicker.user, allowRevokeText.notOwner, false);
        return answer(200);
      }
      if (now() - button.issuedAt * 1000 > allowRevokeLifetimeMs) {
        counts.wrote("allowRevoke", "expired");
        if (mayAct(owner)) tell(click, canonical, owner.user, allowRevokeText.expired, false);
        return answer(200);
      }
      const id = `${allowEventPrefix}${button.suffix}`;
      const update = store.revokeAllowMark(owner, id);
      void update.then(
        (outcome) => {
          endLocal(owner, id, outcome === "revoked" || outcome === "already_revoked");
        },
        () => undefined,
      );
      const outcome = await store.answered(update, Math.max(1, clickDeadlineMs - (monotonic() - startedAt))).catch(() => undefined);
      counts.wrote("allowRevoke", outcome === "revoked" ? "ok" : outcome === undefined ? "failed" : "already");
      if (mayAct(owner)) tell(click, canonical, owner.user, textOf(outcome), true);
      return answer(outcome === undefined ? 500 : 200);
    },
    sweep() {
      for (const [id, times] of acts) {
        const recent = recentOf(times);
        if (recent.length === 0) acts.delete(id);
        else acts.set(id, recent);
      }
    },
  };
}

import type { Counts } from "./counts.ts";
import type { createHome } from "./home.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackSignatures } from "./slack-signature.ts";
import type { MarkPlace } from "./store.ts";

export const slackEvents = { bot: ["app_mention"], user: ["reaction_added"] };
export const shortcutEventPrefix = "shortcut:";
export const dmShortcutEventPrefix = `${shortcutEventPrefix}dm_`;
export const allowEventPrefix = "allow:";
export const isSlackTs = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}\.\d{6}$/.test(value);
const routedTypes = new Set([...slackEvents.bot, ...slackEvents.user]);
const dedupeMs = 60 * 60_000;
export const deliveredLimit = 10_000;
export const channelMoveDeadlineMs = 2_500;

type EventsOptions = {
  signatures: SlackSignatures;
  team: string;
  monotonic: () => number;
  counts: Counts;
  routes: Pick<ReturnType<typeof createRoutes>, "deliver"> & { placeOf?: (person: Person, id: string, generation?: number) => MarkPlace | undefined };
  home: Pick<ReturnType<typeof createHome>, "opened" | "mentioned">;
  directMessage?: (person: Person, channel: string, ts: string, event: Record<string, unknown>) => void;
  channelMoved?: (team: string, from: string, to: string, order: number) => Promise<boolean>;
};
type Delivered = MarkPlace & { generation?: number; receivedAt: number };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isFromWorkspace = (team: string, event: Record<string, unknown>) => [event.team, event.user_team].every((actorTeam) => actorTeam === undefined || actorTeam === team);
const movableChannel = /^[CG][A-Z0-9]{1,30}$/;
const dmChannel = /^D[A-Z0-9]{1,30}$/;
const isMovableChannel = (value: unknown): value is string => typeof value === "string" && movableChannel.test(value);
const isTopLevelDirectMessage = (event: Record<string, unknown>): event is Record<string, unknown> & { channel: string; ts: string; user: string } =>
  event.type === "message" &&
  event.channel_type === "im" &&
  typeof event.channel === "string" &&
  dmChannel.test(event.channel) &&
  isSlackTs(event.ts) &&
  isText(event.user) &&
  event.subtype === undefined &&
  event.app_id === undefined &&
  (event.thread_ts === undefined || event.thread_ts === event.ts);
const eventTsPattern = /^(\d{1,10})\.(\d{6})$/;
const safeOrder = (order: number) => (Number.isSafeInteger(order) && order > 0 ? order : undefined);

export function eventOrderOf(envelope: Record<string, unknown>, event: Record<string, unknown>) {
  if (event.event_ts !== undefined) {
    const parts = typeof event.event_ts === "string" ? eventTsPattern.exec(event.event_ts) : null;
    return parts ? safeOrder(Number(parts[1]) * 1_000_000 + Number(parts[2])) : undefined;
  }
  const time = envelope.event_time;
  return typeof time === "number" && Number.isSafeInteger(time) ? safeOrder(time * 1_000_000) : undefined;
}

const namesLocalActor = (team: string, envelope: Record<string, unknown>, event: Record<string, unknown>) => envelope.is_ext_shared_channel === false || event.user_team === team;

function placeOf(event: Record<string, unknown>): MarkPlace | undefined {
  if (event.type === "app_mention" && isText(event.channel) && isText(event.ts)) return { channel: event.channel, ts: event.ts, threadTs: isText(event.thread_ts) && event.thread_ts !== event.ts ? event.thread_ts : "" };
  const item = event.item;
  if (event.type === "reaction_added" && isRecord(item) && item.type === "message" && isText(item.channel) && isText(item.ts)) return { channel: item.channel, ts: item.ts, threadTs: null };
  return undefined;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export function createSlackEvents({ signatures, team: allowedTeam, monotonic, counts, routes, home, directMessage, channelMoved }: EventsOptions) {
  const seen = new Map<string, number>();
  const delivered = new Map<string, Delivered>();
  const isOld = (receivedAt: number) => monotonic() - receivedAt >= dedupeMs;
  const forgetOld = () => {
    for (const [id, receivedAt] of seen) {
      if (!isOld(receivedAt)) break;
      seen.delete(id);
    }
    for (const [key, entry] of delivered) {
      if (!isOld(entry.receivedAt)) break;
      delivered.delete(key);
    }
  };
  const keepPlace = (person: Person, id: string, place: MarkPlace, generation?: number) => {
    const key = eventKey(person, id);
    delivered.delete(key);
    delivered.set(key, { channel: place.channel, ts: place.ts, threadTs: place.threadTs, ...(place.allow ? { allow: place.allow } : {}), ...(generation === undefined ? {} : { generation }), receivedAt: monotonic() });
    if (delivered.size <= deliveredLimit) return;
    const oldest = delivered.keys().next();
    if (!oldest.done) delivered.delete(oldest.value);
  };
  const isDuplicate = (id: string) => {
    forgetOld();
    if (!seen.has(id)) return false;
    counts.add("duplicates");
    return true;
  };
  const moved = async (envelope: Record<string, unknown>, event: Record<string, unknown>) => {
    const { old_channel_id: from, new_channel_id: to } = event;
    if (event.type !== "channel_id_changed" || !isMovableChannel(from) || !isMovableChannel(to) || from === to || !channelMoved) return true;
    const order = eventOrderOf(envelope, event);
    if (order === undefined) {
      counts.wrote("channelMove", "invalid");
      return true;
    }
    return channelMoved(allowedTeam, from, to, order);
  };
  const receive = async (envelope: Record<string, unknown>, isRetry: boolean) => {
    const { event_id: id, team_id: team, event } = envelope;
    if (typeof id !== "string" || id.startsWith(shortcutEventPrefix) || id.startsWith(allowEventPrefix) || team !== allowedTeam || !isRecord(event) || typeof event.type !== "string" || !isFromWorkspace(allowedTeam, event) || event.bot_id !== undefined) return true;
    if (isRetry) counts.add("retried");
    if (isDuplicate(id)) return true;
    if (!(await moved(envelope, event))) return false;
    if (isDuplicate(id)) return true;
    seen.set(id, monotonic());
    counts.received(event.type);
    if (event.type === "app_home_opened" && event.tab === "home" && isText(event.user)) home.opened({ team: allowedTeam, user: event.user });
    if (isTopLevelDirectMessage(event) && envelope.is_ext_shared_channel !== true) {
      directMessage?.({ team: allowedTeam, user: event.user }, event.channel, event.ts, event);
      return true;
    }
    if (!routedTypes.has(event.type) || !isText(event.user)) return true;
    if (event.type === "app_mention" && isText(event.channel)) home.mentioned({ team: allowedTeam, user: event.user }, event.channel, isText(event.thread_ts) ? event.thread_ts : undefined, namesLocalActor(allowedTeam, envelope, event));
    const place = placeOf(event);
    const kept = routes.deliver(event.user, { type: "event", id, team, event }, place ? { place } : undefined);
    if (kept && place) keepPlace({ team, user: event.user }, id, place);
    return true;
  };

  return {
    async fetch(request: Request) {
      const body = await request.text();
      if (!signatures.isSigned(request.headers, body)) return new Response(null, { status: 401 });
      const envelope = parseJson(body);
      if (!isRecord(envelope)) return new Response(null, { status: 400 });
      if (!signatures.takeOnce(request.headers)) return new Response(null, { status: 401 });
      if (envelope.type === "url_verification" && typeof envelope.challenge === "string") return Response.json({ challenge: envelope.challenge });
      if (envelope.type === "event_callback" && !(await receive(envelope, /^[1-9]\d*$/.test(request.headers.get("x-slack-retry-num") ?? "")))) return signatures.giveBack(request.headers), new Response(null, { status: 500 });
      if (envelope.type === "app_rate_limited") counts.add("slackRateLimited");
      return new Response(null, { status: 200 });
    },
    registerPlace(person: Person, id: string, place: MarkPlace, generation?: number) {
      forgetOld();
      keepPlace(person, id, place, generation);
    },
    placeDeliveredTo(person: Person, id: string, generation?: number): MarkPlace | undefined {
      forgetOld();
      const buffered = routes.placeOf?.(person, id, generation);
      if (buffered) return { channel: buffered.channel, ts: buffered.ts, threadTs: buffered.threadTs, ...(buffered.allow ? { allow: buffered.allow } : {}) };
      const entry = delivered.get(eventKey(person, id));
      if (!entry || (entry.generation !== undefined && entry.generation !== generation)) return undefined;
      return { channel: entry.channel, ts: entry.ts, threadTs: entry.threadTs, ...(entry.allow ? { allow: entry.allow } : {}) };
    },
    sweep: forgetOld,
  };
}

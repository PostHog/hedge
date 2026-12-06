import type { Counts } from "./counts.ts";
import type { createRoutes, Person } from "./routes.ts";
import { isSignedBySlack } from "./slack-signature.ts";
import type { MarkPlace } from "./store.ts";

export const slackEvents = { bot: ["app_mention"], user: ["reaction_added"] };
const routedTypes = new Set([...slackEvents.bot, ...slackEvents.user]);
const dedupeMs = 60 * 60_000;

type EventsOptions = { signingSecret: string; team: string; now: () => number; counts: Counts; routes: ReturnType<typeof createRoutes> };
type Delivered = MarkPlace & { receivedAt: number };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const deliveryKey = (person: Person, id: string) => JSON.stringify([person.team, person.user, id]);
const isFromWorkspace = (team: string, event: Record<string, unknown>) => [event.team, event.user_team].every((actorTeam) => actorTeam === undefined || actorTeam === team);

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

export function createSlackEvents({ signingSecret, team: allowedTeam, now, counts, routes }: EventsOptions) {
  const seen = new Map<string, number>();
  const delivered = new Map<string, Delivered>();
  const isOld = (receivedAt: number) => now() - receivedAt >= dedupeMs;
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
  const isDuplicate = (id: string) => {
    forgetOld();
    if (seen.has(id)) return true;
    seen.set(id, now());
    return false;
  };
  const receive = (envelope: Record<string, unknown>, isRetry: boolean) => {
    const { event_id: id, team_id: team, event } = envelope;
    if (typeof id !== "string" || team !== allowedTeam || !isRecord(event) || typeof event.type !== "string" || !isFromWorkspace(allowedTeam, event) || event.bot_id !== undefined) return;
    if (isRetry) counts.add("retried");
    if (isDuplicate(id)) return counts.add("duplicates");
    counts.received(event.type);
    if (!routedTypes.has(event.type) || !isText(event.user)) return;
    const place = placeOf(event);
    const kept = routes.deliver(event.user, { type: "event", id, team, event });
    if (kept && place) delivered.set(deliveryKey({ team, user: event.user }, id), { ...place, receivedAt: now() });
  };

  return {
    async fetch(request: Request) {
      const body = await request.text();
      if (!isSignedBySlack(request.headers, body, signingSecret, now())) return new Response(null, { status: 401 });
      const envelope = parseJson(body);
      if (!isRecord(envelope)) return new Response(null, { status: 400 });
      if (envelope.type === "url_verification" && typeof envelope.challenge === "string") return Response.json({ challenge: envelope.challenge });
      if (envelope.type === "event_callback") receive(envelope, /^[1-9]\d*$/.test(request.headers.get("x-slack-retry-num") ?? ""));
      if (envelope.type === "app_rate_limited") counts.add("slackRateLimited");
      return new Response(null, { status: 200 });
    },
    placeDeliveredTo(person: Person, id: string): MarkPlace | undefined {
      forgetOld();
      const entry = delivered.get(deliveryKey(person, id));
      return entry && { channel: entry.channel, ts: entry.ts, threadTs: entry.threadTs };
    },
    sweep: forgetOld,
  };
}

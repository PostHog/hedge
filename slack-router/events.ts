import type { Counts } from "./counts.ts";
import type { createRoutes } from "./routes.ts";
import { isSignedBySlack } from "./slack-signature.ts";

export const slackEvents = { bot: ["app_mention"], user: ["reaction_added"] };
const routedTypes = new Set([...slackEvents.bot, ...slackEvents.user]);
const dedupeMs = 60 * 60_000;

type EventsOptions = { signingSecret: string; now: () => number; counts: Counts; routes: ReturnType<typeof createRoutes> };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export function createSlackEvents({ signingSecret, now, counts, routes }: EventsOptions) {
  const seen = new Map<string, number>();
  const forgetOld = () => {
    for (const [id, receivedAt] of seen) {
      if (now() - receivedAt < dedupeMs) return;
      seen.delete(id);
    }
  };
  const isDuplicate = (id: string) => {
    forgetOld();
    if (seen.has(id)) return true;
    seen.set(id, now());
    return false;
  };
  const receive = (envelope: Record<string, unknown>) => {
    const { event_id: id, team_id: team, event } = envelope;
    if (typeof id !== "string" || typeof team !== "string" || !isRecord(event) || typeof event.type !== "string") return;
    if (isDuplicate(id)) return counts.add("duplicates");
    counts.received(event.type);
    if (!routedTypes.has(event.type) || typeof event.user !== "string") return;
    routes.deliver(event.user, { type: "event", id, team, event });
  };

  return {
    async fetch(request: Request) {
      const body = await request.text();
      if (!isSignedBySlack(request.headers, body, signingSecret, now())) return new Response(null, { status: 401 });
      const envelope = parseJson(body);
      if (!isRecord(envelope)) return new Response(null, { status: 400 });
      if (envelope.type === "url_verification" && typeof envelope.challenge === "string") return Response.json({ challenge: envelope.challenge });
      if (envelope.type === "event_callback" && /^[1-9]\d*$/.test(request.headers.get("x-slack-retry-num") ?? "")) counts.add("retried");
      if (envelope.type === "event_callback") receive(envelope);
      if (envelope.type === "app_rate_limited") counts.add("slackRateLimited");
      return new Response(null, { status: 200 });
    },
    sweep: forgetOld,
  };
}

import type { Counts } from "./counts.ts";
import { sendFrame, type FrameSocket, type RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;

export type Person = { team: string; user: string };
export type EventFrame = Extract<RouterToHub, { type: "event" }>;

type Outstanding = { frame: EventFrame; receivedAt: number };
type Route = { generation: number; socket?: FrameSocket; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);

export function createRoutes(now: () => number, counts: Counts) {
  const routes = new Map<string, Route>();

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = route.buffer.filter((outstanding) => now() - outstanding.receivedAt < graceMs);
    for (let expired = route.buffer.length - fresh.length; expired > 0; expired -= 1) counts.expired();
    route.buffer = fresh;
  };

  return {
    attach(person: Person, generation: number, socket: FrameSocket, greet: () => void): "attached" | "superseded" {
      const key = keyOf(person);
      const route = routes.get(key) ?? { generation, disconnectedAt: now(), buffer: [] };
      if (generation < route.generation) return "superseded";
      const previous = route.socket;
      const supersedes = generation > route.generation;
      route.generation = generation;
      route.socket = socket;
      routes.set(key, route);
      if (previous && previous !== socket) {
        if (supersedes) sendFrame(previous, { type: "superseded" });
        previous.close(supersedes ? 1000 : 4000, supersedes ? "superseded" : "replaced");
      }
      greet();
      dropExpired(route);
      for (const { frame } of route.buffer) {
        sendFrame(socket, frame);
        counts.replayed();
      }
      return "attached";
    },
    disconnect(person: Person, socket: FrameSocket) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.socket = undefined;
      route.disconnectedAt = now();
    },
    deliver(user: string, frame: EventFrame) {
      const route = routes.get(keyOf({ team: frame.team, user }));
      if (!route || !takesEvents(route)) {
        counts.dropped();
        return;
      }
      dropExpired(route);
      route.buffer.push({ frame, receivedAt: now() });
      while (route.buffer.length > bufferLimit) {
        route.buffer.shift();
        counts.dropped();
      }
      if (route.socket) sendFrame(route.socket, frame);
      counts.routed();
    },
    ack(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.buffer = route.buffer.filter(({ frame }) => frame.id !== id);
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

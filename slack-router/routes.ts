import type { Counts } from "./counts.ts";
import { sendFrame, type FrameSocket } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;

export type Delivery = { id: string; team: string; event: Record<string, unknown> };
export type Person = { team: string; user: string };

type Outstanding = Delivery & { receivedAt: number };
type Route = { generation: number; socket?: FrameSocket; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);

export function createRoutes(now: () => number, counts: Counts) {
  const routes = new Map<string, Route>();

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = route.buffer.filter((outstanding) => now() - outstanding.receivedAt < graceMs);
    for (let dropped = route.buffer.length - fresh.length; dropped > 0; dropped -= 1) counts.dropped();
    route.buffer = fresh;
  };
  const send = (socket: FrameSocket, { id, team, event }: Outstanding) => sendFrame(socket, { type: "event", id, team, event });

  return {
    activate(person: Person, generation: number, socket: FrameSocket): "active" | "superseded" {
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
      return "active";
    },
    replay(person: Person, socket: FrameSocket) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      dropExpired(route);
      for (const outstanding of route.buffer) {
        send(socket, outstanding);
        counts.replayed();
      }
    },
    disconnect(person: Person, socket: FrameSocket) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.socket = undefined;
      route.disconnectedAt = now();
    },
    deliver(person: Person, delivery: Delivery) {
      const route = routes.get(keyOf(person));
      if (!route || !takesEvents(route)) {
        counts.dropped();
        return;
      }
      dropExpired(route);
      const outstanding: Outstanding = { ...delivery, receivedAt: now() };
      route.buffer.push(outstanding);
      while (route.buffer.length > bufferLimit) {
        route.buffer.shift();
        counts.dropped();
      }
      if (route.socket) send(route.socket, outstanding);
      counts.routed();
    },
    ack(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id);
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

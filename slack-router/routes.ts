import type { Counts } from "./counts.ts";
import type { RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;

export type HubLink = { send(frame: RouterToHub): void; close(code: number, reason: string): void };
export type Delivery = { id: string; team: string; event: Record<string, unknown> };
export type Person = { team: string; user: string };

type Outstanding = Delivery & { receivedAt: number };
type Route = { generation: number; link?: HubLink; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);

export function createRoutes(now: () => number, counts: Counts) {
  const routes = new Map<string, Route>();

  const inGrace = (route: Route) => route.link !== undefined || now() - route.disconnectedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = inGrace(route) ? route.buffer.filter((outstanding) => now() - outstanding.receivedAt < graceMs) : [];
    for (let dropped = route.buffer.length - fresh.length; dropped > 0; dropped -= 1) counts.dropped();
    route.buffer = fresh;
  };
  const sendTo = (link: HubLink, { id, team, event }: Outstanding) => link.send({ type: "event", id, team, event });

  return {
    activate(person: Person, generation: number, link: HubLink): "active" | "superseded" {
      const key = keyOf(person);
      const route = routes.get(key) ?? { generation, disconnectedAt: now(), buffer: [] };
      if (generation < route.generation) return "superseded";
      const previous = route.link;
      const supersedes = generation > route.generation;
      route.generation = generation;
      route.link = link;
      routes.set(key, route);
      if (previous && previous !== link) {
        if (supersedes) previous.send({ type: "superseded" });
        previous.close(supersedes ? 1000 : 4000, supersedes ? "superseded" : "replaced");
      }
      return "active";
    },
    replay(person: Person, link: HubLink) {
      const route = routes.get(keyOf(person));
      if (route?.link !== link) return;
      dropExpired(route);
      for (const outstanding of route.buffer) {
        sendTo(link, outstanding);
        counts.replayed();
      }
    },
    disconnect(person: Person, link: HubLink) {
      const route = routes.get(keyOf(person));
      if (route?.link !== link) return;
      route.link = undefined;
      route.disconnectedAt = now();
    },
    deliver(person: Person, delivery: Delivery) {
      const route = routes.get(keyOf(person));
      if (!route || !inGrace(route)) {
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
      if (route.link) sendTo(route.link, outstanding);
      counts.routed();
    },
    ack(person: Person, link: HubLink, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.link !== link) return;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id);
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

import type { Counts } from "./counts.ts";
import { sendFrame, type FrameSocket, type RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;
export const bufferBytesLimit = 2 * 1024 * 1024;

export type Person = { team: string; user: string };
export type EventFrame = Extract<RouterToHub, { type: "event" }>;

type Outstanding = { id: string; text: string; bytes: number; receivedAt: number };
type Route = { generation: number; doubts: Set<{ generation: number }>; fences: Set<{ generation: number }>; withheld: Outstanding[]; socket?: FrameSocket; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);
export const eventKey = ({ team, user }: Person, id: string) => JSON.stringify([team, user, id]);
const bytesOf = (buffer: Outstanding[]) => buffer.reduce((sum, outstanding) => sum + outstanding.bytes, 0);

export function createRoutes(now: () => number, counts: Counts, highestStoredGeneration: number) {
  const routes = new Map<string, Route>();
  let highestGeneration = Math.max(now(), highestStoredGeneration + 1);

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const isFresh = (outstanding: Outstanding) => now() - outstanding.receivedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = route.buffer.filter(isFresh);
    counts.add("expired", route.buffer.length - fresh.length);
    route.buffer = fresh;
    route.withheld = route.withheld.filter((outstanding) => fresh.includes(outstanding));
  };

  const routeOf = (person: Person) => {
    const key = keyOf(person);
    const route = routes.get(key) ?? { generation: 0, doubts: new Set(), fences: new Set(), withheld: [], disconnectedAt: Number.NEGATIVE_INFINITY, buffer: [] };
    routes.set(key, route);
    return route;
  };

  const isFenced = (route: Route) => [...route.fences].some((fence) => route.generation < fence.generation);
  const detach = (route: Route) => {
    const previous = route.socket;
    route.socket = undefined;
    route.withheld = [];
    route.disconnectedAt = now();
    return previous;
  };

  const raise = (route: Route, generation: number) => {
    highestGeneration = Math.max(highestGeneration, generation);
    if (generation <= route.generation) return;
    route.generation = generation;
    const previous = route.socket && detach(route);
    if (!previous) return;
    sendFrame(previous, { type: "superseded" });
    previous.close(1000, "superseded");
  };

  return {
    attach(person: Person, generation: number, socket: FrameSocket, greet: () => void): "attached" | "superseded" | "doubted" {
      const route = routeOf(person);
      if (generation < route.generation) return "superseded";
      if ([...route.doubts].some((doubt) => generation < doubt.generation)) return "doubted";
      raise(route, generation);
      const previous = route.socket;
      route.socket = socket;
      route.withheld = [];
      if (previous && previous !== socket) previous.close(4000, "replaced");
      greet();
      dropExpired(route);
      for (const outstanding of route.buffer) {
        if (!isFresh(outstanding)) continue;
        if (isFenced(route)) {
          route.withheld.push(outstanding);
          continue;
        }
        socket.send(outstanding.text);
        counts.add("replayed");
      }
      return "attached";
    },
    raise(person: Person, generation: number) {
      raise(routeOf(person), generation);
    },
    fence(person: Person, generation: number) {
      const route = routeOf(person);
      const fence = { generation };
      route.fences.add(fence);
      return () => {
        if (!route.fences.delete(fence) || isFenced(route)) return;
        dropExpired(route);
        for (const outstanding of route.withheld.splice(0)) route.socket?.send(outstanding.text);
      };
    },
    isFenced: (person: Person) => isFenced(routeOf(person)),
    doubt(person: Person, generation: number) {
      const route = routeOf(person);
      if (generation <= route.generation) return () => undefined;
      const doubt = { generation };
      route.doubts.add(doubt);
      if (route.socket) detach(route)?.close(1011, "store");
      return () => void route.doubts.delete(doubt);
    },
    nextGeneration() {
      highestGeneration = Math.max(now(), highestGeneration + 1);
      return highestGeneration;
    },
    disconnect(person: Person, socket: FrameSocket) {
      const route = routes.get(keyOf(person));
      if (route?.socket === socket) detach(route);
    },
    deliver(user: string, frame: EventFrame): boolean {
      const route = routes.get(keyOf({ team: frame.team, user }));
      if (!route || !takesEvents(route)) {
        counts.add("dropped");
        return false;
      }
      dropExpired(route);
      const text = JSON.stringify(frame);
      const outstanding = { id: frame.id, text, bytes: Buffer.byteLength(text), receivedAt: now() };
      route.buffer.push(outstanding);
      while (route.buffer.length > bufferLimit || bytesOf(route.buffer) > bufferBytesLimit) {
        const evicted = route.buffer.shift();
        route.withheld = route.withheld.filter((outstanding) => outstanding !== evicted);
        counts.add("dropped");
      }
      if (route.buffer.at(-1) !== outstanding) return false;
      counts.add("routed");
      if (isFenced(route)) route.withheld.push(outstanding);
      else route.socket?.send(outstanding.text);
      return true;
    },
    isActive: (person: Person, socket: FrameSocket) => routes.get(keyOf(person))?.socket === socket,
    ack(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket || isFenced(route)) return;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id);
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

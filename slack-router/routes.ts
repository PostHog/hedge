import type { Counts } from "./counts.ts";
import type { MarkPlace } from "./store.ts";
import { sendFrame, type FrameSocket, type RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;
export const bufferBytesLimit = 2 * 1024 * 1024;

export type Person = { team: string; user: string };
export type EventFrame = Extract<RouterToHub, { type: "event" }>;
export type Delivery = { generation?: number; requireShortcuts?: true; requireForwardStarts?: true; requireAllowTargets?: true; requireChannelThreads?: true; place?: MarkPlace };
export type Capabilities = { shortcuts: boolean; forwardStarts?: boolean; allowTargets: boolean; channelThreads?: boolean };

type Outstanding = Delivery & { id: string; text: string; bytes: number; receivedAt: number };
type Route = { person: Person; generation: number; doubts: Set<{ generation: number }>; fences: Set<{ generation: number }>; socket?: FrameSocket; shortcuts: boolean; forwardStarts: boolean; allowTargets: boolean; channelThreads: boolean; disconnectedAt: number; buffer: Outstanding[] };

export const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);
export const eventKey = ({ team, user }: Person, id: string) => JSON.stringify([team, user, id]);
const bytesOf = (buffer: Outstanding[]) => buffer.reduce((sum, outstanding) => sum + outstanding.bytes, 0);

export function createRoutes(now: () => number, counts: Counts, highestStoredGeneration: number, replaced: (person: Person) => void = () => undefined) {
  const routes = new Map<string, Route>();
  let highestGeneration = Math.max(now(), highestStoredGeneration + 1);

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const isFresh = (outstanding: Outstanding) => now() - outstanding.receivedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = route.buffer.filter(isFresh);
    counts.add("expired", route.buffer.length - fresh.length);
    route.buffer = fresh;
  };

  const dropOtherPairings = (route: Route) => {
    const kept = route.buffer.filter((outstanding) => outstanding.generation === undefined || outstanding.generation === route.generation);
    counts.add("dropped", route.buffer.length - kept.length);
    route.buffer = kept;
  };
  const takes = (route: Route, outstanding: Outstanding) => (outstanding.requireShortcuts !== true || route.shortcuts) && (outstanding.requireForwardStarts !== true || route.forwardStarts) && (outstanding.requireAllowTargets !== true || route.allowTargets) && (outstanding.requireChannelThreads !== true || route.channelThreads);

  const routeOf = (person: Person) => {
    const key = keyOf(person);
    const route = routes.get(key) ?? { person: { team: person.team, user: person.user }, generation: 0, doubts: new Set(), fences: new Set(), shortcuts: false, forwardStarts: false, allowTargets: false, channelThreads: false, disconnectedAt: Number.NEGATIVE_INFINITY, buffer: [] };
    routes.set(key, route);
    return route;
  };

  const isFenced = (route: Route) => [...route.fences].some((fence) => route.generation < fence.generation);
  const detach = (route: Route) => {
    const previous = route.socket;
    route.socket = undefined;
    route.shortcuts = false;
    route.forwardStarts = false;
    route.allowTargets = false;
    route.channelThreads = false;
    route.disconnectedAt = now();
    return previous;
  };

  const raise = (route: Route, generation: number) => {
    highestGeneration = Math.max(highestGeneration, generation);
    if (generation <= route.generation) return;
    route.generation = generation;
    dropOtherPairings(route);
    const previous = route.socket && detach(route);
    if (!previous) return;
    sendFrame(previous, { type: "superseded" });
    previous.close(1000, "superseded");
  };

  return {
    attach(person: Person, generation: number, socket: FrameSocket, greet: () => void, capabilities: Capabilities = { shortcuts: false, allowTargets: false, channelThreads: false }): "attached" | "superseded" | "doubted" {
      const route = routeOf(person);
      if (generation < route.generation) return "superseded";
      if ([...route.doubts, ...route.fences].some((newer) => generation < newer.generation)) return "doubted";
      raise(route, generation);
      const previous = route.socket;
      route.socket = socket;
      route.shortcuts = capabilities.shortcuts;
      route.forwardStarts = capabilities.forwardStarts === true;
      route.allowTargets = capabilities.allowTargets;
      route.channelThreads = capabilities.channelThreads === true;
      if (previous && previous !== socket) {
        previous.close(4000, "replaced");
        replaced(person);
      }
      greet();
      dropExpired(route);
      dropOtherPairings(route);
      if (isFenced(route)) return "attached";
      for (const outstanding of route.buffer) {
        if (!isFresh(outstanding) || !takes(route, outstanding)) continue;
        socket.send(outstanding.text);
        counts.add("replayed");
      }
      return "attached";
    },
    raise(person: Person, generation: number) {
      raise(routeOf(person), generation);
    },
    revokeBelow(person: Person, minGeneration: number) {
      const route = routes.get(keyOf(person));
      if (route && route.generation < minGeneration) raise(route, minGeneration);
    },
    fence(person: Person, generation: number) {
      const route = routeOf(person);
      const fence = { generation };
      route.fences.add(fence);
      return () => void route.fences.delete(fence);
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
    generationOf: (person: Person) => routes.get(keyOf(person))?.generation,
    deliver(user: string, frame: EventFrame, delivery: Delivery = {}): boolean {
      const route = routes.get(keyOf({ team: frame.team, user }));
      if (!route || !takesEvents(route) || (delivery.generation !== undefined && delivery.generation !== route.generation)) {
        counts.add("dropped");
        return false;
      }
      dropExpired(route);
      const text = JSON.stringify(frame);
      const outstanding: Outstanding = { ...delivery, id: frame.id, text, bytes: Buffer.byteLength(text), receivedAt: now() };
      route.buffer.push(outstanding);
      while (route.buffer.length > bufferLimit || bytesOf(route.buffer) > bufferBytesLimit) {
        route.buffer.shift();
        counts.add("dropped");
      }
      if (route.buffer.at(-1) !== outstanding) return false;
      counts.add("routed");
      if (!isFenced(route) && takes(route, outstanding)) route.socket?.send(outstanding.text);
      return true;
    },
    isActive: (person: Person, socket: FrameSocket) => routes.get(keyOf(person))?.socket === socket,
    isConnected: (person: Person) => routes.get(keyOf(person))?.socket !== undefined,
    connected: () => [...routes.values()].filter((route) => route.socket !== undefined).map((route) => route.person),
    placeOf(person: Person, id: string, generation?: number): MarkPlace | undefined {
      const route = routes.get(keyOf(person));
      const found = route?.buffer.find((outstanding) => outstanding.id === id && isFresh(outstanding));
      if (!found?.place || (found.generation !== undefined && found.generation !== generation)) return undefined;
      return found.place;
    },
    takesEventsFor(person: Person) {
      const route = routes.get(keyOf(person));
      return route !== undefined && takesEvents(route);
    },
    ack(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket || isFenced(route)) return;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id || !takes(route, outstanding));
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

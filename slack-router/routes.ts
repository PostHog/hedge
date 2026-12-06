import type { Counts } from "./counts.ts";
import { sendFrame, type FrameSocket, type RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;
export const bufferBytesLimit = 2 * 1024 * 1024;

export type Person = { team: string; user: string };
export type EventFrame = Extract<RouterToHub, { type: "event" }>;

type Outstanding = { id: string; text: string; bytes: number; receivedAt: number };
type Route = { generation: number; socket?: FrameSocket; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);
const bytesOf = (buffer: Outstanding[]) => buffer.reduce((sum, outstanding) => sum + outstanding.bytes, 0);

export function createRoutes(now: () => number, counts: Counts) {
  const routes = new Map<string, Route>();
  let highestGeneration = 0;

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const isFresh = (outstanding: Outstanding) => now() - outstanding.receivedAt < graceMs;
  const dropExpired = (route: Route) => {
    const fresh = route.buffer.filter(isFresh);
    counts.add("expired", route.buffer.length - fresh.length);
    route.buffer = fresh;
  };

  return {
    attach(person: Person, generation: number, socket: FrameSocket, greet: () => void): "attached" | "superseded" {
      const key = keyOf(person);
      const route = routes.get(key) ?? { generation, disconnectedAt: now(), buffer: [] };
      if (generation < route.generation) return "superseded";
      highestGeneration = Math.max(highestGeneration, generation);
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
      for (const outstanding of route.buffer) {
        if (!isFresh(outstanding)) continue;
        socket.send(outstanding.text);
        counts.add("replayed");
      }
      return "attached";
    },
    nextGeneration() {
      highestGeneration = Math.max(now(), highestGeneration + 1);
      return highestGeneration;
    },
    disconnect(person: Person, socket: FrameSocket) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.socket = undefined;
      route.disconnectedAt = now();
    },
    deliver(user: string, frame: EventFrame) {
      const route = routes.get(keyOf({ team: frame.team, user }));
      if (!route || !takesEvents(route)) return counts.add("dropped");
      dropExpired(route);
      const text = JSON.stringify(frame);
      const outstanding = { id: frame.id, text, bytes: Buffer.byteLength(text), receivedAt: now() };
      route.buffer.push(outstanding);
      while (route.buffer.length > bufferLimit || bytesOf(route.buffer) > bufferBytesLimit) {
        route.buffer.shift();
        counts.add("dropped");
      }
      if (route.buffer.at(-1) !== outstanding) return;
      counts.add("routed");
      route.socket?.send(outstanding.text);
    },
    ack(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id);
    },
    claim(person: Person, socket: FrameSocket, id: string) {
      const route = routes.get(keyOf(person));
      if (route?.socket !== socket) return false;
      route.buffer = route.buffer.filter((outstanding) => outstanding.id !== id);
      return true;
    },
    sweep() {
      for (const route of routes.values()) dropExpired(route);
    },
  };
}

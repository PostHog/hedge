import { sendFrame, type FrameSocket, type RouterToHub } from "./wire.ts";

export const graceMs = 10 * 60_000;
export const bufferLimit = 200;
export const bufferBytesLimit = 2 * 1024 * 1024;

export type Person = { team: string; user: string };
export type EventFrame = Extract<RouterToHub, { type: "event" }>;

type Outstanding = { frame: EventFrame; bytes: number; receivedAt: number };
type Route = { generation: number; socket?: FrameSocket; disconnectedAt: number; buffer: Outstanding[] };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);
const bytesOf = (buffer: Outstanding[]) => buffer.reduce((sum, outstanding) => sum + outstanding.bytes, 0);

export function createRoutes(now: () => number) {
  const routes = new Map<string, Route>();

  const takesEvents = (route: Route) => route.socket !== undefined || now() - route.disconnectedAt < graceMs;
  const isFresh = (outstanding: Outstanding) => now() - outstanding.receivedAt < graceMs;
  const dropExpired = (route: Route) => {
    route.buffer = route.buffer.filter(isFresh);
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
      for (const outstanding of route.buffer) {
        if (!isFresh(outstanding)) continue;
        if (sendFrame(socket, outstanding.frame) === "dropped") break;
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
      if (!route || !takesEvents(route)) return;
      dropExpired(route);
      route.buffer.push({ frame, bytes: Buffer.byteLength(JSON.stringify(frame)), receivedAt: now() });
      while (route.buffer.length > bufferLimit || bytesOf(route.buffer) > bufferBytesLimit) route.buffer.shift();
      if (route.socket && route.buffer.at(-1)?.frame === frame) sendFrame(route.socket, frame);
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

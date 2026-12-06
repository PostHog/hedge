import { describe, expect, test } from "bun:test";
import { createCounts } from "./counts.ts";
import { createRoutes, graceMs, type EventFrame } from "./routes.ts";

const person = { team: "T0000000001", user: "U0000000001" };
const frame = (id: string): EventFrame => ({ type: "event", id, team: person.team, event: { type: "app_mention", user: person.user } });

describe("replay", () => {
  test("an event that reaches ten minutes while the replay runs is never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now, createCounts(now, () => {}), 0);
    routes.attach(person, 1, { send: () => 1, close: () => {} }, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    routes.deliver(person.user, frame("Ev000000002"));
    time += graceMs - 1;
    const sent: string[] = [];
    const slowSocket = { send: (data: string) => { sent.push(JSON.parse(data).id); time += 1; return 1; }, close: () => {} };
    routes.attach(person, 1, slowSocket, () => {});
    expect(sent).toEqual(["Ev000000001"]);
  });

  test("an event that arrives while a fence holds the route waits in the buffer, also through an attach during the fence, and goes out with the next attach after it", () => {
    const now = () => Date.parse("2026-12-05T10:00:00Z");
    const routes = createRoutes(now, createCounts(now, () => {}), 0);
    const recording = (sent: string[]) => ({ send: (data: string) => (sent.push(JSON.parse(data).id), 1), close: () => {} });
    const fenced: string[] = [];
    routes.attach(person, 1, recording(fenced), () => {});
    const lift = routes.fence(person, 2);
    routes.deliver(person.user, frame("Ev000000001"));
    const duringFence: string[] = [];
    routes.attach(person, 1, recording(duringFence), () => {});
    lift();
    const next: string[] = [];
    routes.attach(person, 1, recording(next), () => {});
    expect(fenced).toEqual([]);
    expect(duringFence).toEqual([]);
    expect(next).toEqual(["Ev000000001"]);
  });
});

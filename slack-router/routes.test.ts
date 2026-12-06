import { describe, expect, test } from "bun:test";
import { createCounts } from "./counts.ts";
import { createRoutes, graceMs, type EventFrame } from "./routes.ts";

const person = { team: "T0000000001", user: "U0000000001" };
const frame = (id: string): EventFrame => ({ type: "event", id, team: person.team, event: { type: "app_mention", user: person.user } });

describe("replay", () => {
  test("an event that reaches ten minutes while the replay runs is never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now, createCounts(now, () => {}));
    routes.attach(person, 1, { send: () => 1, close: () => {} }, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    routes.deliver(person.user, frame("Ev000000002"));
    time += graceMs - 1;
    const sent: string[] = [];
    const slowSocket = { send: (data: string) => { sent.push(JSON.parse(data).id); time += 1; return 1; }, close: () => {} };
    routes.attach(person, 1, slowSocket, () => {});
    expect(sent).toEqual(["Ev000000001"]);
  });
});

describe("claims", () => {
  test("a claim from a socket the route replaced is refused and leaves the event for the socket that holds the route", () => {
    const now = () => Date.parse("2026-12-05T10:00:00Z");
    const routes = createRoutes(now, createCounts(now, () => {}));
    const replaced = { send: () => 1, close: () => {} };
    const current = { send: () => 1, close: () => {} };
    routes.attach(person, 1, replaced, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    routes.attach(person, 1, current, () => {});
    expect(routes.claim(person, replaced, "Ev000000001")).toBe(false);
    expect(routes.claim(person, current, "Ev000000001")).toBe(true);
    const replayed: string[] = [];
    routes.attach(person, 1, { send: (data: string) => (replayed.push(JSON.parse(data).id), 1), close: () => {} }, () => {});
    expect(replayed).toEqual([]);
  });
});

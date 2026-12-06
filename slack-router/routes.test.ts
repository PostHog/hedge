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
});

describe("claims", () => {
  test("a claim from a socket the route replaced is refused and the event stays for replay, and a claim from the socket that holds the route ends its replay", () => {
    const now = () => Date.parse("2026-12-05T10:00:00Z");
    const routes = createRoutes(now, createCounts(now, () => {}), 0);
    const replaying = () => {
      const ids: string[] = [];
      return { ids, socket: { send: (data: string) => (ids.push(JSON.parse(data).id), 1), close: () => {} } };
    };
    const replaced = { send: () => 1, close: () => {} };
    routes.attach(person, 1, replaced, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    const current = replaying();
    routes.attach(person, 1, current.socket, () => {});
    expect(routes.ack(person, replaced, "Ev000000001")).toBe(false);
    const next = replaying();
    routes.attach(person, 1, next.socket, () => {});
    expect([current.ids, next.ids]).toEqual([["Ev000000001"], ["Ev000000001"]]);
    expect(routes.ack(person, next.socket, "Ev000000001")).toBe(true);
    const after = replaying();
    routes.attach(person, 1, after.socket, () => {});
    expect(after.ids).toEqual([]);
  });
});

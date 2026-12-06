import { describe, expect, test } from "bun:test";
import { createCounts } from "./counts.ts";
import { bufferLimit, createRoutes, graceMs, type EventFrame } from "./routes.ts";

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

  test("an event held behind a fence that reaches ten minutes before the fence lifts is never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now, createCounts(now, () => {}), 0);
    routes.attach(person, 1, { send: () => 1, close: () => {} }, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    time += graceMs - 1;
    const lift = routes.fence(person, 2);
    const sent: string[] = [];
    routes.attach(person, 1, { send: (data: string) => (sent.push(JSON.parse(data).id), 1), close: () => {} }, () => {});
    routes.deliver(person.user, frame("Ev000000002"));
    time += 2;
    lift();
    expect(sent).toEqual(["Ev000000002"]);
  });

  test("an event that leaves the full buffer while a fence holds it is never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now, createCounts(now, () => {}), 0);
    const sent: string[] = [];
    routes.attach(person, 1, { send: (data: string) => (sent.push(JSON.parse(data).id), 1), close: () => {} }, () => {});
    const lift = routes.fence(person, 2);
    for (let index = 0; index <= bufferLimit; index += 1) routes.deliver(person.user, frame(`Ev${String(index).padStart(9, "0")}`));
    lift();
    expect(sent).toHaveLength(bufferLimit);
    expect(sent[0]).toBe("Ev000000001");
  });
});

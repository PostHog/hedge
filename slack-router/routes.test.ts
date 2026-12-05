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


  test("no replayed frame leaves at or past its ten minutes, however long its frame takes to serialize", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    let slowToSerialize = false;
    const routes = createRoutes(() => time, createCounts(() => time, () => {}));
    routes.attach(person, 1, { send: () => 1, close: () => {} }, () => {});
    const receivedAt = new Map<string, number>();
    const event = {
      type: "app_mention",
      user: person.user,
      get text() {
        if (slowToSerialize) time += 1;
        return "hello";
      },
    };
    receivedAt.set("Ev000000001", time);
    routes.deliver(person.user, { type: "event", id: "Ev000000001", team: person.team, event });
    time += graceMs - 1_000;
    receivedAt.set("Ev000000002", time);
    routes.deliver(person.user, frame("Ev000000002"));
    time += 999;
    slowToSerialize = true;
    const sent: { id: string; at: number }[] = [];
    routes.attach(person, 1, { send: (data: string) => sent.push({ id: JSON.parse(data).id, at: time }), close: () => {} }, () => {});
    expect(sent.map(({ id }) => id)).toContain("Ev000000002");
    expect(sent.filter(({ id, at }) => at - (receivedAt.get(id) ?? 0) >= graceMs)).toEqual([]);
  });
});

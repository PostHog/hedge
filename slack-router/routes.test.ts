import { describe, expect, test } from "bun:test";
import { createRoutes, graceMs, type EventFrame } from "./routes.ts";

const person = { team: "T0000000001", user: "U0000000001" };
const frame = (id: string): EventFrame => ({ type: "event", id, team: person.team, event: { type: "app_mention", user: person.user } });

describe("delivery paced by the socket's drain", () => {
  test("events that reach ten minutes while the socket drains are never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now);
    const sent: string[] = [];
    const socket = { send: (data: string) => (sent.push(JSON.parse(data).id) === 1 ? -1 : 1), close: () => {} };
    routes.attach(person, 1, socket, () => {});
    for (const id of ["Ev000000001", "Ev000000002", "Ev000000003"]) routes.deliver(person.user, frame(id));
    time += graceMs;
    routes.drained(person, socket);
    expect(sent).toEqual(["Ev000000001"]);
  });

  test("an event that reaches ten minutes during a paced send is never sent", () => {
    let time = Date.parse("2026-12-05T10:00:00Z");
    const now = () => time;
    const routes = createRoutes(now);
    const sent: string[] = [];
    const socket = { send: (data: string) => { sent.push(JSON.parse(data).id); return sent.length === 1 ? -1 : 1; }, close: () => {} };
    routes.attach(person, 1, socket, () => {});
    routes.deliver(person.user, frame("Ev000000001"));
    routes.deliver(person.user, frame("Ev000000002"));
    time += graceMs - 1;
    routes.deliver(person.user, frame("Ev000000003"));
    const slowSocket = { send: (data: string) => { sent.push(JSON.parse(data).id); time += 1; return 1; }, close: () => {} };
    routes.attach(person, 1, slowSocket, () => {});
    expect(sent).toEqual(["Ev000000001", "Ev000000001", "Ev000000003"]);
  });
});

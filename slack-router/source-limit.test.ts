import { afterEach, describe, expect, test } from "bun:test";
import { defaultLimitPerMinute } from "./source-limit.ts";
import { reactionAdded } from "./fake-slack.ts";
import { connectPairedHub, startTestRouter } from "./test-hub.ts";

const started: Awaited<ReturnType<typeof startTestRouter>>[] = [];
const router = async (settings?: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter({ limitPerMinute: defaultLimitPerMinute, ...settings });
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const minute = 60_000;
const hub = (one: Awaited<ReturnType<typeof router>>, headers: Record<string, string> = {}) => fetch(new URL("/hub", one.router.url), { headers });
const callback = (one: Awaited<ReturnType<typeof router>>, headers: Record<string, string> = {}) => fetch(new URL("/slack/oauth/callback?code=any&state=unknown", one.router.url), { headers });
const statuses = async (count: number, send: () => Promise<Response>) => {
  const seen: number[] = [];
  for (let index = 0; index < count; index += 1) seen.push((await send()).status);
  return seen;
};

describe("the limit per source", () => {
  test("a source that opens /hub more than 60 times a minute gets 429 until the next minute", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    expect(new Set(await statuses(60, () => hub(one, from)))).toEqual(new Set([404]));
    const limited = await hub(one, from);
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "60"]);
    expect((await hub(one, { "x-forwarded-for": "203.0.113.8" })).status).toBe(404);
    one.clock.advance(minute);
    expect((await hub(one, from)).status).toBe(404);
  });

  test("a source that opens the sign-in callback more than 20 times a minute gets 429", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    expect(new Set(await statuses(20, () => callback(one, from)))).toEqual(new Set([400]));
    expect((await callback(one, from)).status).toBe(429);
    expect(new Set(await statuses(60, () => hub(one, from)))).toEqual(new Set([404]));
  });

  test("the last entry of the header is the source, so a caller cannot pick its own by adding entries", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    await statuses(60, () => hub(one, { "x-forwarded-for": `198.51.100.${Math.floor(Math.random() * 250)}, 203.0.113.7` }));
    expect((await hub(one, { "x-forwarded-for": "198.51.100.1, 203.0.113.7" })).status).toBe(429);
  });

  test("without a header setting the source is the connection's address, whatever the request claims", async () => {
    const one = await router();
    let next = 0;
    await statuses(60, () => hub(one, { "x-forwarded-for": `198.51.100.${(next += 1)}` }));
    expect((await hub(one, { "x-forwarded-for": "198.51.100.200" })).status).toBe(429);
  });

  test("Slack's events have no limit per source, and each one reaches its hub", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    const { hub: paired } = await connectPairedHub(one, { team: one.team, user: "U0000000001" });
    const sent: string[] = [];
    const post = () => {
      const event = reactionAdded(one.team, "U0000000001");
      sent.push(event.event_id);
      return one.slack.send(event, from);
    };
    expect(new Set(await statuses(61, post))).toEqual(new Set([200]));
    const received: string[] = [];
    for (const _ of sent) received.push((await paired.nextOf("event")).id);
    expect(received).toEqual(sent);
    paired.close();
  });

  test("a clock that steps back into an exhausted minute keeps it exhausted", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for", start: Date.parse("2026-12-05T10:01:00Z") });
    const from = { "x-forwarded-for": "203.0.113.7" };
    await statuses(60, () => hub(one, from));
    one.clock.time -= 30_000;
    expect((await hub(one, from)).status).toBe(429);
  });

  test("a clock corrected back by minutes frees an exhausted source after one more minute", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    await statuses(60, () => hub(one, from));
    one.clock.time -= 5 * minute;
    expect((await hub(one, from)).status).toBe(429);
    one.clock.advance(minute);
    expect((await hub(one, from)).status).toBe(404);
  });

  test("a wall clock stepped forward frees no exhausted source before a minute has passed", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    await statuses(60, () => hub(one, from));
    one.clock.time += 5 * minute;
    expect((await hub(one, from)).status).toBe(429);
  });

  test("a wall clock stepped back and then restored frees no exhausted source before a minute has passed", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    await statuses(60, () => hub(one, from));
    one.clock.time -= minute;
    expect((await hub(one, from)).status).toBe(429);
    one.clock.time += minute;
    expect((await hub(one, from)).status).toBe(429);
  });

  test("past its table of sources, the router counts every new source against one shared limit", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for", limitPerMinute: { hub: 3, callback: 3, sources: 2 } });
    const from = (address: string) => ({ "x-forwarded-for": address });
    expect([(await hub(one, from("203.0.113.1"))).status, (await hub(one, from("203.0.113.2"))).status]).toEqual([404, 404]);
    let next = 0;
    expect(await statuses(3, () => hub(one, from(`198.51.100.${(next += 1)}`)))).toEqual([404, 404, 404]);
    expect((await hub(one, from("198.51.100.251"))).status).toBe(429);
    expect((await hub(one, from("203.0.113.1"))).status).toBe(404);
    expect((await callback(one, from("198.51.100.252"))).status).toBe(400);
    one.clock.advance(minute);
    await hub(one, from("203.0.113.1"));
    await hub(one, from("203.0.113.2"));
    expect((await hub(one, from("198.51.100.251"))).status).toBe(404);
  });

  test("past its table of sources, a source in the table keeps its own count on every path", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for", limitPerMinute: { hub: 3, callback: 3, sources: 2 } });
    const from = (address: string) => ({ "x-forwarded-for": address });
    await hub(one, from("203.0.113.1"));
    await hub(one, from("203.0.113.2"));
    let next = 0;
    expect(await statuses(4, () => callback(one, from(`198.51.100.${(next += 1)}`)))).toEqual([400, 400, 400, 429]);
    expect(await statuses(3, () => callback(one, from("203.0.113.1")))).toEqual([400, 400, 400]);
  });

  test("an IPv6 source is its /64 in any written form, and an IPv4-mapped address is its IPv4 address", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for", limitPerMinute: { hub: 3, callback: 3, sources: 10_000 } });
    const from = (address: string) => ({ "x-forwarded-for": address });
    const statusesFrom = async (addresses: string[]) => {
      const seen: number[] = [];
      for (const address of addresses) seen.push((await hub(one, from(address))).status);
      return seen;
    };
    expect(await statusesFrom(["2001:db8:0:1::1", "2001:db8:0:1:ffff::2", "2001:0DB8:0000:0001:0:0:0:3", "2001:db8:0:1:abcd::4"])).toEqual([404, 404, 404, 429]);
    expect(await statusesFrom(["2001:db8:0:2::1"])).toEqual([404]);
    expect(await statusesFrom(["203.0.113.1", "::ffff:203.0.113.1", "203.0.113.1", "::FFFF:203.0.113.1"])).toEqual([404, 404, 404, 429]);
    expect(await statusesFrom(["203.0.113.2"])).toEqual([404]);
    expect(await statusesFrom(["::ffff:cb00:7102", "0:0:0:0:0:ffff:cb00:7102", "::ffff:cb00:7103", "203.0.113.2"])).toEqual([404, 404, 404, 429]);
    expect(await statusesFrom(["fe80::1%eth0", "fe80::2%eth1", "fe80:0:0:0::3", "fe80::4%eth0"])).toEqual([404, 404, 404, 429]);
    expect(await statusesFrom(["fe90::1%lo_test", "fe90::2", "fe90::3%lo_test", "fe90::4"])).toEqual([404, 404, 404, 429]);
    expect(await statusesFrom(["fe80::5%", "fe80::6%a%b", "fe80::7% x", "fe90::5%"])).toEqual([404, 404, 404, 429]);
  });

  test("the hourly counts name the refused requests, never their source", async () => {
    const one = await router({ clientAddressHeader: "x-forwarded-for" });
    const from = { "x-forwarded-for": "203.0.113.7" };
    await statuses(62, () => hub(one, from));
    one.clock.advance(60 * minute);
    expect(JSON.parse(one.logs[0] ?? "{}")).toMatchObject({ sourceLimited: 2 });
    expect(one.logs.join("\n")).not.toContain("203.0.113");
  });
});

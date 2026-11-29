import { describe, expect, test } from "bun:test";
import type { LedgerEvent, ModeGrant, Tier } from "./decision-ledger.ts";
import { authorize, decodeReads, readsOf, type Action, type HoldName, type Reads } from "./authorization.ts";
import { modeQuestion } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";

const at = "2026-11-27T08:00:00.000Z";
const grant = (mode: ModeGrant["mode"], target = "conductor", thread = target): ModeGrant => ({ type: "mode", mode, for: target, words: `2026-11-27 "mode ${mode}"`, thread, message: `m-${mode}`, machine: "box", at });
const card = (mode: ModeGrant["mode"], target = "conductor", thread = target): ThreadWord => ({ thread, id: `m-${mode}`, text: `mode ${mode}`, answered: modeQuestion(target), at, source: "question" });
const chain = { threads: ["lane", "conductor"], complete: true };
const settings = (values: Record<string, unknown>) => JSON.stringify(values);
const applied = (values: Record<string, unknown>, session?: Record<string, unknown>) => ({ applied: settings(values), current: true, ...session ? { session: settings(session) } : {} });
const reads = (changes: Partial<Reads> = {}): Reads => ({ events: [], lineage: chain, answers: {}, settings: applied({ "pull-requests.mode": "auto" }), ...changes });
const merge: Action = { kind: "merge", repository: "own/tools" };
const decide = (tier: Tier, decisionClass: "review" | "design" | "proof-gap" = "design", kinds?: string[]): Action => ({ kind: "decide", class: decisionClass, prs: [{ repository: "own/tools", tier }], ...kinds ? { kinds } : {} });
const holdsOf = (given: Reads, action: Action = merge) => authorize(given, action).holds.map((hold) => hold.name);
const heardFull = { events: [grant("full")] as LedgerEvent[], answers: { conductor: [card("full")] } };

describe("one check answers what a thread may do", () => {
  test("a full grant the user chose on the card lets the lane merge, inherited from the thread that started it", () => {
    const answer = authorize(reads(heardFull), merge);
    expect(answer).toEqual({ mode: "full", from: "inherited from thread conductor, granted 2026-11-27 in thread conductor", holds: [], alone: true });
  });

  test("auto and supervised merge only on the user's merge word", () => {
    expect(holdsOf(reads())).toEqual(["merge word"]);
    expect(holdsOf(reads({ events: [grant("supervised", "lane")] }))).toEqual(["merge word"]);
  });

  test("a source the check cannot read is a hold by name for every action, never an allow", () => {
    const full = { events: [grant("full")] as LedgerEvent[] };
    const cases: [Partial<Reads>, HoldName][] = [
      [{ events: null }, "ledger"],
      [{ ...full, answers: { conductor: null } }, "card"],
      [{ ...full, answers: {} }, "card"],
      [{ lineage: { threads: ["lane"], complete: false }, settings: applied({ "pull-requests.mode": "full" }) }, "lineage"],
      [{ settings: { applied: "{", current: true } }, "settings"],
      [{ settings: { applied: null, current: false } }, "settings"],
      [{ settings: { ...applied({ "pull-requests.mode": "full" }), current: false } }, "settings"],
      [{ settings: applied({ "pull-requests.mode": "full" }, { "pull-requests.mode": 7 }) }, "settings"],
    ];
    for (const [given, hold] of cases) {
      for (const action of [merge, decide("non-critical"), decide("non-critical", "review")]) {
        const answer = authorize(reads(given), action);
        expect(answer.holds.map((one) => one.name)).toContain(hold);
        expect(answer.alone).toBe(false);
      }
    }
  });

  test("a card that answers another grant lowers the mode, and names it only beside a hold of the action", () => {
    const unheard = reads({ events: [grant("full")], answers: { conductor: [card("auto")] } });
    expect(authorize(unheard, merge)).toEqual(expect.objectContaining({ mode: "auto", holds: [expect.objectContaining({ name: "unheard" }), expect.objectContaining({ name: "merge word" })] }));
    expect(authorize(unheard, decide("non-critical", "review"))).toEqual(expect.objectContaining({ mode: "auto", holds: [], alone: true }));
  });

  test("a card asked outside the thread's lineage grants nothing", () => {
    expect(authorize(reads({ events: [grant("full", "lane", "elsewhere")], answers: { elsewhere: [card("full", "lane", "elsewhere")] } }), merge).mode).toBe("auto");
  });

  test("a session that started with a stricter default holds a full default at auto, never lower than that session's own", () => {
    const fullDefault = { "pull-requests.repoModes": "own/tools=full" };
    expect(authorize(reads({ settings: applied(fullDefault, { "pull-requests.mode": "auto" }) }), merge).mode).toBe("auto");
    expect(authorize(reads({ settings: applied(fullDefault, { "pull-requests.mode": "supervised" }) }), merge).mode).toBe("supervised");
    expect(authorize(reads({ settings: applied(fullDefault, fullDefault) }), merge).mode).toBe("full");
  });

  test("a decision holds by the mode and the PR's tier, and supervised never decides alone", () => {
    const full = reads(heardFull);
    expect(holdsOf(full, decide("non-critical"))).toEqual([]);
    expect(holdsOf(full, decide("ungraded", "review"))).toEqual(["ungraded"]);
    expect(holdsOf(full, decide("critical", "proof-gap", ["panel"]))).toEqual([]);
    const supervised = reads({ settings: applied({}) });
    expect(holdsOf(supervised, decide("non-critical", "proof-gap", ["panel"]))).toEqual(["panel"]);
    expect(authorize(supervised, decide("non-critical", "review"))).toEqual(expect.objectContaining({ holds: [], alone: false }));
    expect(holdsOf(reads({ events: null }), decide("critical"))).toEqual(["ledger", "critical"]);
  });

  test("a decision over several PRs takes the strictest mode across their repositories", () => {
    const mixed = reads({ settings: applied({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/strict=supervised" }) });
    const across: Action = { kind: "decide", class: "proof-gap", kinds: ["prod-shape"], prs: [{ repository: "own/tools", tier: "critical", name: "own/tools#1" }, { repository: "own/strict", tier: "non-critical", name: "own/strict#2" }] };
    expect(authorize(mixed, across)).toEqual(expect.objectContaining({ mode: "supervised", alone: false, holds: [expect.objectContaining({ name: "critical", target: "own/tools#1" })] }));
    expect(authorize(mixed, { ...across, prs: [across.prs[0]!] })).toEqual(expect.objectContaining({ mode: "auto", holds: [], alone: true }));
  });

  test("reads that are absent or malformed hold every action, whatever the settings say", () => {
    const env = (authority?: unknown) => ({ HEDGE_SETTINGS: JSON.stringify({ "pull-requests.mode": "full", ...authority === undefined ? {} : { "pull-requests.authority": authority } }) });
    expect(authorize(readsOf(env()), merge)).toEqual(expect.objectContaining({ mode: "supervised", alone: false, holds: [expect.objectContaining({ name: "reads" })] }));
    for (const malformed of [null, [], { ...reads(), settings: ["{}"] }, { ...reads(), lineage: { threads: "lane", complete: true } }, { ...reads(), events: [{ type: "mode", mode: "boss" }] }, { ...reads(), answers: { lane: [{ id: 1 }] } }]) {
      expect(decodeReads(malformed)).toEqual({ unread: expect.stringContaining("malformed") });
      expect(authorize(readsOf(env(malformed)), decide("non-critical", "review")).holds.map((hold) => hold.name)).toEqual(["reads"]);
    }
    expect(decodeReads(JSON.parse(JSON.stringify(reads(heardFull))))).toEqual(reads(heardFull));
  });
});

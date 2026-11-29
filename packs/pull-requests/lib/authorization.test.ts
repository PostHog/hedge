import { describe, expect, test } from "bun:test";
import type { ModeGrant, Tier } from "./decision-ledger.ts";
import { alone, authorize, decodeReads, readsOf, type Action, type HoldName, type Reads } from "./authorization.ts";
import { modeQuestion } from "./mode.ts";
import { askGap } from "./proof.ts";
import { autonomyOf } from "./proof-autonomy.ts";
import { mergeWaits } from "./decision-report.ts";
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
const heardFull = { events: [grant("full")] as ModeGrant[], answers: { conductor: [card("full")] } };

describe("one check answers what a thread may do", () => {
  test("a full grant the user chose on the card lets the lane merge, inherited from the thread that started it", () => {
    const answer = authorize(reads(heardFull), merge);
    expect(answer).toEqual({ mode: "full", from: "inherited from thread conductor, granted 2026-11-27 in thread conductor", holds: [], granted: true });
  });

  test("auto and supervised merge only on the user's merge word", () => {
    expect(holdsOf(reads())).toEqual(["merge word"]);
    expect(holdsOf(reads({ events: [grant("supervised", "lane")] }))).toEqual(["merge word"]);
  });

  test("a source the check cannot read is a hold by name for every action, never an allow", () => {
    const full = { events: [grant("full")] as ModeGrant[] };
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
        expect(alone(answer)).toBe(false);
      }
    }
  });

  test("a card that answers another grant lowers the mode and says why, without a hold of its own", () => {
    const unheard = reads({ events: [grant("full")], answers: { conductor: [card("auto")] } });
    expect(authorize(unheard, merge)).toEqual(expect.objectContaining({ mode: "auto", from: expect.stringContaining("holds no card answer that matches it"), holds: [expect.objectContaining({ name: "merge word" })] }));
    expect(authorize(unheard, decide("non-critical", "review"))).toEqual(expect.objectContaining({ mode: "auto", holds: [] }));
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
    expect(holdsOf(reads({ events: null }), decide("critical"))).toEqual(["ledger", "critical", "supervised"]);
  });

  test("the council takes a critical design or scope call only under the user's heard full grant, and any other --council is a named hold", () => {
    const council = (tier: Tier, decisionClass: "review" | "design" | "proof-gap" = "design"): Action => ({ ...decide(tier, decisionClass), council: true } as Action);
    const full = reads(heardFull);
    expect(holdsOf(full, decide("critical"))).toEqual(["council"]);
    expect(authorize(full, council("critical"))).toEqual(expect.objectContaining({ holds: [], granted: true }));
    expect(holdsOf(full, council("critical", "review"))).toEqual(["council use"]);
    expect(holdsOf(full, council("non-critical"))).toEqual(["council use"]);
    const fullDefault = reads({ settings: applied({ "pull-requests.mode": "full" }) });
    expect(authorize(fullDefault, council("critical"))).toEqual(expect.objectContaining({ mode: "full", granted: false, holds: [expect.objectContaining({ name: "council use" }), expect.objectContaining({ name: "critical" })] }));
    expect(holdsOf(reads({ events: [grant("full")], answers: { conductor: [card("auto")] } }), council("critical"))).toEqual(["council use", "critical"]);
    expect(holdsOf(reads({ events: [grant("auto")], answers: { conductor: [card("auto")] } }), council("critical"))).toEqual(["council use", "critical"]);
    expect(holdsOf(reads({ ...heardFull, answers: { conductor: null } }), council("critical"))).toEqual(["card", "council use", "critical"]);
  });

  test("a decision over several PRs takes the strictest mode across their repositories", () => {
    const mixed = reads({ settings: applied({ "pull-requests.mode": "auto", "pull-requests.repoModes": "own/strict=supervised" }) });
    const across: Action = { kind: "decide", class: "proof-gap", kinds: ["prod-shape"], prs: [{ repository: "own/tools", tier: "critical", name: "own/tools#1" }, { repository: "own/strict", tier: "non-critical", name: "own/strict#2" }] };
    expect(authorize(mixed, across)).toEqual(expect.objectContaining({ mode: "supervised", holds: [expect.objectContaining({ name: "critical", target: "own/tools#1" }), expect.objectContaining({ name: "supervised" })] }));
    expect(authorize(mixed, { ...across, prs: [across.prs[0]!] })).toEqual(expect.objectContaining({ mode: "auto", holds: [] }));
  });

  test("reads that are absent or malformed hold every action, whatever the settings say", () => {
    const env = (authority?: unknown) => ({ HEDGE_SETTINGS: JSON.stringify({ "pull-requests.mode": "full", ...authority === undefined ? {} : { "pull-requests.authority": authority } }) });
    expect(authorize(readsOf(env()), merge)).toEqual(expect.objectContaining({ mode: "supervised", holds: [expect.objectContaining({ name: "reads" })] }));
    for (const malformed of [null, [], { ...reads(), settings: ["{}"] }, { ...reads(), lineage: { threads: "lane", complete: true } }, { ...reads(), events: [{ type: "mode", mode: "boss" }] }, { ...reads(), answers: { lane: [{ id: 1 }] } }]) {
      expect(decodeReads(malformed)).toEqual({ unread: expect.stringContaining("malformed") });
      expect(authorize(readsOf(env(malformed)), decide("non-critical", "review")).holds.map((hold) => hold.name)).toEqual(["reads"]);
    }
    expect(decodeReads(JSON.parse(JSON.stringify(reads(heardFull))))).toEqual(reads(heardFull));
  });

  test("in mode supervised every agent decision holds by a named hold, a review and a non-critical gap included", () => {
    const supervised = reads({ settings: applied({}) });
    expect(holdsOf(supervised, decide("non-critical", "review"))).toEqual(["supervised"]);
    expect(holdsOf(supervised, decide("non-critical", "proof-gap", ["prod-shape"]))).toEqual(["supervised"]);
    expect(holdsOf(supervised, decide("non-critical", "proof-gap", ["panel"]))).toEqual(["panel", "supervised"]);
  });

  test("a source hold is evaluated on its own and stays under a heard grant", () => {
    const own = { events: [grant("full", "lane")] as ModeGrant[], answers: { lane: [card("full", "lane")] } };
    const stale = { ...applied({ "pull-requests.mode": "full" }), current: false };
    const cases: [Partial<Reads>, HoldName[]][] = [
      [{ ...own, settings: stale }, ["settings"]],
      [{ ...own, settings: { applied: null, current: false } }, ["settings"]],
      [{ ...own, settings: { applied: null, current: false, problem: "its file is not private to you" } }, ["settings"]],
      [{ ...heardFull, settings: stale }, ["settings"]],
      [{ events: null, settings: stale }, ["ledger", "settings"]],
    ];
    for (const [given, holds] of cases) {
      for (const action of [merge, decide("non-critical"), decide("non-critical", "review")]) expect(holdsOf(reads(given), action).slice(0, holds.length)).toEqual(holds);
      expect(authorize(reads(given), merge).mode).toBe(given.events === null ? "supervised" : "full");
    }
  });

  test("an incomplete lineage holds only an answer that rests on inheritance", () => {
    const cut = { threads: ["lane"], complete: false };
    const own = reads({ lineage: cut, events: [grant("full", "lane")], answers: { lane: [card("full", "lane")] } });
    expect(authorize(own, merge)).toEqual(expect.objectContaining({ mode: "full", holds: [] }));
    const inherited = reads({ ...heardFull, lineage: cut });
    expect(authorize(inherited, merge)).toEqual(expect.objectContaining({ mode: "supervised", holds: [expect.objectContaining({ name: "lineage" }), expect.objectContaining({ name: "merge word" })] }));
  });

  test("the decoder rebuilds exactly the rows the collector writes, and holds anything else", () => {
    const { words: _, ...noWords } = grant("full");
    const partial = [
      { ...reads(), events: [noWords] },
      { ...reads(), events: [{ ...grant("full"), machine: 7 }] },
      { ...reads(), events: [{ type: "reverse", id: "d1" }] },
      { ...reads(), answers: { conductor: [{ ...card("full"), source: "relay" }] } },
      { ...reads(), answers: { conductor: [{ ...card("full"), at: undefined }] } },
      { ...reads(), settings: { applied: null, current: "yes" } },
      { ...reads(), settings: { applied: null, current: false, problem: 1 } },
      { ...reads(), lineage: { threads: ["lane", 2], complete: true } },
      { ...reads(), answers: [] },
    ];
    for (const malformed of partial) expect(decodeReads(JSON.parse(JSON.stringify(malformed)))).toEqual({ unread: expect.stringContaining("malformed") });
    const extra = { ...reads(heardFull), events: [{ ...grant("full"), trusted: true }], answers: { conductor: [{ ...card("full"), trusted: true }] }, extra: 1 };
    expect(decodeReads(extra)).toEqual(reads(heardFull));
    expect(authorize(readsOf({ HEDGE_SETTINGS: "{" }), merge).holds.map((hold) => hold.name)).toEqual(["reads"]);
  });

  test("a source hold renders by name with the step that clears it, never as a wait on the merge word, and in mode full never as an ask", () => {
    const envOf = (given: Reads) => ({ HEDGE_SETTINGS: JSON.stringify({ "pull-requests.authority": given }) });
    const unreadCard = reads({ events: [grant("full")], answers: { conductor: null }, settings: applied({ "pull-requests.mode": "full" }) });
    const autonomy = autonomyOf(envOf(unreadCard), () => ({ tier: "non-critical", oneWay: false }), "proof-gap", ["prod-shape"], "own/tools");
    expect(autonomy).toEqual({ retry: expect.stringContaining("card: the full grant of 2026-11-27 in thread conductor counts not: T3 could not read that thread; to clear it, run it again when T3 answers") });
    const gap = askGap({ repository: "own/tools", pr: 7, commit: "c".repeat(40) }, "prod-shape", "No sandbox", autonomy);
    expect(gap).toContain("In mode full the user is not asked");
    expect(gap).not.toContain("Ask the user");
    const ref = { repository: "own/tools", pr: 7 };
    expect(mergeWaits(envOf(unreadCard), ref)).toEqual([expect.stringContaining("own/tools#7: its proofs pass, and Hedge cannot tell what this thread may do there (card: ")]);
    expect(mergeWaits(envOf(reads()), ref)).toEqual(["- Merge own/tools#7: its proofs pass, and it waits on your merge word."]);
    expect(mergeWaits(envOf(reads(heardFull)), ref)).toEqual([]);
  });
});

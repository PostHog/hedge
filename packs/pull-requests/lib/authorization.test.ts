import { describe, expect, test } from "bun:test";
import type { LedgerEvent, ModeGrant } from "./decision-ledger.ts";
import { authorize, type Action, type HoldName, type Reads } from "./authorization.ts";
import { modeQuestion } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";

const at = "2026-11-27T08:00:00.000Z";
const grant = (mode: ModeGrant["mode"], target = "conductor", thread = target): ModeGrant => ({ type: "mode", mode, for: target, words: `2026-11-27 "mode ${mode}"`, thread, message: `m-${mode}`, machine: "box", at });
const card = (mode: ModeGrant["mode"], target = "conductor", thread = target): ThreadWord => ({ thread, id: `m-${mode}`, text: `mode ${mode}`, answered: modeQuestion(target), at, source: "question" });
const chain = { threads: ["lane", "conductor"], complete: true };
const settings = (values: Record<string, unknown>) => JSON.stringify(values);
const reads = (changes: Partial<Reads> = {}): Reads => ({ events: [], lineage: chain, answers: {}, settings: [settings({ "pull-requests.mode": "auto" })], repository: "own/tools", ...changes });
const merge: Action = { kind: "merge" };
const holdsOf = (given: Reads, action: Action = merge) => authorize(given, action).holds.map((hold) => hold.name);

describe("one check answers what a thread may do", () => {
  test("a full grant the user chose on the card lets the lane merge, inherited from the thread that started it", () => {
    const answer = authorize(reads({ events: [grant("full")], answers: { conductor: [card("full")] } }), merge);
    expect(answer).toEqual({ mode: "full", from: "inherited from thread conductor, granted 2026-11-27 in thread conductor", holds: [] });
  });

  test("auto and supervised merge only on the user's merge word", () => {
    expect(holdsOf(reads())).toEqual(["merge word"]);
    expect(holdsOf(reads({ events: [grant("supervised", "lane")] }))).toEqual(["merge word"]);
  });

  test("a source the check cannot read is a hold by name, never an allow", () => {
    const full = { events: [grant("full")] as LedgerEvent[] };
    const cases: [Partial<Reads>, HoldName[]][] = [
      [{ events: null }, ["ledger", "merge word"]],
      [{ ...full, answers: { conductor: null } }, ["card", "merge word"]],
      [{ ...full, answers: {} }, ["card", "merge word"]],
      [{ ...full, answers: { conductor: [card("auto")] } }, ["card", "merge word"]],
      [{ lineage: { threads: ["lane"], complete: false }, settings: [settings({ "pull-requests.mode": "full" })] }, ["lineage", "merge word"]],
      [{ settings: ["{"] }, ["settings", "merge word"]],
      [{ settings: [settings({ "pull-requests.mode": "full" }), settings({ "pull-requests.mode": "auto" })] }, ["session", "merge word"]],
    ];
    for (const [given, holds] of cases) expect(holdsOf(reads(given))).toEqual(holds);
  });

  test("a card asked outside the thread's lineage grants nothing", () => {
    expect(authorize(reads({ events: [grant("full", "lane", "elsewhere")], answers: { elsewhere: [card("full", "lane", "elsewhere")] } }), merge).mode).toBe("auto");
  });

  test("a session that started with a stricter default holds a full default at auto, never lower than that session's own", () => {
    const fullDefault = settings({ "pull-requests.repoModes": "own/tools=full" });
    expect(authorize(reads({ settings: [fullDefault, settings({ "pull-requests.mode": "auto" })] }), merge).mode).toBe("auto");
    expect(authorize(reads({ settings: [fullDefault, settings({ "pull-requests.mode": "supervised" })] }), merge).mode).toBe("supervised");
    expect(authorize(reads({ settings: [fullDefault, fullDefault] }), merge).mode).toBe("full");
  });

  test("a decision holds by the mode and the PR's tier", () => {
    const decide = (tier: "critical" | "non-critical" | "ungraded", decisionClass: "review" | "design" | "proof-gap" = "design", kinds?: string[]): Action => ({ kind: "decide", class: decisionClass, tier, ...kinds ? { kinds } : {} });
    const full = reads({ events: [grant("full")], answers: { conductor: [card("full")] } });
    expect(holdsOf(full, decide("non-critical"))).toEqual([]);
    expect(holdsOf(full, decide("ungraded", "review"))).toEqual(["ungraded"]);
    expect(holdsOf(full, decide("critical", "proof-gap", ["panel"]))).toEqual([]);
    expect(holdsOf(reads({ settings: [settings({})] }), decide("non-critical", "proof-gap", ["panel"]))).toEqual(["panel"]);
    expect(holdsOf(reads({ events: null }), decide("critical"))).toEqual(["ledger", "critical"]);
  });
});

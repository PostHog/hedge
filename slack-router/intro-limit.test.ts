import { describe, expect, test } from "bun:test";
import { createIntroLimit, defaultIntroLimit, introGapMs } from "./intro-limit.ts";

const minute = 60_000;
const hour = 60 * minute;

const limitWith = (limit: { people: number; perMinute: number; perHour: number }) => {
  let time = 1_000_000;
  const intros = createIntroLimit(() => time, limit);
  return { intros, advance: (ms: number) => void (time += ms) };
};
const takes = (intros: ReturnType<typeof createIntroLimit>, keys: string[]) => keys.map((key) => intros.take(key));

describe("the intro limit", () => {
  test("enforces the default intro budgets across a minute, hour, and day", () => {
    let at = 0;
    const intros = createIntroLimit(() => at, defaultIntroLimit);
    expect(Array.from({ length: 21 }, (_, index) => intros.take(`u-${index}`)).filter(Boolean)).toHaveLength(20);
    at += minute;
    expect(intros.take("u-0")).toBe(false);
    expect(intros.take("u-20")).toBe(true);
    at += 24 * hour;
    expect(intros.take("u-0")).toBe(true);
  });

  test("introduces each person once a day, and again once the day is over", () => {
    const { intros, advance } = limitWith({ people: 10, perMinute: 10, perHour: 10 });
    expect(takes(intros, ["a", "a"])).toEqual([true, false]);
    advance(introGapMs - 1);
    expect(intros.take("a")).toBe(false);
    advance(1);
    expect(intros.take("a")).toBe(true);
  });

  test("skips a new person while the room is full of live marks, never drops a live mark, and makes room only as marks expire", () => {
    const { intros, advance } = limitWith({ people: 2, perMinute: 10, perHour: 10 });
    expect(takes(intros, ["a"])).toEqual([true]);
    advance(hour);
    expect(takes(intros, ["b", "c", "a", "b"])).toEqual([true, false, false, false]);
    advance(introGapMs - hour);
    expect(takes(intros, ["b", "c", "a"])).toEqual([false, true, false]);
    advance(hour);
    expect(takes(intros, ["a", "b"])).toEqual([true, false]);
  });

  test("skips intros past the budget per minute and per hour without marking the person, and sends again as the window moves on", () => {
    const perMinute = limitWith({ people: 100, perMinute: 2, perHour: 100 });
    expect(takes(perMinute.intros, ["a", "b", "c"])).toEqual([true, true, false]);
    perMinute.advance(minute - 1);
    expect(perMinute.intros.take("c")).toBe(false);
    perMinute.advance(1);
    expect(takes(perMinute.intros, ["c", "d", "e"])).toEqual([true, true, false]);

    const perHour = limitWith({ people: 100, perMinute: 100, perHour: 3 });
    expect(takes(perHour.intros, ["a", "b"])).toEqual([true, true]);
    perHour.advance(30 * minute);
    expect(takes(perHour.intros, ["c", "d"])).toEqual([true, false]);
    perHour.advance(30 * minute);
    expect(takes(perHour.intros, ["d", "e", "f"])).toEqual([true, true, false]);
    perHour.advance(30 * minute);
    expect(takes(perHour.intros, ["f", "g"])).toEqual([true, false]);
  });

  test("lets a person be introduced again at once after their mark is forgotten, and the sweep drops only expired marks", () => {
    const { intros, advance } = limitWith({ people: 1, perMinute: 10, perHour: 10 });
    expect(intros.take("a")).toBe(true);
    intros.forget("a");
    expect(takes(intros, ["b", "a"])).toEqual([true, false]);
    advance(introGapMs);
    intros.sweep();
    expect(intros.take("a")).toBe(true);
  });
});

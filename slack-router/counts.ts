const hour = 60 * 60_000;

type Tally = { received: Record<string, number>; duplicates: number; routed: number; replayed: number; dropped: number; slack429: number };

const emptyTally = (): Tally => ({ received: {}, duplicates: 0, routed: 0, replayed: 0, dropped: 0, slack429: 0 });

export type Counts = ReturnType<typeof createCounts>;

export function createCounts(now: () => number, log: (line: string) => void) {
  let tally = emptyTally();
  let hourStart = Math.floor(now() / hour) * hour;
  const add = (key: Exclude<keyof Tally, "received">) => () => void (tally[key] += 1);
  return {
    received: (eventType: string) => void (tally.received[eventType] = (tally.received[eventType] ?? 0) + 1),
    duplicate: add("duplicates"),
    routed: add("routed"),
    replayed: add("replayed"),
    dropped: add("dropped"),
    slack429: add("slack429"),
    flushFinishedHour() {
      const currentHour = Math.floor(now() / hour) * hour;
      if (currentHour === hourStart) return;
      log(JSON.stringify({ hour: new Date(hourStart).toISOString(), ...tally }));
      tally = emptyTally();
      hourStart = currentHour;
    },
  };
}

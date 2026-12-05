const hour = 60 * 60_000;

type Tally = { received: Record<string, number>; duplicates: number; routed: number; replayed: number; dropped: number; expired: number; slackRateLimited: number };

const emptyTally = (): Tally => ({ received: {}, duplicates: 0, routed: 0, replayed: 0, dropped: 0, expired: 0, slackRateLimited: 0 });

export type Counts = ReturnType<typeof createCounts>;

export function createCounts(now: () => number, log: (line: string) => unknown) {
  let tally = emptyTally();
  let hourStart = Math.floor(now() / hour) * hour;
  const flushFinishedHour = () => {
    const currentHour = Math.floor(now() / hour) * hour;
    if (currentHour === hourStart) return;
    const finished = { hour: new Date(hourStart).toISOString(), ...tally };
    tally = emptyTally();
    hourStart = currentHour;
    try {
      void Promise.resolve(log(JSON.stringify(finished))).catch(() => undefined);
    } catch {
      return;
    }
  };
  const add = (key: Exclude<keyof Tally, "received">) => () => {
    flushFinishedHour();
    tally[key] += 1;
  };
  return {
    received(eventType: string) {
      flushFinishedHour();
      tally.received[eventType] = (tally.received[eventType] ?? 0) + 1;
    },
    duplicate: add("duplicates"),
    routed: add("routed"),
    replayed: add("replayed"),
    dropped: add("dropped"),
    expired: add("expired"),
    slackRateLimited: add("slackRateLimited"),
    flushFinishedHour,
  };
}

const hour = 60 * 60_000;

type Tally = { received: Record<string, number>; duplicates: number; routed: number; replayed: number; dropped: number; expired: number; slackRateLimited: number };

const emptyTally = (): Tally => ({ received: {}, duplicates: 0, routed: 0, replayed: 0, dropped: 0, expired: 0, slackRateLimited: 0 });

export type Counts = ReturnType<typeof createCounts>;

export function createCounts(now: () => number, log: (line: string) => unknown) {
  let tally = emptyTally();
  let hourStart = Math.floor(now() / hour) * hour;
  const finishedLines: string[] = [];
  const rollToCurrentHour = () => {
    const currentHour = Math.floor(now() / hour) * hour;
    if (currentHour === hourStart) return;
    finishedLines.push(JSON.stringify({ hour: new Date(hourStart).toISOString(), ...tally }));
    tally = emptyTally();
    hourStart = currentHour;
  };
  const write = (line: string) => {
    try {
      void Promise.resolve(log(line)).catch(() => undefined);
    } catch {
      return;
    }
  };
  const add = (key: Exclude<keyof Tally, "received">) => () => {
    rollToCurrentHour();
    tally[key] += 1;
  };
  return {
    received(eventType: string) {
      rollToCurrentHour();
      tally.received[eventType] = (tally.received[eventType] ?? 0) + 1;
    },
    duplicate: add("duplicates"),
    routed: add("routed"),
    replayed: add("replayed"),
    dropped: add("dropped"),
    expired: add("expired"),
    slackRateLimited: add("slackRateLimited"),
    writeFinishedHours() {
      rollToCurrentHour();
      for (const line of finishedLines.splice(0)) write(line);
    },
  };
}

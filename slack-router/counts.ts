import type { SignInFailure } from "./wire.ts";

const hour = 60 * 60_000;

export type SignInOutcome = "signedIn" | "paired" | SignInFailure;
type Tally = { received: Record<string, number>; signIns: Partial<Record<SignInOutcome, number>>; writes: Record<string, number>; retried: number; duplicates: number; pairingsStarted: number; routed: number; replayed: number; dropped: number; expired: number; slackRateLimited: number; sourceLimited: number; storeFailed: number; dmFallback: number; analyticsFailed: number };
type Counter = Exclude<keyof Tally, "received" | "signIns" | "writes">;

const emptyTally = (): Tally => ({ received: {}, signIns: {}, writes: {}, retried: 0, duplicates: 0, pairingsStarted: 0, routed: 0, replayed: 0, dropped: 0, expired: 0, slackRateLimited: 0, sourceLimited: 0, storeFailed: 0, dmFallback: 0, analyticsFailed: 0 });
const hourOf = (time: number) => Math.floor(time / hour) * hour;

export type Counts = ReturnType<typeof createCounts>;

export function createCounts(now: () => number, log: (line: string) => unknown) {
  let tally = emptyTally();
  let hourStart = hourOf(now());
  const finished: string[] = [];
  const rollToCurrentHour = () => {
    const current = hourOf(now());
    if (current <= hourStart) return;
    finished.push(JSON.stringify({ hour: new Date(hourStart).toISOString(), ...tally }));
    tally = emptyTally();
    hourStart = current;
  };
  const write = (line: string) => {
    try {
      void Promise.resolve(log(line)).catch(() => undefined);
    } catch {
      return;
    }
  };
  const writeFinishedHours = () => {
    rollToCurrentHour();
    for (const line of finished.splice(0)) write(line);
  };
  return {
    received(eventType: string) {
      rollToCurrentHour();
      tally.received[eventType] = (tally.received[eventType] ?? 0) + 1;
    },
    signIn(outcome: SignInOutcome) {
      rollToCurrentHour();
      tally.signIns[outcome] = (tally.signIns[outcome] ?? 0) + 1;
    },
    wrote(action: string, outcome: string) {
      rollToCurrentHour();
      const key = `${action} ${outcome}`;
      tally.writes[key] = (tally.writes[key] ?? 0) + 1;
    },
    add(counter: Counter, amount = 1) {
      rollToCurrentHour();
      tally[counter] += amount;
    },
    writeFinishedHours,
    writeAllHours() {
      writeFinishedHours();
      write(JSON.stringify({ hour: new Date(hourStart).toISOString(), ...tally, partial: true }));
      tally = emptyTally();
    },
  };
}

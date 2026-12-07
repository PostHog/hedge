const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
export const introGapMs = 24 * hourMs;

export type IntroLimit = { people: number; perMinute: number; perHour: number };
export type IntroLimits = Record<"allowed" | "denied", IntroLimit>;
export const defaultIntroLimits: IntroLimits = {
  allowed: { people: 1_000, perMinute: 20, perHour: 200 },
  denied: { people: 500, perMinute: 5, perHour: 50 },
};

export function createIntroLimit(monotonic: () => number, { people, perMinute, perHour }: IntroLimit) {
  const introduced = new Map<string, number>();
  const sent: number[] = [];
  const isLive = (at: number) => monotonic() - at < introGapMs;
  const forgetOld = () => {
    for (const [key, at] of introduced) {
      if (isLive(at)) break;
      introduced.delete(key);
    }
    while (sent[0] !== undefined && monotonic() - sent[0] >= hourMs) sent.shift();
  };
  return {
    take(key: string) {
      const last = introduced.get(key);
      if (last !== undefined && isLive(last)) return false;
      forgetOld();
      const lastMinute = sent.filter((at) => monotonic() - at < minuteMs).length;
      if (introduced.size >= people || sent.length >= perHour || lastMinute >= perMinute) return false;
      introduced.set(key, monotonic());
      sent.push(monotonic());
      return true;
    },
    forget(key: string) {
      introduced.delete(key);
    },
    sweep: forgetOld,
  };
}

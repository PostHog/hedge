const windowMs = 60_000;

export type LimitedPath = "hub" | "callback";
export type LimitPerMinute = Record<LimitedPath | "sources", number>;
export const defaultLimitPerMinute: LimitPerMinute = { hub: 60, callback: 20, sources: 10_000 };

type Counted = Record<LimitedPath, number>;
const nothingCounted = (): Counted => ({ hub: 0, callback: 0 });

export function createSourceLimit(monotonic: () => number, limitPerMinute: LimitPerMinute) {
  let windowStart = Math.floor(monotonic() / windowMs);
  let seen = new Map<string, Counted>();
  let overflow = nothingCounted();
  const countedFor = (source: string) => {
    const known = seen.get(source);
    if (known) return known;
    if (seen.size >= limitPerMinute.sources) return overflow;
    const counted = nothingCounted();
    seen.set(source, counted);
    return counted;
  };
  return {
    allows(path: LimitedPath, source: string) {
      const window = Math.floor(monotonic() / windowMs);
      if (window !== windowStart) {
        windowStart = window;
        seen = new Map();
        overflow = nothingCounted();
      }
      const counted = countedFor(source);
      counted[path] += 1;
      return counted[path] <= limitPerMinute[path];
    },
    retryAfterSeconds: () => String(windowMs / 1000),
  };
}

export function sourceOf(request: Request, peerAddress: string | undefined, header: string | undefined) {
  const forwarded = header ? request.headers.get(header)?.split(",").at(-1)?.trim() : undefined;
  return forwarded || peerAddress || "unknown";
}

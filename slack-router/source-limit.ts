const windowMs = 60_000;

export type LimitedPath = "hub" | "callback";
export type LimitPerMinute = Record<LimitedPath, number>;
export const defaultLimitPerMinute: LimitPerMinute = { hub: 60, callback: 20 };

export function createSourceLimit(now: () => number, limitPerMinute: LimitPerMinute) {
  let windowStart = Math.floor(now() / windowMs);
  let seen = new Map<string, number>();
  return {
    allows(path: LimitedPath, source: string) {
      const window = Math.floor(now() / windowMs);
      if (window !== windowStart) {
        windowStart = window;
        seen = new Map();
      }
      const key = `${path} ${source}`;
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      return count <= limitPerMinute[path];
    },
    retryAfterSeconds: () => String(windowMs / 1000),
  };
}

export function sourceOf(request: Request, peerAddress: string | undefined, header: string | undefined) {
  const forwarded = header ? request.headers.get(header)?.split(",").at(-1)?.trim() : undefined;
  return forwarded || peerAddress || "unknown";
}

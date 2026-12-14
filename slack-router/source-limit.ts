import { isIPv4, isIPv6 } from "node:net";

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

const ipv4Mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));

const canonicalIPv6 = (address: string) => URL.parse(`http://[${address}]`)?.hostname.slice(1, -1);

function ipv6Prefix(address: string) {
  const [head = "", tail] = address.split("::");
  const front = groupsOf(head);
  const back = tail === undefined ? [] : groupsOf(tail);
  const groups = [...front, ...Array.from({ length: 8 - front.length - back.length }, () => "0"), ...back];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

function ipv4Of(high: string, low: string) {
  const [first, second] = [parseInt(high, 16), parseInt(low, 16)];
  return [first >> 8, first & 255, second >> 8, second & 255].join(".");
}

function networkOf(address: string) {
  if (address.includes("%")) return "unknown";
  if (!isIPv6(address)) return address;
  const canonical = canonicalIPv6(address);
  if (canonical === undefined) return "unknown";
  const [, high, low] = ipv4Mapped.exec(canonical) ?? [];
  return high !== undefined && low !== undefined ? ipv4Of(high, low) : ipv6Prefix(canonical);
}

export function sourceOf(request: Request, peerAddress: string | undefined, header: string | undefined) {
  const forwarded = header ? request.headers.get(header)?.split(",").at(-1)?.trim() : undefined;
  return networkOf(forwarded || peerAddress || "unknown");
}

export function registrationSourceOf(source: string) {
  return isIPv4(source) || /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){3}::\/64$/.test(source) ? source : undefined;
}

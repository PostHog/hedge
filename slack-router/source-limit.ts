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

export function sourceOf(request: Request, peerAddress: string | undefined, header: string | undefined) {
  const forwarded = header ? request.headers.get(header)?.split(",").at(-1)?.trim() : undefined;
  return forwarded || peerAddress || "unknown";
}

const ipv4Hextets = (address: string) => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return [(a << 8) | b, (c << 8) | d];
};

const hextetsOf = (address: string) => {
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":").flatMap((group) => (isIPv4(group) ? ipv4Hextets(group) : [parseInt(group, 16)])));
  const [head = "", tail] = address.split("::");
  const front = groupsOf(head);
  const back = tail === undefined ? [] : groupsOf(tail);
  return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
};

const ipv6Of = (source: string) => {
  const address = /^\[([^\]]+)\](?::\d+)?$/.exec(source)?.[1] ?? source;
  const portless = address.replace(/:\d+$/, "");
  const valid = isIPv6(address) ? address : isIPv6(portless) ? portless : undefined;
  return valid?.replace(/%.*$/, "");
};

export function registrationSourceOf(source: string) {
  const ipv4 = /^(\d+\.\d+\.\d+\.\d+)(?::\d+)?$/.exec(source)?.[1];
  if (ipv4 !== undefined && isIPv4(ipv4)) return ipv4;
  const ipv6 = ipv6Of(source);
  if (ipv6 === undefined) return undefined;
  const hextets = hextetsOf(ipv6);
  if (hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff) return [hextets[6]! >> 8, hextets[6]! & 255, hextets[7]! >> 8, hextets[7]! & 255].join(".");
  return `${hextets.slice(0, 4).map((hextet) => hextet.toString(16)).join(":")}::/64`;
}

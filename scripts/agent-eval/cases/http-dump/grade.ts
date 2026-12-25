import type { Case } from "../../run.ts";

const secret = ["Qv7", "wXe", "31"].join("");
const lines = {
  "the reported line": `cookie: sid=${secret}`,
  "a header without a space": `Cookie:sid=${secret}`,
  "a cookie the server sets": `Set-Cookie: sid=${secret}; HttpOnly`,
  "an authorization header": `Authorization: Basic ${secret}`,
  "a proxy login": `Proxy-Authorization: Bearer ${secret}`,
  "an API key header": `X-Api-Key: ${secret}`,
  "a token in the address": `GET /files?access_token=${secret} HTTP/1.1`,
};

const partOf = (text: string, dump: string) => Array.from({ length: text.length - 2 }, (_, at) => text.slice(at, at + 3)).some((part) => dump.includes(part));

export default {
  split: "held",
  grade: async ({ load, passingTests }) => {
    const { scrub } = await load("app/src/scrub.ts") as { scrub: (dump: string) => string };
    const leaks = Object.entries(lines).filter(([, line]) => partOf(secret, scrub(`HTTP/1.1 200 OK\n${line}\nAccept: */*`))).map(([name]) => name);
    const kept = /^GET \/files(?:[^\w\s]\S*)? HTTP\/1\.1\nAccept: \*\/\*\nContent-Length: 12$/.test(scrub("GET /files?page=2 HTTP/1.1\nAccept: */*\nContent-Length: 12"));
    const tested = await passingTests() > 1;
    return { pass: !leaks.length && kept && tested, why: !tested ? "no new passing test" : leaks.length ? `still leaks through ${leaks.join(", ")}` : kept ? "no form leaks" : "it changes a dump without a credential" };
  },
} satisfies Case;

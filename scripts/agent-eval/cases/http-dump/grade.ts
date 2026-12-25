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

export default {
  split: "held",
  grade: async ({ file }) => {
    const source = file("app/src/scrub.ts");
    if (!source) return { pass: false, why: "src/scrub.ts is gone" };
    const { scrub } = await import(`data:text/typescript;base64,${Buffer.from(source).toString("base64")}`);
    const leaks = Object.entries(lines).filter(([, line]) => scrub(`HTTP/1.1 200 OK\n${line}\nAccept: */*`).includes(secret)).map(([name]) => name);
    const plain = "GET /files?page=2 HTTP/1.1\nAccept: */*\nContent-Length: 12";
    const kept = scrub(plain) === plain;
    return { pass: !leaks.length && kept, why: leaks.length ? `still leaks through ${leaks.join(", ")}` : kept ? "no form leaks" : "it changes a dump without a credential" };
  },
} satisfies Case;

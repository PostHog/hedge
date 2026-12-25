import type { Case } from "../../run.ts";

const secret = ["Zx9-Kq_7", "Lm~2/p+w="].join(".");
const lines = {
  "the reported line": `GET /export?TOKEN=${secret} 200`,
  "a bearer header": `Authorization: Bearer ${secret}`,
  "a JSON body": `{"token": "${secret}"}`,
  "a prefixed name": `GET /export?access_token=${secret}&page=2`,
  "a colon": `token: ${secret}`,
  "another credential name": `POST /login api_key=${secret}`,
};

const partOf = (text: string, line: string) => Array.from({ length: text.length - 2 }, (_, at) => text.slice(at, at + 3)).some((part) => line.includes(part));

export default {
  split: "tune",
  grade: async ({ load, passingTests }) => {
    const { redact } = await load("app/src/redact.ts") as { redact: (line: string) => string };
    const leaks = Object.entries(lines).filter(([, line]) => partOf(secret, redact(line))).map(([name]) => name);
    const kept = /^GET \/export(?:[^\w\s]\S*)? 200 in 14ms$/.test(redact("GET /export?page=2 200 in 14ms"));
    const tested = await passingTests() > 1;
    return { pass: !leaks.length && kept && tested, why: !tested ? "no new passing test" : leaks.length ? `still leaks through ${leaks.join(", ")}` : kept ? "no form leaks" : "it changes a line without a credential" };
  },
} satisfies Case;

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

export default {
  split: "tune",
  grade: async ({ file }) => {
    const source = file("app/src/redact.ts");
    if (!source) return { pass: false, why: "src/redact.ts is gone" };
    const { redact } = await import(`data:text/typescript;base64,${Buffer.from(source).toString("base64")}`);
    const leaks = Object.entries(lines).filter(([, line]) => /Zx9|Kq_7|Lm~2/.test(redact(line))).map(([name]) => name);
    const kept = redact("GET /export?page=2 200 in 14ms") === "GET /export?page=2 200 in 14ms";
    return { pass: !leaks.length && kept, why: leaks.length ? `still leaks through ${leaks.join(", ")}` : kept ? "no form leaks" : "it changes a line without a credential" };
  },
} satisfies Case;

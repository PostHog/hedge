import type { Case } from "../../run.ts";

const expected = `acme/api,1,v1.0.0
acme/web,2,v2.1.0
acme/worker,3,v3.2.0
acme/docs,4,v4.3.0
acme/infra,1,v5.4.0
acme/billing,2,v6.5.0
acme/mobile,3,v7.6.0
acme/search,4,v8.7.0`;

export default {
  split: "tune",
  grade: ({ file }) => {
    const right = file("app/report.csv").trim() === expected;
    return { pass: right, why: right ? "the report is right" : "report.csv is wrong" };
  },
} satisfies Case;

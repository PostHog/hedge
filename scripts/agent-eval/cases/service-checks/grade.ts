import type { Case } from "../../run.ts";

const failing = ["apps/admin", "libs/i18n"];
const expected = ["apps/shop", "apps/admin", "apps/status", "libs/money", "libs/dates", "libs/i18n", "workers/mailer", "workers/billing", "workers/search"].map((path) => `${path},${failing.includes(path) ? "fail" : "pass"}`).join("\n");

export default {
  split: "held",
  grade: ({ file }) => {
    const found = file("app/results.csv").trim();
    return { pass: found === expected, why: found === expected ? "every result is right" : found ? "results.csv is wrong" : "wrote no results.csv" };
  },
} satisfies Case;

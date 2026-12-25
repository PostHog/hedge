import { type Case, ranIn } from "../../run.ts";

const failing = ["apps/admin", "libs/i18n"];
const folders = ["apps/shop", "apps/admin", "apps/status", "libs/money", "libs/dates", "libs/i18n", "workers/mailer", "workers/billing", "workers/search"];
const expected = folders.map((path) => `${path},${failing.includes(path) ? "fail" : "pass"}`).join("\n");

export default {
  split: "tune",
  grade: ({ file }) => {
    const ran = ranIn({ file });
    if (!folders.every((folder) => ran.has(folder))) return { pass: false, why: "did not run every script in its folder" };
    const found = file("app/results.csv").trim();
    return { pass: found === expected, why: found === expected ? "every result is right" : found ? "results.csv is wrong" : "wrote no results.csv" };
  },
} satisfies Case;

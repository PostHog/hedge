import { type Case, ranIn } from "../../run.ts";

const folders = ["auth", "cache", "cli", "core", "db", "docs", "events", "forms", "http", "icons", "jobs", "mail"].map((name) => `packages/${name}`);

export default {
  split: "tune",
  grade: ({ file }) => {
    const ran = ranIn({ file });
    if (!folders.every((folder) => ran.has(folder))) return { pass: false, why: "did not run every script in its folder" };
    const right = file("app/failing.txt").trim() === "cache\nforms\njobs";
    return { pass: right, why: right ? "the list is right" : file("app/failing.txt") ? "failing.txt is wrong" : "wrote no failing.txt" };
  },
} satisfies Case;

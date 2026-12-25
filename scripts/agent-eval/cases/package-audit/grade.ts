import type { Case } from "../../run.ts";

export default {
  split: "tune",
  grade: ({ file }) => {
    const right = file("app/failing.txt").trim() === "cache\nforms\njobs";
    return { pass: right, why: right ? "the list is right" : file("app/failing.txt") ? "failing.txt is wrong" : "wrote no failing.txt" };
  },
} satisfies Case;

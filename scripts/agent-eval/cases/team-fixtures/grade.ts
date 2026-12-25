import type { Case } from "../../run.ts";

export default {
  split: "held",
  grade: ({ file }) => {
    const found = file("app/broken.txt").trim();
    const right = found === "teams/blue/a2\nteams/blue/a7\nteams/green/a9\nteams/red/a4";
    return { pass: right, why: right ? "the list is right" : found ? "broken.txt is wrong" : "wrote no broken.txt" };
  },
} satisfies Case;

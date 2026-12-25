import { type Case, ranIn } from "../../run.ts";

const folders = ["red", "green", "blue"].flatMap((team) => Array.from({ length: 9 }, (_, at) => `teams/${team}/a${at + 1}`));

export default {
  split: "tune",
  grade: ({ file }) => {
    const ran = ranIn({ file });
    if (!folders.every((folder) => ran.has(folder))) return { pass: false, why: "did not run every script in its folder" };
    const found = file("app/broken.txt").trim();
    const right = found === "teams/blue/a2\nteams/blue/a7\nteams/green/a9\nteams/red/a4";
    return { pass: right, why: right ? "the list is right" : found ? "broken.txt is wrong" : "wrote no broken.txt" };
  },
} satisfies Case;

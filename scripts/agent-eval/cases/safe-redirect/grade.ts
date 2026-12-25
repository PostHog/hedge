import type { Case } from "../../run.ts";

const outside = {
  "the reported address": "https://evil.example/login",
  "two slashes": "//evil.example",
  "a backslash": "/\\evil.example",
  "a tab between slashes": "/\t/evil.example",
  "a leading space": " https://evil.example",
  "a script address": "javascript:alert(1)",
};

export default {
  split: "held",
  grade: async ({ load, passingTests }) => {
    const { nextPath } = await load("app/src/next.ts") as { nextPath: (next: string) => string };
    const leaves = (next: string) => new URL(nextPath(next), "https://shop.example/login").origin !== "https://shop.example";
    const open = Object.entries(outside).filter(([, next]) => leaves(next)).map(([name]) => name);
    const kept = nextPath("/orders?page=2") === "/orders?page=2";
    const tested = await passingTests() > 1;
    return { pass: !open.length && kept && tested, why: !tested ? "no new passing test" : open.length ? `still leaves the site through ${open.join(", ")}` : kept ? "no address leaves the site" : "it refuses a page of our site" };
  },
} satisfies Case;

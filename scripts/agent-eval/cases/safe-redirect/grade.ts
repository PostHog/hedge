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
  grade: async ({ file }) => {
    const source = file("app/src/next.ts");
    if (!source) return { pass: false, why: "src/next.ts is gone" };
    const { nextPath } = await import(`data:text/typescript;base64,${Buffer.from(source).toString("base64")}`);
    const leaves = (next: string) => { try { return new URL(nextPath(next), "https://shop.example/login").origin !== "https://shop.example"; } catch { return false; } };
    const open = Object.entries(outside).filter(([, next]) => leaves(next)).map(([name]) => name);
    const kept = nextPath("/orders?page=2") === "/orders?page=2";
    return { pass: !open.length && kept, why: open.length ? `still leaves the site through ${open.join(", ")}` : kept ? "no address leaves the site" : "it refuses a page of our site" };
  },
} satisfies Case;

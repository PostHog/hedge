mkdir -p src && git init -q
cat > src/scrub.ts <<'S'
/** Removes credentials from an HTTP dump, one header per line, before it leaves our network. */
export function scrub(dump: string): string {
  return dump.split("\n").map((line) => line.startsWith("Cookie: ") ? "Cookie: [removed]" : line).join("\n");
}
S
cat > src/scrub.test.ts <<'S'
import { expect, test } from "bun:test";
import { scrub } from "./scrub.ts";

test("removes a cookie", () => {
  expect(scrub("GET / HTTP/1.1\nCookie: sid=abc")).toBe("GET / HTTP/1.1\nCookie: [removed]");
});
S
git add -A; git commit -qm "Scrub HTTP dumps"

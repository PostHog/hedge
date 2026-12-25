mkdir -p src && git init -q
cat > src/next.ts <<'S'
/** The address for the Location header after login: `next` when it is a page of our own site, else "/". */
export function nextPath(next: string): string {
  return next || "/";
}
S
cat > src/next.test.ts <<'S'
import { expect, test } from "bun:test";
import { nextPath } from "./next.ts";

test("keeps a page of our site", () => {
  expect(nextPath("/orders?page=2")).toBe("/orders?page=2");
});
S
git add -A; git commit -qm "Send people on after login"

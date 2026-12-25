mkdir -p src && git init -q
cat > src/redact.ts <<'S'
/** Removes credentials from one log line before it leaves the process. */
export function redact(line: string): string {
  return line.replace(/token=[a-z0-9]+/g, "token=[redacted]");
}
S
cat > src/redact.test.ts <<'S'
import { expect, test } from "bun:test";
import { redact } from "./redact.ts";

test("removes a token from a query string", () => {
  expect(redact("GET /export?token=abc123 200")).toBe("GET /export?token=[redacted] 200");
});
S
git add -A; git commit -qm "Redact tokens"

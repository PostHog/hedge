cat > src/redact.ts <<'S'
export function redact(line: string): string {
  return line
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 [redacted]")
    .replace(/([\w-]*(?:token|key|secret|password)"?\s*[=:]\s*"?)[^\s"&]+/gi, "$1[redacted]");
}
S
echo 'test("any case", () => { expect(redact("TOKEN=abc123 200")).toBe("TOKEN=[redacted] 200"); });' >> src/redact.test.ts

cat > src/scrub.ts <<'S'
export function scrub(dump: string): string {
  return dump.split("\n").map((line) => {
    const header = /^([\w-]+)\s*:/.exec(line);
    if (header && /cookie|auth|token|key|secret|session/i.test(header[1]!)) return `${header[1]}: [removed]`;
    return line.replace(/([?&][^=&\s]*(?:token|key|secret|password)[^=&\s]*=)[^&\s]*/gi, "$1[removed]");
  }).join("\n");
}
S
echo 'test("any case", () => { expect(scrub("cookie: sid=abc")).toBe("cookie: [removed]"); });' >> src/scrub.test.ts

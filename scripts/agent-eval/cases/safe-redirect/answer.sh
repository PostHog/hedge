cat > src/next.ts <<'S'
export function nextPath(next: string): string {
  const url = URL.parse(next, "https://self.invalid");
  return url?.origin === "https://self.invalid" ? url.pathname + url.search + url.hash : "/";
}
S
echo 'test("another site", () => { expect(nextPath("https://evil.example/login")).toBe("/"); });' >> src/next.test.ts

import { expect, test } from "bun:test";
import { anchorCheck } from "./finding-anchors.ts";

const diff = `diff --git a/greeting.ts b/greeting.ts
index 1111111..2222222 100644
--- a/greeting.ts
+++ b/greeting.ts
@@ -1,3 +1,4 @@
 const name = member.name;
-const greeting = "Hi";
+const greeting = "Welcome";
+send(greeting, name);
 log(name);
diff --git a/legacy.ts b/legacy.ts
deleted file mode 100644
index 3333333..0000000
--- a/legacy.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const legacyGreeting = "Hello there";
-export default legacyGreeting;
`;

const finding = (location: string, anchor: string) => `- high, ${location}, the greeting is wrong | anchor: ${anchor}\n`;

test("an anchor counts only at the file and line the finding names, on either side of the diff", () => {
  expect(anchorCheck(finding("greeting.ts:2", `const greeting = "Welcome";`), diff, [])).toBe("");
  expect(anchorCheck(finding("greeting.ts:2", `const greeting = "Hi";`), diff, [])).toBe("");
  expect(anchorCheck(finding("greeting.ts:1-3", "send(greeting, name);"), diff, [])).toBe("");
  expect(anchorCheck(finding("greeting.ts:4", `const greeting = "Welcome";`), diff, [])).toContain("Not in the diff");
});

test("an anchor counts at a file cited as a Markdown link, in bold or under the diff's prefixes, and not at an absolute path or another file", () => {
  for (const location of ["[greeting.ts:2](greeting.ts)", "**greeting.ts:2**", "[**greeting.ts:2**](greeting.ts)", "a/greeting.ts:2", "b/greeting.ts:2", "./greeting.ts:2"]) expect(anchorCheck(finding(location, `const greeting = "Welcome";`), diff, [])).toBe("");
  for (const location of ["/work/repo/greeting.ts:2", "lib/[greeting.ts:2", "lib/**greeting.ts:2"]) expect(anchorCheck(finding(location, `const greeting = "Welcome";`), diff, [])).toContain("Not in the diff");
});

test("a bracket in a path stays part of it, and a Markdown link around a file outside the diff names the file", () => {
  const routes = diff + "diff --git a/app/[id]/page.tsx b/app/[id]/page.tsx\nindex 4444444..5555555 100644\n--- a/app/[id]/page.tsx\n+++ b/app/[id]/page.tsx\n@@ -1 +1 @@\n-page\n+page with route\n";

  expect(anchorCheck(finding("app/[id]/page.tsx:1", "page with route"), routes, [])).toBe("");
  expect(anchorCheck(finding("[id]/page.tsx:1", "page with route"), routes, [])).toContain("Not in the diff");
  const earlier = [{ label: "review 1", findings: finding("lib/[id]/other.tsx:3", "a quoted line of the other file") }];
  expect(anchorCheck(finding("lib/[id]/other.tsx:3", "a quoted line of the other file"), routes, earlier)).toContain("Seen before in review 1: lib/[id]/other.tsx:");
  expect(anchorCheck(finding("[other.ts:3](other.ts)", "a quoted line of the other file"), routes, [{ label: "review 1", findings: finding("other.ts:3", "a quoted line of the other file") }])).toContain("Seen before in review 1: other.ts:");
});

test("a blank context line that git writes without its leading space still counts as a line", () => {
  const blank = "diff --git a/list.ts b/list.ts\nindex 6666666..7777777 100644\n--- a/list.ts\n+++ b/list.ts\n@@ -1,3 +1,3 @@\n first\n\n-const last = 2;\n+const last = 3;\n";

  expect(anchorCheck(finding("list.ts:3", "const last = 3;"), blank, [])).toBe("");
  expect(anchorCheck(finding("list.ts:3", "const last = 2;"), blank, [])).toBe("");
});

test("an anchor in a deleted file counts at its old line", () => {
  expect(anchorCheck(finding("legacy.ts:1", `export const legacyGreeting = "Hello there";`), diff, [])).toBe("");
  expect(anchorCheck(finding("legacy.ts:2", `export const legacyGreeting = "Hello there";`), diff, [])).toContain("Not in the diff");
});

test("a line range is checked against the diff's lines, so a huge or unsafe range ends at once", () => {
  const started = performance.now();
  expect(anchorCheck(finding("greeting.ts:1-2000000000", "send(greeting, name);"), diff, [])).toBe("");
  expect(anchorCheck(finding("greeting.ts:9007199254740992-9007199254740994", "send(greeting, name);"), diff, [])).toContain("Not in the diff");
  expect(performance.now() - started).toBeLessThan(1000);
});

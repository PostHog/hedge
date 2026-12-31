import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanFixtures, checkout, fakeModel, reviewHead, verdict } from "./proof-testing.ts";

afterEach(cleanFixtures);

const fakeToken = ["gh", "p_", "x1".repeat(18)].join("");
const masked = "token = [redacted GitHub token]";

async function tokenCheckout() {
  const pr = await checkout();
  await pr.commit("feature.txt", `token = ${fakeToken}\n`);
  await pr.hedge("require", "--none", "--reason", "docs only");
  return pr;
}

test("hedge proof review sends the reviewer and its diff file a marker that names the kind in place of a token-shaped value, and anchors on the marked line hold", async () => {
  const pr = await tokenCheckout();
  const reviewer = fakeModel(pr, "REVIEWER", `1. [high] feature.txt:1 a token-shaped value is committed | anchor: ${masked}\n`);

  expect((await pr.hedge("review", "--single")).code).toBe(0);

  const prompt = reviewer.prompts()[0]!;
  expect(prompt).toContain(`+${masked}`);
  expect(prompt).not.toContain(fakeToken);
  const diffFile = readFileSync(join(pr.pullRequest, "reviews/1/diff.patch"), "utf8");
  expect(diffFile).toContain(`+${masked}`);
  expect(diffFile).not.toContain(fakeToken);
  expect(existsSync(join(pr.pullRequest, "reviews/1/anchors.md"))).toBe(false);
});

test("a masked private key keeps its diff lines, so a finding anchored below it holds", async () => {
  const pr = await checkout();
  const key = [["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "), "Ab1".repeat(16), "Cd2".repeat(16), ["-----END", "RSA PRIVATE KEY-----"].join(" ")];
  await pr.commit("feature.txt", ["intro", ...key, "the greeting skips the member name"].join("\n") + "\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewer = fakeModel(pr, "REVIEWER", "1. [low] feature.txt:6 the greeting names no member | anchor: the greeting skips the member name\n");

  expect((await pr.hedge("review", "--single")).code).toBe(0);

  expect(reviewer.prompts()[0]).toContain("+intro\n+[redacted private key]\n+\n+\n+\n+the greeting skips the member name\n");
  expect(reviewer.prompts()[0]).not.toContain(key[1]);
  expect(existsSync(join(pr.pullRequest, "reviews/1/anchors.md"))).toBe(false);
});

test("each panel lens gets the marked diff, and lens anchors on the marked line hold", async () => {
  const pr = await tokenCheckout();
  const reviewer = fakeModel(pr, "REVIEWER", `FINDINGS:\n- feature.txt:1 | major | Security | a committed token -> a leak | drop it | sites: feature.txt:1 | anchor: ${masked}\nCOVERED: feature.txt\n`);

  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect(reviewer.prompts()[0]).toContain(`+${masked}`);
  expect(reviewer.prompts()[0]).not.toContain(fakeToken);
  expect(readFileSync(join(pr.pullRequest, "reviews/1/diff.patch"), "utf8")).not.toContain(fakeToken);
  expect(existsSync(join(pr.pullRequest, "reviews/1/anchors.md"))).toBe(false);
});

test("a panel stops before saving prompts with a credential-shaped path", async () => {
  const pr = await checkout();
  await pr.commit(`notes-${fakeToken}.txt`, "notes\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\n");

  const error = await pr.hedge("review").then(() => "", (error: Error) => error.message);
  expect(error).toContain("A changed path matches the secret guard (GitHub token)");
  expect(error).not.toContain(fakeToken);
  expect(existsSync(join(pr.pullRequest, "reviews/1/lenses"))).toBe(false);
  expect(reviewer.prompts()).toEqual([]);
});

test("the judge gets the marked diff", async () => {
  const pr = await tokenCheckout();
  await reviewHead(pr);
  const judge = fakeModel(pr, "JUDGE", verdict());

  expect((await pr.hedge("gate")).code).toBe(0);

  expect(judge.prompts()[0]).toContain(`+${masked}`);
  expect(judge.prompts()[0]).not.toContain(fakeToken);
});

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateGit } from "../../src/testing/git.ts";
import { answerFixed, checkout, cleanFixtures, productionMajor, reviewHead, type Checkout } from "../pull-requests/lib/proof-testing.ts";
import { guard } from "./hooks/guards.ts";

isolateGit();
afterAll(cleanFixtures);

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function refusal(pr: Checkout, command: string, cwd = pr.repository, home = pr.home) {
  const root = mkdtempSync(join(tmpdir(), "push-round-root-"));
  roots.push(root);
  return guard({ tool_name: "Bash", tool_input: { command }, cwd }, home, root)?.hookSpecificOutput.permissionDecisionReason;
}

async function reviewing(pr: Checkout) {
  await pr.commit("feature.txt", "new\n");
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

function takesMainPushes(home: string) {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.main-push-repos": "example/product" }));
}

const major = productionMajor("feature.txt:1", "new");

describe("a push of a branch whose pull request is in a review round", () => {
  test("is refused while the round has no findings yet, and the refusal says how to finish it", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    const denied = refusal(pr, "git push origin feature");
    expect(denied).toContain(`review round 1 of example/product#42 on ${head.slice(0, 12)} has no findings yet`);
    expect(denied).toContain("hedge proof review --wait --repo example/product --pr 42 --round 1");
    expect(denied).toContain(`hedge proof review-finish --repo example/product --pr 42 --commit ${head} --round 1`);
    expect(denied).toContain("push once");
  });

  test("is refused while a blocker or major finding is unanswered, and passes once the round answers it", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    await reviewHead(pr, major + "- blocker | feature.txt:1 | the greeting is lost | anchor: new\n- minor | feature.txt:1 | a name\n");
    await pr.commit("feature.txt", "fixed\n");
    expect(refusal(pr, "git push origin feature")).toContain("review round 1 of example/product#42 on");
    expect(refusal(pr, "git push origin feature")).toContain("leaves findings 1, 2 unanswered");
    expect(refusal(pr, "git push origin feature")).toContain("hedge proof respond --repo example/product --pr 42 --round 1");
    await answerFixed(pr, "1", 2);
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("passes when the round found only minor and nit findings, which need no answer", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    await reviewHead(pr, "- minor | feature.txt:1 | a name\n- nit | feature.txt:1 | a word\n");
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  describe("on a checkout whose round runs", () => {
    let running: Checkout;
    beforeAll(async () => {
      running = await checkout();
      await reviewing(running);
      await running.git("remote", "add", "fork", "https://github.com/someone/product.git");
      takesMainPushes(running.home);
      writeFileSync(join(running.repository, ".git/gh-stack"), JSON.stringify({ stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feature", pullRequest: { merged: false } }] }] }));
    });

    test.each([
      ["a bare push", "git push"],
      ["a push of HEAD to the branch", "git push origin HEAD:refs/heads/feature"],
      ["a leased push", "git push --force-with-lease origin feature"],
      ["a push after another command", "true; git push origin feature"],
      ["a push chained after a commit", "git commit -q --allow-empty -m more && git push origin feature"],
      ["a push through git -C", "git -C REPO push origin feature"],
      ["a push after a cd", "cd REPO && git push origin feature"],
      ["a push through --git-dir", "git --git-dir=REPO/.git push origin feature"],
      ["a wildcard push", "git push origin 'refs/heads/feat*:refs/heads/feat*'"],
      ["a push of a branch the same command makes from the reviewed head", "git branch later && git push origin later"],
      ["a push to a fork", "git push fork feature"],
      ["a matching push", "git push origin :"],
      ["a gh stack push of a stack that holds the branch", "gh stack push"],
      ["a gh stack push to another remote", "gh stack push --remote fork"],
    ])("refuses %s", (_, command) => {
      const at = command.includes("REPO") ? "/" : running.repository;
      expect(refusal(running, command.replaceAll("REPO", running.repository), at)).toContain("review round 1 of example/product#42");
    });

    test.each([
      ["a dry run", "git push --dry-run origin feature"],
      ["a push of a branch without the reviewed commit", "git push origin main:refs/heads/other"],
      ["a delete of a remote branch", "git push origin --delete old"],
      ["a delete through an empty source", "git push origin :old"],
    ])("passes %s", (_, command) => {
      expect(refusal(running, command)).toBeUndefined();
    });

    test("passes on a machine that keeps no proof", () => {
      const home = mkdtempSync(join(tmpdir(), "push-round-home-"));
      roots.push(home);
      expect(refusal(running, "git push origin feature", running.repository, home)).toBeUndefined();
    });
  });

  test("refuses a matching push from another branch, which still sends the reviewed one", async () => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("checkout", "-q", "main");
    takesMainPushes(pr.home);
    expect(refusal(pr, "git -c push.default=matching push origin")).toContain("review round 1 of example/product#42");
  });

  test("refuses a push of the reviewed branch after its reviewed commit was amended away", async () => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("commit", "-q", "--amend", "-m", "Amended");
    expect(refusal(pr, "git push --force-with-lease origin feature")).toContain("review round 1 of example/product#42");
  });

  test("refuses when the reviewed commit is only on a branch other than the one the remote's HEAD names", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    await pr.git("update-ref", "refs/remotes/origin/master", head);
    await pr.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(refusal(pr, "git push origin feature")).toContain("review round 1 of example/product#42");
  });

  test("refuses a push it cannot check because the proof ledger cannot be read", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const ledger = join(pr.home, ".local/state/hedge/proof/example");
    chmodSync(ledger, 0o000);
    try { expect(refusal(pr, "git push origin feature")).toContain("could not check it (cannot read"); }
    finally { chmodSync(ledger, 0o700); }
  });

  test("passes once the reviewed commit is on the default branch, so an old round never holds later work", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    await pr.git("update-ref", "refs/remotes/origin/main", head);
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });
});

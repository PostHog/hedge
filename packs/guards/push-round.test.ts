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
      await running.git("remote", "add", "upstream", "ssh://git@ssh.github.com:443/example/product.git");
      await running.git("update-ref", "refs/remotes/origin/feature", "HEAD");
      await running.git("tag", "v1", "main");
      await running.git("tag", "tag", "main");
      await running.git("remote", "add", "elsewhere", "ssh://git@notgithub.com:443/example/product.git");
      await running.git("remote", "add", "mirror", "https://gitlab.example/github.com/example/product.git");
      takesMainPushes(running.home);
      writeFileSync(join(running.repository, ".git/gh-stack"), JSON.stringify({ stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feature", pullRequest: { merged: false } }] }] }));
    });

    test.each([
      ["a bare push", "git push"],
      ["a push of HEAD to the branch", "git push origin HEAD:refs/heads/feature"],
      ["a push of another branch onto the pull request's branch", "git push origin main:feature"],
      ["a leased push", "git push --force-with-lease origin feature"],
      ["a push after another command", "true; git push origin feature"],
      ["a push chained after a commit", "git commit -q --allow-empty -m more && git push origin feature"],
      ["a push through git -C", "git -C REPO push origin feature"],
      ["a push after a cd", "cd REPO && git push origin feature"],
      ["a push through --git-dir", "git --git-dir=REPO/.git push origin feature"],
      ["a wildcard push", "git push origin 'refs/heads/feat*:refs/heads/feat*'"],
      ["a matching push of a branch the remote has", "git push origin :"],
      ["a gh stack push of a stack that holds the branch", "gh stack push"],
      ["a push of a tag and the branch", "git push origin tag tag feature"],
      ["a push through GitHub's SSH port", "git push upstream feature"],
    ])("refuses %s", (_, command) => {
      const at = command.includes("REPO") ? "/" : running.repository;
      expect(refusal(running, command.replaceAll("REPO", running.repository), at)).toContain("review round 1 of example/product#42");
    });

    test.each([
      ["a dry run", "git push --dry-run origin feature"],
      ["a push to another branch", "git push origin main:refs/heads/other"],
      ["a new branch that no pull request has", "git branch later && git push origin later"],
      ["a tag", "git push origin tag v1"],
      ["a delete of the pull request's branch", "git push origin --delete feature"],
      ["a delete through an empty source", "git push origin :feature"],
      ["a push of the branch to a repository the pull request does not live in", "git push fork feature"],
      ["a gh stack push to a repository the pull request does not live in", "gh stack push --remote fork"],
      ["a push to a host that only ends in github.com", "git push elsewhere feature"],
      ["a push to a host whose path names github.com", "git push mirror feature"],
    ])("passes %s", (_, command) => {
      expect(refusal(running, command)).toBeUndefined();
    });

    test("passes on a machine that keeps no proof", () => {
      const home = mkdtempSync(join(tmpdir(), "push-round-home-"));
      roots.push(home);
      expect(refusal(running, "git push origin feature", running.repository, home)).toBeUndefined();
    });
  });

  test("refuses a matching push from another branch only once the remote has the pull request's branch", async () => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("checkout", "-q", "main");
    takesMainPushes(pr.home);
    expect(refusal(pr, "git -c push.default=matching push origin")).toBeUndefined();
    await pr.git("update-ref", "refs/remotes/origin/feature", "feature");
    expect(refusal(pr, "git -c push.default=matching push origin")).toContain("review round 1 of example/product#42");
  });

  test("refuses a push of the reviewed branch after its reviewed commit was amended away", async () => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("commit", "-q", "--amend", "-m", "Amended");
    expect(refusal(pr, "git push --force-with-lease origin feature")).toContain("review round 1 of example/product#42");
  });

  test("holds the pull request's branch on GitHub, not the local branch the review ran on", async () => {
    const pr = await checkout();
    await pr.git("checkout", "-q", "-b", "work");
    await reviewing(pr);
    await pr.git("commit", "-q", "--amend", "-m", "Amended");
    expect(refusal(pr, "git push --force-with-lease origin work:feature")).toContain("review round 1 of example/product#42");
    expect(refusal(pr, "git push origin work")).toBeUndefined();
  });

  test("holds a pull request from a fork on the fork, where its branch lives", async () => {
    const pr = await checkout();
    await pr.git("remote", "add", "fork", "https://github.com/someone/product.git");
    pr.pullRequestState({ headRepository: "someone/product" });
    await reviewing(pr);
    expect(refusal(pr, "git push fork feature")).toContain("review round 1 of example/product#42");
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("holds a branch whose name has characters beyond letters, digits and dashes", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "fix+ci" });
    await reviewing(pr);
    expect(refusal(pr, "git push origin HEAD:fix+ci")).toContain("review round 1 of example/product#42");
  });

  test("reserves no round when GitHub does not name the pull request's head, so no push is held by a guess", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    pr.pullRequestState({ headRef: "" });
    await expect(pr.hedge("review-start", "--scope", "full")).rejects.toThrow("GitHub did not name the head branch of example/product#42");
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("refuses a push it cannot check because the round names a branch Git does not allow", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "fix@{ci" });
    await reviewing(pr);
    expect(refusal(pr, "git push origin feature")).toContain("could not check it");
  });

  test("holds a branch named @, which Git allows", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "@" });
    await reviewing(pr);
    expect(refusal(pr, "git push origin HEAD:@")).toContain("review round 1 of example/product#42");
  });

  test("passes once a round whose branch Git does not allow is answered", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "fix@{ci" });
    await pr.commit("feature.txt", "new\n");
    await reviewHead(pr, "- minor | feature.txt:1 | a name\n");
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("skips an empty push remote, as gh stack does, before the stack's saved remote", async () => {
    const pr = await checkout();
    await pr.git("remote", "add", "fork", "https://github.com/someone/product.git");
    await pr.git("config", "gh-stack.remote", "fork");
    await pr.git("config", "branch.feature.pushRemote", "");
    await pr.git("config", "branch.feature.remote", "origin");
    pr.pullRequestState({ headRepository: "someone/product" });
    await reviewing(pr);
    writeFileSync(join(pr.repository, ".git/gh-stack"), JSON.stringify({ stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feature", pullRequest: { merged: false } }] }] }));
    expect(refusal(pr, "gh stack push")).toBeUndefined();
    expect(refusal(pr, "gh stack push --remote fork")).toContain("review round 1 of example/product#42");
  });

  test("checks a gh stack push against the push remote Git picks before the stack's saved remote", async () => {
    const pr = await checkout();
    await pr.git("remote", "add", "fork", "https://github.com/someone/product.git");
    await pr.git("config", "gh-stack.remote", "fork");
    await pr.git("config", "remote.pushDefault", "origin");
    await reviewing(pr);
    writeFileSync(join(pr.repository, ".git/gh-stack"), JSON.stringify({ stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feature", pullRequest: { merged: false } }] }] }));
    expect(refusal(pr, "gh stack push")).toContain("review round 1 of example/product#42");
  });

  test("holds a gh stack push to the remote the stack saved, when the branch names none", async () => {
    const pr = await checkout();
    await pr.git("remote", "add", "fork", "https://github.com/someone/product.git");
    await pr.git("config", "gh-stack.remote", "fork");
    pr.pullRequestState({ headRepository: "someone/product" });
    await reviewing(pr);
    writeFileSync(join(pr.repository, ".git/gh-stack"), JSON.stringify({ stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feature", pullRequest: { merged: false } }] }] }));
    expect(refusal(pr, "gh stack push")).toContain("review round 1 of example/product#42");
  });

  test("refuses a push it cannot check because the proof ledger of its repository cannot be read", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const ledger = join(pr.home, ".local/state/hedge/proof/example/product/42/reviews");
    chmodSync(ledger, 0o000);
    try { expect(refusal(pr, "git push origin feature")).toContain("could not check it (cannot read"); }
    finally { chmodSync(ledger, 0o700); }
  });

  test("passes when only the proof of another repository is damaged, or sits in a directory that names no repository", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    const proof = join(pr.home, ".local/state/hedge/proof");
    const damaged = join(proof, "other/thing/7/reviews/1");
    mkdirSync(damaged, { recursive: true });
    writeFileSync(join(damaged, "round.json"), "not json");
    const strange = join(proof, "$(touch x)/product/42/reviews/1");
    mkdirSync(strange, { recursive: true });
    writeFileSync(join(strange, "round.json"), JSON.stringify({ commit: head, pullHead: { repository: "example/product", branch: "main" } }));
    expect(refusal(pr, "git push origin main:refs/heads/other")).toBeUndefined();
    takesMainPushes(pr.home);
    expect(refusal(pr, "git push origin main")).toBeUndefined();
  });
});

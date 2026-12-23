import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateGit } from "../../src/testing/git.ts";
import { answerFixed, checkout, cleanFixtures, overrideRound, productionMajor, type Checkout } from "../pull-requests/lib/proof-testing.ts";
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

async function reviewHead(pr: Checkout, findings: string) {
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), findings);
  expect((await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

function takesMainPushes(home: string) {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.main-push-repos": "example/product" }));
}

const major = productionMajor("feature.txt:1", "new");

describe("a push of a branch whose pull request is in a review round", () => {
  test("is refused while the round has no findings yet, and passes once the command the refusal names saves them", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    const denied = refusal(pr, "git push origin feature");
    expect(denied).toContain(`review round 1 of example/product#42 on ${head.slice(0, 12)} has no findings yet`);
    expect(denied).toContain(`hedge proof review-finish --repo example/product --pr 42 --commit ${head} --round 1 --reviewer <model> <findings.md>`);
    expect(denied).not.toContain("--wait");
    expect(denied).toContain("push once");
    writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
    expect((await pr.hedge("review-finish", "--commit", head, "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("tells a panel round to wait for its reviewers, and passes once the wait it names saves their findings", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    await pr.hedge("require", "--none", "--reason", "docs only");
    pr.env.HEDGE_PROOF_REVIEWER_MODEL = "gpt-6.1-sol";
    pr.env.HEDGE_PROOF_REVIEWER = "cat > /dev/null; printf 'FINDINGS:\\n(none)\\nCOVERED: feature.txt\\n'";
    const wait = "hedge proof review --wait --repo example/product --pr 42 --round 1`";
    pr.panel.lostWorkers = true;
    expect((await pr.hedge("review", "--lens", "correctness")).code).toBe(0);
    const denied = refusal(pr, "git push origin feature");
    expect(denied).toContain(wait);
    expect(denied).not.toContain("review-finish");
    pr.panel.lostWorkers = false;
    pr.panel.onPause = async () => {};
    expect((await pr.hedge("review", "--wait", "--round", "1")).code).toBe(0);
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("tells a final-read panel to wait for its reviewers", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    const reviewed = await reviewHead(pr, "No findings.\n");
    await pr.commit("feature.txt", "newer\n");
    await pr.hedge("require", "--none", "--reason", "docs only");
    pr.env.HEDGE_PROOF_REVIEWER_MODEL = "gpt-6.1-sol";
    pr.env.HEDGE_PROOF_REVIEWER = "cat > /dev/null; printf 'FINDINGS:\\n(none)\\nCOVERED: feature.txt\\n'";
    pr.panel.lostWorkers = true;
    expect((await pr.hedge("review", "--scope", "final", "--base", reviewed, "--lens", "correctness", ...overrideRound(pr))).code).toBe(0);
    const denied = refusal(pr, "git push origin feature");
    expect(denied).toContain("hedge proof review --wait --repo example/product --pr 42 --round final-1`");
    expect(denied).not.toContain("review-finish");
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

  test("names the final read it holds on, and passes once that read's findings are saved", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    const reviewed = await reviewHead(pr, "No findings.\n");
    const head = await pr.commit("feature.txt", "newer\n");
    expect((await pr.hedge("review-start", "--scope", "final", "--base", reviewed)).code).toBe(0);
    expect(refusal(pr, "git push origin feature")).toContain("--round final-1 --reviewer <model> <findings.md>");
    writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
    expect((await pr.hedge("review-finish", "--commit", head, "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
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
      await running.git("update-ref", "refs/remotes/origin/feature", "HEAD");
      await running.git("tag", "v1", "main");
      await running.git("tag", "tag", "main");
      await running.git("remote", "add", "elsewhere", "ssh://git@notgithub.com:443/example/product.git");
      await running.git("remote", "add", "lookalike", "https://evilgithub.com/example/product.git");
      await running.git("remote", "add", "helper", "https::https://github.com/example/product.git");
      await running.git("remote", "add", "double-slash", "https://github.com//example/product.git");
      await running.git("remote", "add", "file-url", "file://github.com/example/product.git");
      await running.git("remote", "add", "scp-mirror", "git.example.org:releases::mirror@github.com/example/product.git");
      await running.git("remote", "add", "ssh-port", "ssh://git@github.com:22/example/product.git");
      await running.git("remote", "add", "scp", "git@github.com:example/product.git");
      await running.git("remote", "add", "userinfo", "https://name:sample::value@github.com/example/product.git");
      await running.git("remote", "add", "helper-user", "custom::git@github.com/example/product.git");
      await running.git("remote", "add", "helper-ext", "ext::github.com/example/product.git");
      await running.git("remote", "add", "mirror", "https://git.example.org/mirrors/github.com/example/product.git");
      await running.git("remote", "add", "unknown-scheme", "gitx://github.com/example/product.git");
      await running.git("remote", "add", "triple-slash", "https://github.com///example/product.git");
      await running.git("remote", "add", "scp-short", "git@github.com:product.git");
      await running.git("remote", "add", "upper-file", "FILE://github.com/example/product.git");
      await running.git("remote", "add", "helper-other", "https::https://github.com/someone-else/product.git");
      takesMainPushes(running.home);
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
      ["a push of a tag and the branch", "git push origin tag tag feature"],
      ["a push to GitHub whose user part holds ::", "git push userinfo feature"],
      ["a push to GitHub over ssh with a port", "git push ssh-port feature"],
      ["a push to GitHub in scp form", "git push scp feature"],
      ["a push to GitHub whose path starts with two slashes", "git push double-slash feature"],
      ["a push through Git's https:: helper form, which reaches GitHub", "git push helper feature"],
      ["a push through a remote helper the guard cannot place", "git push helper-ext feature"],
      ["a push through a remote helper whose address has a user", "git push helper-user feature"],
      ["a push over a transport the guard cannot place", "git push unknown-scheme feature"],
      ["a wildcard push of every ref", "git push origin 'refs/*:refs/*'"],
      ["a push to a GitHub path with three slashes, which the guard cannot read", "git push triple-slash feature"],
      ["a push to a GitHub address in scp form whose path names no owner", "git push scp-short feature"],
      ["a push to an upper-case FILE:// URL, which Git sends to a helper", "git push upper-file feature"],
      ["a push through Git's https:: helper form, whatever repository its URL names", "git push helper-other feature"],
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
      ["a push to a host that only ends in github.com", "git push elsewhere feature"],
      ["a push to a host whose name ends in github.com, at the pull request's path", "git push lookalike feature"],
      ["a push to another host whose path names github.com", "git push mirror feature"],
      ["a push in scp form to another host whose path names github.com", "git push scp-mirror feature"],
      ["a push to a file:// URL, whose host Git ignores", "git push file-url feature"],
      ["a push of the branch to a tag ref", "git push origin feature:refs/tags/v2"],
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

  test("reviews a pull request whose head fork was deleted, and holds a push of its branch to any repository", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRepository: null });
    await reviewing(pr);
    await pr.git("remote", "add", "other", "git@github.com:someone/elsewhere.git");
    expect(refusal(pr, "git push origin feature")).toContain("review round 1 of example/product#42");
    expect(refusal(pr, "git push other feature")).toContain("review round 1 of example/product#42");
    expect(refusal(pr, "git push origin HEAD:refs/heads/another")).toBeUndefined();
  });

  test("refuses to review a pull request whose head repository GitHub names with an empty name", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRepository: "" });
    await pr.commit("feature.txt", "new\n");
    await expect(pr.hedge("review-start", "--scope", "full")).rejects.toThrow("GitHub did not name the head branch of example/product#42");
  });

  test("holds no push for a round an earlier Hedge started, which names no head branch", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const round = join(pr.home, ".local/state/hedge/proof/example/product/42/reviews/1/round.json");
    const { pullHead: _, ...earlier } = JSON.parse(readFileSync(round, "utf8"));
    writeFileSync(round, JSON.stringify(earlier));
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("reserves no round when GitHub does not name the pull request's head, so no push is held by a guess", async () => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    pr.pullRequestState({ headRef: "" });
    await expect(pr.hedge("review-start", "--scope", "full")).rejects.toThrow("GitHub did not name the head branch of example/product#42");
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("passes a push of a tag that shares its name with the pull request's branch, and holds a push to the branch", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "release" });
    await reviewing(pr);
    await pr.git("tag", "release", "main");
    expect(refusal(pr, "git push origin release")).toBeUndefined();
    expect(refusal(pr, "git push origin HEAD:release")).toContain("review round 1 of example/product#42");
  });

  test("refuses a push of @ beside a tag named @, since Git still pushes the checked-out branch", async () => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("update-ref", "refs/tags/@", "main");
    expect(refusal(pr, "git push origin @")).toContain("review round 1 of example/product#42");
  });

  test.each(["@", "HEAD"])("passes a push of %s beside a tag named HEAD, which Git pushes in place of the branch", async (name) => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("update-ref", "refs/tags/HEAD", "main");
    expect(refusal(pr, `git push origin ${name}`)).toBeUndefined();
  });

  test.each([["@", "HEAD"], ["HEAD", "HEAD"], ["release", "release"], ["tag release", "release"], ["refs/tags/release", "release"]])("refuses a push of %s through a symbolic tag %s that names the pull request's branch, which Git updates", async (spec, tag) => {
    const pr = await checkout();
    await reviewing(pr);
    await pr.git("symbolic-ref", `refs/tags/${tag}`, "refs/heads/feature");
    expect(refusal(pr, `git push origin ${spec}`)).toContain("review round 1 of example/product#42");
  });

  test("passes a push to a tag ref that a branch of the same name would have, and holds that branch", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "refs/tags/release" });
    await reviewing(pr);
    expect(refusal(pr, "git push origin HEAD:refs/tags/release")).toBeUndefined();
    expect(refusal(pr, "git push origin HEAD:refs/heads/refs/tags/release")).toContain("review round 1 of example/product#42");
    await pr.git("update-ref", "refs/heads/refs/tags/release", "HEAD");
    expect(refusal(pr, "git push origin refs/tags/release")).toContain("review round 1 of example/product#42");
    await pr.git("update-ref", "refs/tags/release", "main");
    expect(refusal(pr, "git push origin 'refs/tags/*:refs/tags/*'")).toBeUndefined();
    expect(refusal(pr, "git push origin refs/tags/release")).toBeUndefined();
    await pr.git("update-ref", "refs/remotes/origin/refs/tags/release", "HEAD");
    for (const spec of ["refs/tags/release", "HEAD:refs/tags/release"]) expect(refusal(pr, `git push origin ${spec}`)).toContain("review round 1 of example/product#42");
  });

  test("passes a push of an existing ref outside refs/heads whose name a branch also has, and holds that branch", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "refs/notes/commits" });
    await reviewing(pr);
    await pr.git("update-ref", "refs/notes/commits", "HEAD");
    expect(refusal(pr, "git push origin refs/notes/commits")).toBeUndefined();
    expect(refusal(pr, "git push origin HEAD:refs/heads/refs/notes/commits")).toContain("review round 1 of example/product#42");
    await pr.git("update-ref", "refs/remotes/origin/refs/notes/commits", "HEAD");
    expect(refusal(pr, "git push origin refs/notes/commits")).toContain("review round 1 of example/product#42");
  });

  test.each(["findings.md", "responses.md"])("refuses while the round's %s cannot be read, and names the file", async (file) => {
    const pr = await checkout();
    await pr.commit("feature.txt", "new\n");
    await reviewHead(pr, major);
    await answerFixed(pr, "1", 1);
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
    const path = join(pr.home, ".local/state/hedge/proof/example/product/42/reviews/1", file);
    chmodSync(path, 0o000);
    try { expect(refusal(pr, "git push origin feature")).toContain(`cannot read ${path}`); }
    finally { chmodSync(path, 0o600); }
  });

  test("holds a branch named @, which Git allows", async () => {
    const pr = await checkout();
    pr.pullRequestState({ headRef: "@" });
    await reviewing(pr);
    expect(refusal(pr, "git push origin HEAD:refs/heads/@")).toContain("review round 1 of example/product#42");
  });

  test("skips an open round whose head is malformed, as it skips any record it cannot read", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const round = join(pr.home, ".local/state/hedge/proof/example/product/42/reviews/1/round.json");
    writeFileSync(round, JSON.stringify({ ...JSON.parse(readFileSync(round, "utf8")), pullHead: { repository: "example/product", branch: 7 } }));
    expect(refusal(pr, "git push origin feature")).toBeUndefined();
  });

  test("passes a push when the proof ledger cannot be read", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const ledger = join(pr.home, ".local/state/hedge/proof/example/product/42/reviews");
    chmodSync(ledger, 0o000);
    try { expect(refusal(pr, "git push origin feature")).toBeUndefined(); }
    finally { chmodSync(ledger, 0o700); }
  });

  test("ignores a ledger directory whose name is no repository, so its round never reaches a refusal", async () => {
    const pr = await checkout();
    const head = await reviewing(pr);
    const proof = join(pr.home, ".local/state/hedge/proof");
    const strange = join(proof, "$(touch x)/product/42/reviews/1");
    mkdirSync(strange, { recursive: true });
    writeFileSync(join(strange, "round.json"), JSON.stringify({ commit: head, pullHead: { repository: "example/product", branch: "main" } }));
    takesMainPushes(pr.home);
    expect(refusal(pr, "git push origin main")).toBeUndefined();
  });
});

test("a failed confirmation read an older engine left without findings holds no push", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const head = await reviewHead(pr, "No findings.\n");
  const reviews = join(pr.pullRequest, "reviews");
  const round = JSON.parse(readFileSync(join(reviews, "1", "round.json"), "utf8"));
  mkdirSync(join(reviews, "final-1"), { recursive: true });
  writeFileSync(join(reviews, "final-1", "round.json"), JSON.stringify({ ...round, round: "final", read: 1, scope: "final", base: head, from: head, commit: head, confirmation: true, lastFailure: "the reviewer timed out" }));

  expect(refusal(pr, "git push origin feature")).toBeUndefined();
});

test.each([
  ["a failed final read that was no confirmation read", { lastFailure: "the reviewer timed out" }],
  ["a confirmation read that has not failed", { confirmation: true }],
])("%s holds the push while it has no findings", async (_, left) => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const head = await reviewHead(pr, "No findings.\n");
  const reviews = join(pr.pullRequest, "reviews");
  const round = JSON.parse(readFileSync(join(reviews, "1", "round.json"), "utf8"));
  mkdirSync(join(reviews, "final-1"), { recursive: true });
  writeFileSync(join(reviews, "final-1", "round.json"), JSON.stringify({ ...round, round: "final", read: 1, scope: "final", base: head, from: head, commit: head, ...left }));

  expect(refusal(pr, "git push origin feature")).toContain(`review round final-1 of example/product#42 on ${head.slice(0, 12)} has no findings yet`);
});

describe("a push to a repository whose project workflow is off", () => {
  test("skips only that repository's own review rounds, and only in a plain push from its known clone", async () => {
    const pr = await checkout();
    await reviewing(pr);
    const clone = join(pr.home, "dev/github.com/example/product");
    cpSync(pr.repository, clone, { recursive: true });
    mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(pr.home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.workflow-off-repos": "example/product" }));
    const held = "review round 1 of example/product#42";
    expect(refusal(pr, "git push origin feature", clone)).toBeUndefined();
    expect(refusal(pr, "git push origin feature")).toContain(held);
    expect(refusal(pr, "git status && git push origin feature", clone)).toContain(held);
    const proof = join(pr.home, ".local/state/hedge/proof");
    cpSync(join(proof, "example/product"), join(proof, "upstream/product"), { recursive: true });
    expect(refusal(pr, "git push origin feature", clone)).toContain("review round 1 of upstream/product#42");
  });
});

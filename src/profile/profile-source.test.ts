import { afterEach, describe, expect, test } from "bun:test";
import { git, tempDirs } from "../testing/git.ts";
import { anchoredProfileSource, profileSourceOf } from "./profile-source.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function checkout(url: string, branch = "main") {
  const repo = temp.make("profile-");
  git(repo, "init", "-q", "-b", branch);
  git(repo, "remote", "add", "origin", url);
  git(repo, "config", `branch.${branch}.remote`, "origin");
  git(repo, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  return repo;
}

describe("the profile's trust anchor", () => {
  test("keeps the exact fetch address, and names none for an address Git would fetch from elsewhere, such as one with an account, a fragment, or a query", () => {
    expect(profileSourceOf("https://git.example/team/p.git", "main")).toEqual({ repoKey: "https://git.example/team/p", destination: "https://git.example/team/p.git", branch: "main" });
    expect(profileSourceOf("git@github.com:Me/Profile.git", "main")).toEqual({ repoKey: "github:me/profile", destination: "github:me/profile", branch: "main" });
    expect(profileSourceOf("https://someone@git.example/team/p", "main")).toEqual({ repoKey: "https://someone@git.example/team/p", branch: "main" });
    expect(profileSourceOf("ssh://git@git.example/team/p#x", "main")).not.toHaveProperty("destination");
    expect(profileSourceOf("https://git.example/team/p?x=1", "main")).not.toHaveProperty("destination");
  });

  test("a saved record with a fetch address wins over the checkout", async () => {
    const saved = { repoKey: "https://git.example/team/p", destination: "https://git.example/team/p", branch: "main" };
    expect(await anchoredProfileSource(saved, checkout("https://git.example/other/q"))).toEqual(saved);
  });

  test("an older GitHub or local record is its own fetch address, whatever branch the checkout tracks", async () => {
    for (const repoKey of ["github:me/profile", "/srv/git/profile.git"]) {
      const older = { repoKey, branch: "main" };
      expect(await anchoredProfileSource(older, checkout("https://git.example/other/q", "scratch"))).toEqual({ ...older, destination: repoKey });
    }
  });

  test("an older record of another host takes the checkout's fetch address only when the checkout is still the same repository and branch", async () => {
    const older = { repoKey: "https://git.example/team/p", branch: "main" };
    expect(await anchoredProfileSource(older, checkout("https://git.example/team/p.git"))).toEqual({ ...older, destination: "https://git.example/team/p.git" });
    expect(await anchoredProfileSource(older, checkout("https://git.example/other/q"))).toEqual(older);
    expect(await anchoredProfileSource(older, checkout("https://git.example/team/p", "contrib"))).toEqual(older);
    expect(await anchoredProfileSource(undefined, checkout("https://git.example/team/p"))).toEqual({ ...older, destination: "https://git.example/team/p" });
  });
});

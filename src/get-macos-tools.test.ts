import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getShHarness, onLinuxHost } from "./testing/get-sh.ts";
import { bunUrl, expectJobs, ghUrl, launchd, macBox, releases, serveRelease, standInBun, toolsRefused, toolsStop } from "./testing/get-sh-mac.ts";

const { sandbox, getSh } = getShHarness();

describe("get.sh tools step on macOS", () => {
  const downloads = (calls: string) => [...calls.matchAll(/^curl .*?(https:\/\/\S+[.]zip)(?: |$)/gm)].map((match) => match[1]);

  for (const [chip, why, release] of [["apple", "on Apple silicon", releases.arm64], ["intel", "on an Intel Mac", releases.x86_64], ["rosetta", "in a Rosetta shell on Apple silicon, where uname -m says x86_64", releases.arm64]] as const) {
    onLinuxHost(`${why}, installs the ${release.gh} gh and the ${release.bun} Bun from their pinned releases, with no Homebrew and no sudo`, () => {
      const box = macBox(sandbox, { chip, gh: false, bun: false });
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      expect(result.code).toBe(0);
      expect(downloads(result.calls)).toEqual([ghUrl(release.gh), bunUrl(release.bun)]);
      expect(readFileSync(join(box.home, ".local/bin/gh"), "utf8")).toContain(`stand-in for ${release.gh})`);
      expect(readFileSync(join(box.home, ".bun/bin/bun"), "utf8")).toBe(standInBun);
      expect(result.calls).not.toMatch(/^(brew|sudo|installer|open) /m);
    });
  }

  for (const [tools, why, stop] of [
    ["missing", "without the Command Line Tools", toolsStop],
    ["without git", "when xcode-select names a developer folder without git and macOS refuses to install the tools again", toolsRefused],
  ] as const) {
    onLinuxHost(`${why}, asks macOS to install them, stops with what to do, and never runs Apple's git shim`, () => {
      const box = macBox(sandbox, { tools, gh: false, bun: false });
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      expect(result.code).toBe(1);
      expect(result.output).toBe(stop);
      expect(result.calls).toContain("xcode-select --install\n");
      expect(result.calls).not.toMatch(/^(git|curl|bun|sleep) /m);
      expect(existsSync(join(box.home, ".local/bin"))).toBe(false);
    });
  }

  onLinuxHost("with gh on PATH, downloads no gh and installs none", () => {
    const box = macBox(sandbox, { bun: false });
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(downloads(result.calls)).toEqual([bunUrl(releases.arm64.bun)]);
    expect(existsSync(join(box.home, ".local/bin/gh"))).toBe(false);
  });

  for (const [what, place] of [
    ["a folder", (path: string) => mkdirSync(path, { recursive: true })],
    ["a file that does not run", (path: string) => writeFileSync(path, "my own wrapper\n")],
  ] as const) {
    onLinuxHost(`with ${what} at ~/.local/bin/gh, stops before any download and leaves it as it was`, () => {
      const box = macBox(sandbox, { gh: false, bun: false });
      const gh = join(box.home, ".local/bin/gh");
      mkdirSync(join(box.home, ".local/bin"), { recursive: true });
      place(gh);
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      expect(result.code).toBe(1);
      expect(result.output).toEndWith("Hedge: the file at ~/.local/bin/gh is in the way: it is not a gh that runs. Move it aside, then run the same command again.\n");
      expect(result.calls).not.toMatch(/^curl /m);
      if (what === "a folder") expect(readdirSync(gh)).toEqual([]);
      else expect(readFileSync(gh, "utf8")).toBe("my own wrapper\n");
    });
  }

  onLinuxHost("stops on a gh download that does not match the pinned checksum, and installs no gh", () => {
    const box = macBox(sandbox, { gh: false });
    serveRelease(box, undefined, ghUrl(releases.arm64.gh), `${releases.arm64.gh}/bin/gh`, "#!/bin/sh\necho changed\n", releases.arm64.ghSum);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toEndWith("Hedge: gh checksum mismatch.\n");
    expect(existsSync(join(box.home, ".local/bin/gh"))).toBe(false);
  });

  onLinuxHost("in a clean home and no SHELL, installs gh, Bun and hedge, and puts them on the zsh login PATH in ~/.zprofile", () => {
    const box = macBox(sandbox, { gh: false, bun: false });
    launchd(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(readdirSync(join(box.home, ".local/bin")).sort()).toEqual(["gh", "hedge"]);
    expect(readdirSync(join(box.home, ".bun/bin"))).toEqual(["bun"]);
    expect(readFileSync(join(box.home, ".zprofile"), "utf8")).toBe('export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH" # Added by Hedge\n');
    expect(existsSync(join(box.home, ".profile"))).toBe(false);
    expect(result.output).toContain("Hedge: Open a new terminal to use hedge. ~/.zprofile now puts ~/.local/bin and ~/.bun/bin on your PATH.\n");
  });

  onLinuxHost("a second run downloads nothing again and leaves gh, Bun and ~/.zprofile as they were", () => {
    const box = macBox(sandbox, { gh: false, bun: false });
    launchd(box);
    expect(getSh(box, ["--ref", "v0.1.0", "--install-only"]).code).toBe(0);
    const installed = [".local/bin/gh", ".bun/bin/bun", ".zprofile"].map((file) => readFileSync(join(box.home, file), "utf8"));
    rmSync(box.log);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(downloads(result.calls)).toEqual([]);
    expect(result.output).not.toContain("Open a new terminal");
    expect([".local/bin/gh", ".bun/bin/bun", ".zprofile"].map((file) => readFileSync(join(box.home, file), "utf8"))).toEqual(installed);
  });

  onLinuxHost("leaves a Mac that runs only the current Hedge's jobs as it is, and installs", () => {
    const box = macBox(sandbox, { gh: false, bun: false });
    const jobs = launchd(box);
    mkdirSync(jobs.agents, { recursive: true });
    for (const label of ["dev.hedge.update", "dev.hedge.worktree-prune"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
    writeFileSync(jobs.loaded, "dev.hedge.update\ndev.hedge.worktree-prune\n");
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("launchd job");
    expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
    expectJobs(jobs, { loaded: ["dev.hedge.update", "dev.hedge.worktree-prune"], off: [] }, ["dev.hedge.update", "dev.hedge.worktree-prune"]);
    expect(readdirSync(join(box.home, ".local/bin")).sort()).toEqual(["gh", "hedge"]);
  });
});

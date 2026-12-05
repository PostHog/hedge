import { describe, expect } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getShHarness, onLinuxHost } from "./testing/get-sh.ts";
import { earlierJobs, expectJobs, launchd, macBox } from "./testing/get-sh-mac.ts";
import { legacyPaths } from "./legacy.ts";

const { sandbox, getSh } = getShHarness();
const madeDir = (box: { home: string }, path: string) => (mkdirSync(join(box.home, path), { recursive: true }), join(box.home, path));
const listHome = (home: string) => readdirSync(home, { recursive: true }).map(String).sort();

describe("get.sh on macOS", () => {
  const fleetStop = "Hedge: Hedge does not move an earlier Fleet on a Mac yet, so get.sh installed nothing here. To set up Hedge on a Linux machine instead, follow https://posthog.github.io/hedge/#start";

  onLinuxHost("on a Mac without an earlier Fleet, installs the engine and hedge, and installs no T3 Code and no Linux gh", () => {
    const box = macBox(sandbox);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("t3 installer");
    expect(result.calls).not.toMatch(/releases[.]atom|t3[.]codes|cli\/cli\/releases|linux/);
    expect(result.calls).toContain("bun install ran in");
    expect(readFileSync(join(box.home, ".local/bin/hedge"), "utf8")).toContain(join(box.home, ".local/share/hedge/engine/hedge"));
    expect(existsSync(join(box.home, ".local/bin/t3"))).toBe(false);
  });

  onLinuxHost("on a Mac where Fleet's files appear after the Fleet check, installs Hedge and copies, relinks and applies nothing of Fleet", () => {
    const box = macBox(sandbox);
    const fleetProfile = join(box.home, ".config/fleet/profile");
    const fleetLauncher = `#!/bin/sh\n# Fleet\nexec sh '${join(box.home, ".local/share/fleet/engine")}/fleet' "$@"\n`;
    const prepared = join(box.root, "fleet-later");
    mkdirSync(prepared);
    writeFileSync(join(prepared, "fleet"), fleetLauncher);
    box.stub("xcode-select", `[ "$1" = -p ] || exit 1
mkdir -p "${fleetProfile}" "$HOME/.local/bin"
[ -e "${fleetProfile}/hedge.json" ] || echo '{}' > "${fleetProfile}/hedge.json"
[ -e "$HOME/.local/bin/fleet" ] || cp "${join(prepared, "fleet")}" "$HOME/.local/bin/fleet"
echo "${join(box.root, "CommandLineTools")}"`);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(readFileSync(join(box.home, ".local/bin/fleet"), "utf8")).toBe(fleetLauncher);
    expect(readdirSync(join(box.home, ".config"), { recursive: true }).sort()).toEqual(["fleet", "fleet/profile", "fleet/profile/hedge.json"]);
    expect(existsSync(join(box.home, ".local/share/hedge/profile"))).toBe(false);
    expect(existsSync(join(box.home, ".local/state/hedge/fleet-apply-pending"))).toBe(false);
  });

  onLinuxHost("on a Mac without an earlier Fleet, --dry-run installs the engine, runs no setup, and names no Fleet step", () => {
    const box = macBox(sandbox);
    const result = getSh(box, ["--ref", "v0.1.0", "--", "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("Hedge: A preview without --profile runs no setup.");
    expect(result.output).not.toMatch(/Fleet|rename/);
    expect(existsSync(join(box.home, ".config/hedge"))).toBe(false);
  });

  onLinuxHost("on a Mac, runs setup and not the apply of a Fleet copy that an earlier run left pending", () => {
    const box = macBox(sandbox);
    expect(getSh(box, ["--ref", "v0.1.0", "--install-only"]).code).toBe(0);
    mkdirSync(join(box.home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(box.home, ".local/state/hedge/fleet-apply-pending"), "");
    const before = readFileSync(box.log, "utf8").length;
    const calls = getSh(box, ["--ref", "v0.1.0"]).calls.slice(before);
    expect(calls).toMatch(/cli[.]ts setup/);
    expect(calls).not.toMatch(/cli[.]ts (apply|retire-fleet|import-fleet)/);
  });

  onLinuxHost("with an earlier Fleet on the Mac, stops and turns off each of its launchd jobs, leaves the current Hedge's jobs running, keeps every file, installs nothing, and says so", () => {
    const box = macBox(sandbox);
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.output).toBe(
      [
        "Hedge: stopped and turned off the launchd job com.fleet.mcphub of an earlier Fleet, and kept its files.",
        "Hedge: stopped and turned off the launchd job dev.fleet.nightly of an earlier Fleet, and kept its files.",
        fleetStop,
        "",
      ].join("\n"),
    );
    expect(readdirSync(jobs.agents).sort()).toEqual(["com.apple.other.plist", "com.fleet.mcphub.plist", "dev.fleet.nightly.plist", "dev.hedge.update.plist"]);
    expect(readdirSync(box.home).sort()).toEqual(["Library"]);
    expectJobs(jobs, { loaded: ["com.apple.other", "dev.hedge.update"], off: ["com.fleet.mcphub", "dev.fleet.nightly"] }, ["com.apple.other", "dev.hedge.update"]);
  });

  for (const [old] of legacyPaths) {
    onLinuxHost(`with only ~/${old} of an earlier Fleet and none of its jobs, installs nothing, changes no job, says so, and exits 1`, () => {
      const box = macBox(sandbox);
      const jobs = launchd(box);
      mkdirSync(join(box.home, old.startsWith(".ssh/") ? ".ssh" : old), { recursive: true });
      if (old.startsWith(".ssh/")) writeFileSync(join(box.home, old), "");
      writeFileSync(jobs.loaded, "dev.hedge.update\n");
      const before = readdirSync(box.home, { recursive: true }).sort();
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      expect(result.code).toBe(1);
      expect(result.output).toBe(`${fleetStop}\n`);
      expect(readdirSync(box.home, { recursive: true }).sort()).toEqual(before);
      expect(jobs.state()).toEqual({ loaded: ["dev.hedge.update"], off: [] });
    });
  }

  onLinuxHost("with only a Fleet plist that links to nowhere, stops and turns off that job, and installs nothing", () => {
    const box = macBox(sandbox);
    const jobs = launchd(box);
    symlinkSync(join(box.root, "gone.plist"), join(madeDir(box, "Library/LaunchAgents"), "dev.fleet.nightly.plist"));
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.output).toBe(`Hedge: stopped and turned off the launchd job dev.fleet.nightly of an earlier Fleet, and kept its files.\n${fleetStop}\n`);
    expect(listHome(box.home)).toEqual(["Library", "Library/LaunchAgents", "Library/LaunchAgents/dev.fleet.nightly.plist"]);
    expect(jobs.state()).toEqual({ loaded: [], off: ["dev.fleet.nightly"] });
  });

  const unsure = "so it cannot rule out an earlier Fleet on this Mac, and it installed nothing";
  for (const [why, broken, said, made] of [
    ["launchctl list fails", (box: ReturnType<typeof macBox>) => box.stub("launchctl", "exit 5"), () => `launchctl list failed, ${unsure}. Run launchctl list to see why, then run the same command again.`, []],
    ["~/Library cannot be searched", (box: ReturnType<typeof macBox>) => chmodSync(madeDir(box, "Library"), 0o600), (home: string) => `get.sh could not read ${home}/Library, ${unsure}. Make it a folder you can read, then run the same command again.`, ["Library"]],
    ["~/Library/LaunchAgents cannot be read", (box: ReturnType<typeof macBox>) => chmodSync(madeDir(box, "Library/LaunchAgents"), 0o300), (home: string) => `get.sh could not read ${home}/Library/LaunchAgents, ${unsure}. Make it a folder you can read, then run the same command again.`, ["Library", "Library/LaunchAgents"]],
    ["~/Library/LaunchAgents can be read but not searched", (box: ReturnType<typeof macBox>) => chmodSync(madeDir(box, "Library/LaunchAgents"), 0o600), (home: string) => `get.sh could not read ${home}/Library/LaunchAgents, ${unsure}. Make it a folder you can read, then run the same command again.`, ["Library", "Library/LaunchAgents"]],
    ["~/Library/LaunchAgents is a link to nowhere", (box: ReturnType<typeof macBox>) => symlinkSync(join(box.root, "gone"), join(madeDir(box, "Library"), "LaunchAgents")), (home: string) => `get.sh could not read ${home}/Library/LaunchAgents, ${unsure}. Make it a folder you can read, then run the same command again.`, ["Library", "Library/LaunchAgents"]],
    ["sort fails on the launchd jobs", (box: ReturnType<typeof macBox>) => box.stub("sort", "exit 2"), () => `get.sh could not sort the launchd jobs on this Mac, ${unsure}. Run the same command again.`, []],
  ] as const) {
    onLinuxHost(`when ${why}, says so, installs nothing, and exits 1`, () => {
      const box = macBox(sandbox);
      broken(box);
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      for (const dir of ["Library", "Library/LaunchAgents"]) if (existsSync(join(box.home, dir)) && !lstatSync(join(box.home, dir)).isSymbolicLink()) chmodSync(join(box.home, dir), 0o755);
      expect(result.code).toBe(1);
      expect(result.output).toBe(`Hedge: ${said(box.home)}\n`);
      expect(listHome(box.home)).toEqual([...made]);
    });
  }

  onLinuxHost("with --dry-run, names each launchd job of an earlier Fleet it would stop and turn off, leaves every job as it was, and installs nothing", () => {
    const box = macBox(sandbox);
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--", "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.output).toBe(
      [
        ...["com.fleet.mcphub", "dev.fleet.nightly"].map((label) => `Hedge: This is a preview, so Hedge did not stop or turn off the launchd job ${label} of an earlier Fleet. Without --dry-run, get.sh stops it and turns it off.`),
        fleetStop,
        "",
      ].join("\n"),
    );
    expect(readdirSync(box.home).sort()).toEqual(["Library"]);
    expectJobs(jobs, { loaded: ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"], off: [] }, ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"]);
  });

  for (const [why, args, stub] of [
    ["an unknown flag", ["--dry-run"], undefined],
    ["a flag for hedge after --", ["--", "--force"], undefined],
    ["a flag for hedge after -- next to --dry-run", ["--", "--dry-run", "--force"], undefined],
    ["--dry-run as the value of --ref", ["--ref", "--dry-run"], undefined],
    ["--force as the value of --ref", ["--ref", "--force"], undefined],
    ["--dry-run as the value of --profile", ["--profile", "--dry-run"], undefined],
    ["--force as the value of --profile", ["--profile", "--force"], undefined],
    ["an empty --ref", ["--ref", ""], undefined],
    ["an empty --profile", ["--profile", ""], undefined],
    ["sudo", [], "echo 0"],
  ] as const) {
    onLinuxHost(`with ${why}, stops before it touches a launchd job`, () => {
      const box = sandbox("Darwin");
      const jobs = earlierJobs(box);
      if (stub) box.stub("id", stub);
      const result = getSh(box, [...args]);
      expect(result.code).toBe(1);
      expect(result.output).not.toContain("launchd job");
      if (why.includes("after --")) expect(result.output).toContain("Hedge: on a Mac that ran Fleet, get.sh takes only --dry-run after --, not --force.");
      expectJobs(jobs, { loaded: ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"], off: [] }, ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"]);
    });
  }

  onLinuxHost("still turns off each later job when launchd does not stop or turn off two jobs, prints each command a job needs, then exits 1 and names each job once", () => {
    const box = sandbox("Darwin");
    const jobs = earlierJobs(box, { keepRunning: ["com.fleet.mcphub"], failDisable: ["com.fleet.mcphub", "dev.fleet.nightly"] });
    const result = getSh(box, []);
    expect(result.code).toBe(1);
    const uid = result.output.match(/gui\/(\d+)\//)?.[1];
    expect(result.output).toBe(
      [
        `Hedge: the launchd job com.fleet.mcphub of an earlier Fleet still runs. Stop it with: launchctl bootout gui/${uid}/com.fleet.mcphub`,
        `Hedge: launchd still has the job com.fleet.mcphub of an earlier Fleet turned on, so it starts again at the next login. Turn it off with: launchctl disable gui/${uid}/com.fleet.mcphub`,
        `Hedge: launchd still has the job dev.fleet.nightly of an earlier Fleet turned on, so it starts again at the next login. Turn it off with: launchctl disable gui/${uid}/dev.fleet.nightly`,
        "Hedge: these launchd jobs of an earlier Fleet are not off yet: com.fleet.mcphub, dev.fleet.nightly. Run the commands above, then run the same command again.",
        "",
      ].join("\n"),
    );
    expectJobs(jobs, { loaded: ["com.apple.other", "com.fleet.mcphub", "dev.hedge.update"], off: [] }, ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"]);
  });

  onLinuxHost("does not take a job as turned off when launchctl print-disabled lists it but fails", () => {
    const box = sandbox("Darwin");
    earlierJobs(box, { printDisabledFails: true });
    const result = getSh(box, []);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("stopped and turned off");
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: com.fleet.mcphub, dev.fleet.nightly. Run the commands above, then run the same command again.\n");
  });

  onLinuxHost("says so, exits 1, and installs nothing when a job of an earlier Fleet does not stop", () => {
    const box = macBox(sandbox);
    earlierJobs(box, { keepRunning: ["dev.fleet.nightly"] });
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain("Hedge: the launchd job dev.fleet.nightly of an earlier Fleet still runs. Stop it with: launchctl bootout gui/");
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: dev.fleet.nightly. Run the commands above, then run the same command again.\n");
    expect(existsSync(join(box.home, ".local/share/hedge"))).toBe(false);
  });

  onLinuxHost("hands no Hedge label to launchctl when the file name of a Fleet plist holds a space", () => {
    const box = macBox(sandbox);
    const jobs = launchd(box);
    mkdirSync(jobs.agents, { recursive: true });
    for (const label of ["dev.fleet.nightly dev.hedge.update", "dev.hedge.update"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
    writeFileSync(jobs.loaded, "dev.hedge.update\n");
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
    expect(result.output).not.toContain("launchd job");
    expect(jobs.state()).toEqual({ loaded: ["dev.hedge.update"], off: [] });
  });

  onLinuxHost("hands no cut Fleet label to launchctl when a loaded label holds a tab", () => {
    const box = macBox(sandbox);
    const jobs = launchd(box);
    writeFileSync(jobs.loaded, "dev.fleet.phantom\tactual-suffix\ndev.hedge.update\n");
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
    expect(result.output).not.toContain("launchd job");
    expect(jobs.state()).toEqual({ loaded: ["dev.fleet.phantom\tactual-suffix", "dev.hedge.update"], off: [] });
  });
});

describe("get.sh on another system", () => {
  onLinuxHost("stops and says Hedge runs on Linux and macOS", () => {
    const box = sandbox("Linux");
    box.stub("uname", `case "$1" in -s|"") echo FreeBSD ;; *) echo amd64 ;; esac`);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toBe("Hedge: Hedge runs on Linux and macOS, not on FreeBSD.\n");
  });
});

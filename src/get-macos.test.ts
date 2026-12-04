import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getShHarness, onLinuxHost } from "./testing/get-sh.ts";
import { earlierJobs, expectJobs, launchd, macBox } from "./testing/get-sh-mac.ts";

const { sandbox, getSh } = getShHarness();

describe("get.sh on macOS", () => {
  onLinuxHost("installs the engine and hedge on every Mac, and installs no T3 Code and no Linux gh", () => {
    const box = macBox(sandbox);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.output).not.toMatch(/preview|cloud boxes/);
    expect(result.calls).not.toContain("t3 installer");
    expect(result.calls).not.toMatch(/releases[.]atom|t3[.]codes|cli\/cli\/releases|linux/);
    expect(result.calls).toContain("bun install ran in");
    expect(readFileSync(join(box.home, ".local/bin/hedge"), "utf8")).toContain(join(box.home, ".local/share/hedge/engine/hedge"));
    expect(existsSync(join(box.home, ".local/bin/t3"))).toBe(false);
  });

  onLinuxHost("takes flags for hedge after -- besides --dry-run", () => {
    const box = macBox(sandbox);
    const result = getSh(box, ["--ref", "v0.1.0", "--", "--non-interactive", "--dry-run"]);
    expect(result.output).toContain("A preview without --profile runs no setup.");
    expect(result.code).toBe(0);
  });

  onLinuxHost("with an earlier Fleet on the Mac, stops and turns off each of its launchd jobs, leaves the current Hedge's jobs running, keeps every file, and installs", () => {
    const box = macBox(sandbox);
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.output).toStartWith(
      [
        "Hedge: stopped and turned off the launchd job com.fleet.mcphub of an earlier Fleet, and kept its files.",
        "Hedge: stopped and turned off the launchd job dev.fleet.nightly of an earlier Fleet, and kept its files.",
        "",
      ].join("\n"),
    );
    expect(result.output).not.toContain("dev.hedge.update");
    expect(readdirSync(jobs.agents).sort()).toEqual(["com.apple.other.plist", "com.fleet.mcphub.plist", "dev.fleet.nightly.plist", "dev.hedge.update.plist"]);
    expectJobs(jobs, { loaded: ["com.apple.other", "dev.hedge.update"], off: ["com.fleet.mcphub", "dev.fleet.nightly"] }, ["com.apple.other", "dev.hedge.update"]);
    expect(readFileSync(join(box.home, ".local/bin/hedge"), "utf8")).toContain(join(box.home, ".local/share/hedge/engine/hedge"));
  });

  onLinuxHost("with --dry-run, names each launchd job of an earlier Fleet it would stop and turn off, and leaves every job as it was", () => {
    const box = macBox(sandbox);
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--", "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.output).toStartWith(
      [
        ...["com.fleet.mcphub", "dev.fleet.nightly"].map((label) => `Hedge: This is a preview, so Hedge did not stop or turn off the launchd job ${label} of an earlier Fleet. Without --dry-run, get.sh stops it and turns it off.`),
        "",
      ].join("\n"),
    );
    expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
    expectJobs(jobs, { loaded: ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"], off: [] }, ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"]);
  });

  for (const [why, args, stub] of [
    ["an unknown flag", ["--dry-run"], undefined],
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

  onLinuxHost("says so and exits 1 when a job of an earlier Fleet does not stop", () => {
    const box = sandbox("Darwin");
    earlierJobs(box, { keepRunning: ["dev.fleet.nightly"] });
    const result = getSh(box, []);
    expect(result.code).toBe(1);
    expect(result.output).toContain("Hedge: the launchd job dev.fleet.nightly of an earlier Fleet still runs. Stop it with: launchctl bootout gui/");
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: dev.fleet.nightly. Run the commands above, then run the same command again.\n");
  });

  onLinuxHost("when a job of an earlier Fleet does not stop, says to run the same command again, and installs nothing", () => {
    const box = macBox(sandbox);
    earlierJobs(box, { keepRunning: ["dev.fleet.nightly"] });
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: dev.fleet.nightly. Run the commands above, then run the same command again.\n");
    expect(existsSync(join(box.home, ".local/share/hedge/engine"))).toBe(false);
  });

  onLinuxHost("when a Hedge folder leads into a Fleet path, says to run the same command again", () => {
    const box = macBox(sandbox);
    mkdirSync(join(box.home, ".local/share/fleet"), { recursive: true });
    mkdirSync(join(box.home, ".local/share/hedge"), { recursive: true });
    symlinkSync(join(box.home, ".local/share/fleet"), join(box.home, ".local/share/hedge/engine"));
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`Hedge: ${join(box.home, ".local/share/hedge/engine")} leads into a Fleet path from before the rename. Move that link away, then run the same command again.`);
    expect(result.output).not.toContain("get.sh again");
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

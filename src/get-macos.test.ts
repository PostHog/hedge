import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getShHarness, onLinuxHost, type Sandbox } from "./testing/get-sh.ts";

const { sandbox, getSh } = getShHarness();

describe("get.sh on macOS", () => {
  const stop = "Hedge: Hedge runs on cloud boxes, not on a Mac. Your Mac only runs the T3 Code app. To set up your hub, follow https://posthog.github.io/hedge/#start\n";

  for (const [why, value] of [["without the preview switch", undefined], ["with the preview switch empty", ""], ["with the preview switch at 0", "0"], ["with the preview switch at true", "true"], ["with the preview switch at 1 and a space", "1 "]] as const) {
    onLinuxHost(`${why}, stops before it installs or writes anything, says that Hedge runs on cloud boxes, and points at the setup page`, () => {
      const box = sandbox("Darwin");
      const result = getSh(box, ["--ref", "v0.1.0"], value === undefined ? {} : { env: { HEDGE_MAC_PREVIEW: value } });
      expect(result.code).toBe(1);
      expect(result.output).toBe(stop);
      expect(result.calls).not.toMatch(/^(curl|xcode-select|brew|open|bun|git) /m);
      expect(readdirSync(box.home)).toEqual([]);
    });
  }

  function previewBox() {
    const box = sandbox("Darwin");
    box.stub("gh", "exit 0");
    box.stub("shasum", "exit 0");
    box.stub("ditto", "exit 0");
    return box;
  }

  const preview = { env: { HEDGE_MAC_PREVIEW: "1" } };

  onLinuxHost("with the preview switch at 1, installs the engine and hedge, and installs no T3 Code and no Linux gh", () => {
    const box = previewBox();
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"], preview);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("cloud boxes");
    expect(result.calls).not.toContain("t3 installer");
    expect(result.calls).not.toMatch(/releases[.]atom|t3[.]codes|cli\/cli\/releases|linux/);
    expect(result.calls).toContain("bun install ran in");
    expect(readFileSync(join(box.home, ".local/bin/hedge"), "utf8")).toContain(join(box.home, ".local/share/hedge/engine/hedge"));
    expect(existsSync(join(box.home, ".local/bin/t3"))).toBe(false);
  });

  onLinuxHost("with the preview switch at 1 and no gh, stops and says to install gh, and downloads no Linux gh", () => {
    const box = previewBox();
    rmSync(join(box.bin, "gh"));
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"], preview);
    expect(result.code).toBe(1);
    expect(result.output).toContain("Hedge: install gh first, from https://cli.github.com.\n");
    expect(result.calls).not.toMatch(/^curl /m);
  });

  onLinuxHost("with the preview switch at 1, takes flags for hedge after -- besides --dry-run", () => {
    const box = previewBox();
    const result = getSh(box, ["--ref", "v0.1.0", "--", "--non-interactive", "--dry-run"], preview);
    expect(result.output).not.toContain("takes only --dry-run");
    expect(result.output).toContain("A preview without --profile runs no setup.");
    expect(result.code).toBe(0);
  });

  function launchd(box: Sandbox, options: { failDisable?: string[]; keepRunning?: string[]; printDisabledFails?: boolean } = {}) {
    const loaded = join(box.root, "loaded");
    const disabled = join(box.root, "disabled");
    const agents = join(box.home, "Library/LaunchAgents");
    writeFileSync(disabled, "");
    box.stub("launchctl", `domain="gui/$(id -u)"
label=\${2##*/}
case "$1" in
  bootout|disable|print) case "$2" in "$domain"/*) ;; *) echo "Could not find domain for \${2%/*}" >&2; exit 125 ;; esac ;;
  print-disabled) [ "$2" = "$domain" ] || { echo "Could not find domain for $2" >&2; exit 125; } ;;
esac
case "$1" in
  list) printf 'PID\\tStatus\\tLabel\\n'; while IFS= read -r job; do printf -- '-\\t0\\t%s\\n' "$job"; done < "${loaded}" ;;
  bootout) case " ${(options.keepRunning ?? []).join(" ")} " in *" $label "*) exit 5 ;; esac; grep -vx "$label" "${loaded}" > "${loaded}.new"; mv "${loaded}.new" "${loaded}" ;;
  disable) case " ${(options.failDisable ?? []).join(" ")} " in *" $label "*) exit 1 ;; esac; echo "$label" >> "${disabled}" ;;
  print) grep -qx "$label" "${loaded}" || exit 113 ;;
  print-disabled) echo 'disabled services = {'; while read -r off; do printf '\\t"%s" => disabled\\n' "$off"; done < "${disabled}"; echo '}'; ${options.printDisabledFails ? "exit 1" : ":"} ;;
esac`);
    const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).sort();
    const login = () => {
      const off = lines(disabled);
      const fresh = readdirSync(agents).map((plist) => plist.replace(/\.plist$/, "")).filter((label) => !off.includes(label)).sort();
      writeFileSync(loaded, [...fresh, ""].join("\n"));
      return fresh;
    };
    const state = () => ({ loaded: lines(loaded), off: lines(disabled) });
    return { loaded, agents, login, state };
  }

  function expectJobs(jobs: ReturnType<typeof launchd>, now: { loaded: string[]; off: string[] }, nextLogin: string[]) {
    expect(jobs.state()).toEqual(now);
    expect(jobs.login()).toEqual(nextLogin);
  }

  function earlierJobs(box: Sandbox, options: { failDisable?: string[]; keepRunning?: string[]; printDisabledFails?: boolean } = {}) {
    const jobs = launchd(box, options);
    mkdirSync(jobs.agents, { recursive: true });
    for (const label of ["dev.fleet.nightly", "dev.hedge.update", "com.apple.other", "com.fleet.mcphub"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
    writeFileSync(jobs.loaded, "dev.fleet.nightly\ndev.hedge.update\ncom.fleet.mcphub\ncom.apple.other\n");
    return jobs;
  }

  onLinuxHost("with an earlier Fleet on the Mac, stops and turns off each of its launchd jobs, leaves the current Hedge's jobs running, keeps every file, installs nothing, and points at the setup page", () => {
    const box = sandbox("Darwin");
    const jobs = earlierJobs(box);
    mkdirSync(join(box.home, ".local/share/hedge/engine"), { recursive: true });
    const result = getSh(box, []);
    expect(result.code).toBe(0);
    expect(result.output).toBe(
      [
        "Hedge: stopped and turned off the launchd job com.fleet.mcphub of an earlier Fleet, and kept its files.",
        "Hedge: stopped and turned off the launchd job dev.fleet.nightly of an earlier Fleet, and kept its files.",
        "Hedge: Hedge runs on cloud boxes, not on a Mac. Your Mac only runs the T3 Code app. To set up your hub, follow https://posthog.github.io/hedge/#start",
        "",
      ].join("\n"),
    );
    expect(result.calls).not.toMatch(/^(curl|xcode-select|brew|open|bun|git) /m);
    expect(readdirSync(jobs.agents).sort()).toEqual(["com.apple.other.plist", "com.fleet.mcphub.plist", "dev.fleet.nightly.plist", "dev.hedge.update.plist"]);
    expect(existsSync(join(box.home, ".local/state"))).toBe(false);
    expectJobs(jobs, { loaded: ["com.apple.other", "dev.hedge.update"], off: ["com.fleet.mcphub", "dev.fleet.nightly"] }, ["com.apple.other", "dev.hedge.update"]);
  });

  onLinuxHost("with --dry-run, names each launchd job of an earlier Fleet it would stop and turn off, and leaves every job as it was", () => {
    const box = sandbox("Darwin");
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--", "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.output).toBe(
      [
        ...["com.fleet.mcphub", "dev.fleet.nightly"].map((label) => `Hedge: This is a preview, so Hedge did not stop or turn off the launchd job ${label} of an earlier Fleet. Without --dry-run, get.sh stops it and turns it off.`),
        "Hedge: Hedge runs on cloud boxes, not on a Mac. Your Mac only runs the T3 Code app. To set up your hub, follow https://posthog.github.io/hedge/#start",
        "",
      ].join("\n"),
    );
    expectJobs(jobs, { loaded: ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"], off: [] }, ["com.apple.other", "com.fleet.mcphub", "dev.fleet.nightly", "dev.hedge.update"]);
  });

  for (const [why, args, stub] of [
    ["an unknown flag", ["--dry-run"], undefined],
    ["an unknown flag after --", ["--", "--force"], undefined],
    ["an unknown flag after -- next to --dry-run", ["--", "--dry-run", "--force"], undefined],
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
        "Hedge: these launchd jobs of an earlier Fleet are not off yet: com.fleet.mcphub, dev.fleet.nightly. Run the commands above, then run get.sh again.",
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
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: com.fleet.mcphub, dev.fleet.nightly. Run the commands above, then run get.sh again.\n");
  });

  onLinuxHost("says so and exits 1 when a job of an earlier Fleet does not stop", () => {
    const box = sandbox("Darwin");
    earlierJobs(box, { keepRunning: ["dev.fleet.nightly"] });
    const result = getSh(box, []);
    expect(result.code).toBe(1);
    expect(result.output).toContain("Hedge: the launchd job dev.fleet.nightly of an earlier Fleet still runs. Stop it with: launchctl bootout gui/");
    expect(result.output).toEndWith("Hedge: these launchd jobs of an earlier Fleet are not off yet: dev.fleet.nightly. Run the commands above, then run get.sh again.\n");
  });

  onLinuxHost("without the preview switch, leaves a Mac that runs only the current Hedge's jobs as it is, and stops", () => {
    const box = sandbox("Darwin");
    const jobs = launchd(box);
    mkdirSync(jobs.agents, { recursive: true });
    for (const label of ["dev.hedge.update", "dev.hedge.worktree-prune"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
    writeFileSync(jobs.loaded, "dev.hedge.update\ndev.hedge.worktree-prune\n");
    const result = getSh(box, []);
    expect(result.code).toBe(1);
    expect(result.output).toBe(stop);
    expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
    expectJobs(jobs, { loaded: ["dev.hedge.update", "dev.hedge.worktree-prune"], off: [] }, ["dev.hedge.update", "dev.hedge.worktree-prune"]);
  });

  for (const [why, args, options] of [
    ["without the preview switch", [], {}],
    ["with the preview switch at 1", ["--ref", "v0.1.0", "--install-only"], preview],
  ] as const) {
    onLinuxHost(`${why}, hands no Hedge label to launchctl when the file name of a Fleet plist holds a space`, () => {
      const box = options === preview ? previewBox() : sandbox("Darwin");
      const jobs = launchd(box);
      mkdirSync(jobs.agents, { recursive: true });
      for (const label of ["dev.fleet.nightly dev.hedge.update", "dev.hedge.update"]) writeFileSync(join(jobs.agents, `${label}.plist`), "<plist/>\n");
      writeFileSync(jobs.loaded, "dev.hedge.update\n");
      const result = getSh(box, [...args], options);
      expect(result.code).toBe(options === preview ? 0 : 1);
      expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
      expect(result.output).not.toContain("launchd job");
      expect(jobs.state()).toEqual({ loaded: ["dev.hedge.update"], off: [] });
    });

    onLinuxHost(`${why}, hands no cut Fleet label to launchctl when a loaded label holds a tab`, () => {
      const box = options === preview ? previewBox() : sandbox("Darwin");
      const jobs = launchd(box);
      writeFileSync(jobs.loaded, "dev.fleet.phantom\tactual-suffix\ndev.hedge.update\n");
      const result = getSh(box, [...args], options);
      expect(result.code).toBe(options === preview ? 0 : 1);
      expect(result.calls).not.toMatch(/^launchctl (bootout|disable) /m);
      expect(result.output).not.toContain("launchd job");
      expect(jobs.state()).toEqual({ loaded: ["dev.fleet.phantom\tactual-suffix", "dev.hedge.update"], off: [] });
    });
  }

  onLinuxHost("with the preview switch at 1, stops and turns off an earlier Fleet's jobs and leaves the current Hedge's jobs running", () => {
    const box = previewBox();
    const jobs = earlierJobs(box);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"], preview);
    expect(result.code).toBe(0);
    expect(result.output).toContain("Hedge: stopped and turned off the launchd job dev.fleet.nightly of an earlier Fleet, and kept its files.");
    expect(result.output).not.toContain("dev.hedge.update");
    expectJobs(jobs, { loaded: ["com.apple.other", "dev.hedge.update"], off: ["com.fleet.mcphub", "dev.fleet.nightly"] }, ["com.apple.other", "dev.hedge.update"]);
  });
});

describe("get.sh on Linux with the Mac preview switch", () => {
  onLinuxHost("does the same with the switch unset and set", () => {
    const runs = [undefined, "1"].map((value) => {
      const box = sandbox("Linux");
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"], value === undefined ? {} : { env: { HEDGE_MAC_PREVIEW: value } });
      return { code: result.code, output: result.output.replaceAll(box.root, "<root>"), calls: result.calls.replaceAll(box.root, "<root>").replace(/\/tmp\/tmp\.[A-Za-z0-9]+/g, "<tmp>"), files: readdirSync(join(box.home, ".local/bin")).sort() };
    });
    expect(runs[0]!.code).toBe(0);
    expect(runs[0]!.calls).toContain("t3 installer");
    expect(runs[1]).toEqual(runs[0]!);
  });
});

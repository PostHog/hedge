import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AvailableSource } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { packageAgeCommand } from "./lib/package-age.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const plan = (workflows: Record<string, boolean>, machine = devbox) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["guards"], workflows }, machine);

describe("the package age workflow", () => {
  const pnpmFile = (home: string) => join(home, process.platform === "darwin" ? "Library/Preferences" : ".config", "pnpm/config.yaml");
  const packageAge = join(import.meta.dir, "commands/package-age.ts");
  const hedge = (home: string, ...args: string[]) => {
    const result = Bun.spawnSync(["bun", packageAge, ...args], { env: { PATH: process.env.PATH!, HOME: home }, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString().trim() };
  };
  const write = (path: string, text: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };

  test("runs hedge package-age as a step on every machine, with its own check", () => {
    expect(plan({ "package-age": false }).steps.map((step) => step.id)).not.toContain("package-age");
    for (const machine of [devbox, mac]) {
      expect(plan({}, machine).steps.find((step) => step.id === "package-age")).toMatchObject({ run: ["hedge", "package-age"], check: ["hedge", "package-age", "--check"], left: ["hedge", "package-age", "--left"], undo: ["hedge", "package-age", "--undo"] });
    }
  });

  test("gives pnpm and Bun a three-day minimum release age on a fresh home, once", () => {
    const home = temp.make("home-");
    expect(hedge(home, "--check").code).toBe(1);
    expect(hedge(home)).toMatchObject({ code: 0, stdout: expect.stringContaining("3-day minimum release age") });
    expect(readFileSync(pnpmFile(home), "utf8")).toBe("minimumReleaseAge: 4320 # Hedge package-age\n");
    expect(readFileSync(join(home, ".bunfig.toml"), "utf8")).toBe("[install]\nminimumReleaseAge = 259200 # Hedge package-age\n");
    expect(hedge(home, "--check").code).toBe(0);
    expect(hedge(home)).toEqual({ code: 0, stdout: "" });
  });

  test("keeps every key the person already set and adds only the missing age", () => {
    const home = temp.make("home-");
    write(pnpmFile(home), "store-dir: /data/pnpm");
    write(join(home, ".bunfig.toml"), '[install]\nregistry = "https://registry.example"\n\n[test]\npreload = ["./setup.ts"]\n');
    expect(hedge(home).code).toBe(0);
    expect(readFileSync(pnpmFile(home), "utf8")).toBe("store-dir: /data/pnpm\nminimumReleaseAge: 4320 # Hedge package-age\n");
    expect(readFileSync(join(home, ".bunfig.toml"), "utf8")).toBe('[install]\nminimumReleaseAge = 259200 # Hedge package-age\nregistry = "https://registry.example"\n\n[test]\npreload = ["./setup.ts"]\n');
  });

  test("turning Guards off removes only the settings Hedge added, including after a partial edit", () => {
    const home = temp.make("home-");
    const yaml = pnpmFile(home);
    const toml = join(home, ".bunfig.toml");
    const registry = '[install]\r\nregistry = "https://registry.example"\r\n';
    write(toml, registry);
    expect(hedge(home).code).toBe(0);
    expect(hedge(home, "--left").code).toBe(0);
    write(yaml, readFileSync(yaml, "utf8").replace("4320", "30"));
    expect(hedge(home, "--undo").code).toBe(0);
    expect(readFileSync(toml, "utf8")).toBe(registry);
    expect(readFileSync(yaml, "utf8")).toContain("minimumReleaseAge: 30");
    expect(hedge(home, "--left").code).toBe(1);
    expect(hedge(home, "--undo").code).toBe(0);
  });

  test("a pre-existing age identical to the default survives removal", () => {
    const home = temp.make("home-");
    const toml = join(home, ".bunfig.toml");
    const yaml = pnpmFile(home);
    write(toml, "[install]\nminimumReleaseAge = 259200\n");
    write(yaml, "store-dir: /data/pnpm\n");
    expect(hedge(home).code).toBe(0);
    expect(hedge(home, "--undo").code).toBe(0);
    expect(readFileSync(toml, "utf8")).toBe("[install]\nminimumReleaseAge = 259200\n");
    expect(readFileSync(yaml, "utf8")).toBe("store-dir: /data/pnpm\n");
  });

  test("an invalid config leaves the other tool alone, so a failed step owns no settings", () => {
    for (const invalid of ["pnpm", "Bun"]) {
      const home = temp.make("home-");
      const yaml = pnpmFile(home);
      const toml = join(home, ".bunfig.toml");
      if (invalid === "pnpm") write(yaml, "- not a mapping\n");
      else write(toml, "[install\n");
      expect(hedge(home).code).toBe(1);
      expect(existsSync(invalid === "pnpm" ? toml : yaml)).toBe(false);
    }
  });

  test("an unreadable or broken config keeps the undo pending until it can be checked", () => {
    const home = temp.make("home-");
    const toml = join(home, ".bunfig.toml");
    expect(hedge(home).code).toBe(0);
    const saved = readFileSync(toml, "utf8");
    write(toml, saved + "[unfinished");
    expect(hedge(home, "--left").code).toBe(3);
    rmSync(toml);
    mkdirSync(toml);
    expect(hedge(home, "--left").code).toBe(3);
    rmSync(toml, { recursive: true });
    write(toml, saved);
    expect(hedge(home, "--left").code).toBe(0);
    expect(hedge(home, "--undo").code).toBe(0);
    expect(hedge(home, "--left").code).toBe(1);
  });

  test("never changes an age the person chose", () => {
    const home = temp.make("home-");
    write(pnpmFile(home), "minimumReleaseAge: 10080\n");
    write(join(home, ".bunfig.toml"), "[install]\nminimumReleaseAge = 0\n");
    expect(hedge(home, "--check").code).toBe(0);
    expect(hedge(home)).toEqual({ code: 0, stdout: "" });
    expect(readFileSync(pnpmFile(home), "utf8")).toBe("minimumReleaseAge: 10080\n");
    expect(readFileSync(join(home, ".bunfig.toml"), "utf8")).toBe("[install]\nminimumReleaseAge = 0\n");
  });

  test("keeps a Bun setting written in any TOML form, and leaves a config it cannot edit safely untouched", () => {
    const cases: Array<[text: string, edited: boolean]> = [
      ['install = { registry = "https://registry.example" }\n', false],
      ['["install"]\nregistry = "https://registry.example"\n', true],
      ['[install]\n"minimumReleaseAge" = 600\n', false],
      ['[install] # packages\r\nregistry = "https://registry.example"\r\n', true],
      ["[install\n", false],
    ];
    for (const [text, edited] of cases) {
      const home = temp.make("home-");
      write(pnpmFile(home), "minimumReleaseAge: 4320\n");
      write(join(home, ".bunfig.toml"), text);
      const result = hedge(home);
      const after = readFileSync(join(home, ".bunfig.toml"), "utf8");
      if (edited) {
        expect([text, result.code, Bun.TOML.parse(after)]).toEqual([text, 0, expect.objectContaining({ install: expect.objectContaining({ minimumReleaseAge: 259200, registry: "https://registry.example" }) })]);
      } else {
        expect([text, after]).toEqual([text, text]);
        const parsed = (() => { try { return Bun.TOML.parse(text) as { install?: { minimumReleaseAge?: number } }; } catch { return undefined; } })();
        expect([text, result.code]).toEqual([text, parsed?.install?.minimumReleaseAge === undefined ? 1 : 0]);
      }
    }
  });

  test("keeps Windows line endings when it adds the Bun setting", () => {
    const home = temp.make("home-");
    write(join(home, ".bunfig.toml"), '[install]\r\nregistry = "https://registry.example"\r\n');
    hedge(home);
    expect(readFileSync(join(home, ".bunfig.toml"), "utf8")).toBe('[install]\r\nminimumReleaseAge = 259200 # Hedge package-age\r\nregistry = "https://registry.example"\r\n');
  });

  test("keeps a pnpm setting written in any YAML form, and leaves a config it cannot edit safely untouched", () => {
    const cases: Array<[text: string, code: number]> = [
      ['"minimumReleaseAge": 10080\n', 0],
      ["  store-dir: /data/pnpm\n  verify-store-integrity: true\n", 1],
      ["- not a mapping\n", 1],
    ];
    for (const [text, code] of cases) {
      const home = temp.make("home-");
      write(join(home, ".bunfig.toml"), "[install]\nminimumReleaseAge = 259200\n");
      write(pnpmFile(home), text);
      expect([text, hedge(home).code, readFileSync(pnpmFile(home), "utf8")]).toEqual([text, code, text]);
      expect([text, hedge(home, "--check").code]).toEqual([text, code]);
    }
  });

  function macHome() {
    const home = temp.make("home-");
    const yaml = join(home, "Library/Preferences/pnpm/config.yaml");
    const toml = join(home, ".bunfig.toml");
    const run = (...args: string[]) => packageAgeCommand(args, { home, platform: "darwin", print: () => {} });
    return { home, yaml, toml, run };
  }

  test("skipping pnpm backs up only Hedge's file once and keeps Bun managed across runs", () => {
    const { run, yaml, toml } = macHome();
    expect(run()).toBe(0);
    const original = readFileSync(yaml, "utf8");
    expect(run("--skip-pnpm")).toBe(0);
    expect(existsSync(yaml)).toBe(false);
    expect(run("--skip-pnpm")).toBe(0);
    expect(run("--check")).toBe(0);
    expect(run("--left")).toBe(0);
    expect(run("--undo")).toBe(0);
    expect(run("--left")).toBe(1);
    expect(run("--check")).toBe(1);
    expect(run()).toBe(0);
    expect(readFileSync(toml, "utf8")).toContain("minimumReleaseAge = 259200");
    expect(existsSync(yaml)).toBe(false);
    const backups = readdirSync(dirname(yaml));
    expect(backups).toHaveLength(1);
    const backup = join(dirname(yaml), backups[0]!, "config.yaml");
    expect(readFileSync(backup, "utf8")).toBe(original);
    expect(run("--include-pnpm")).toBe(0);
    expect(run("--check")).toBe(1);
    expect(run()).toBe(0);
    expect(readFileSync(yaml, "utf8")).toBe(original);
    expect(readFileSync(backup, "utf8")).toBe(original);
  });

  test("a fresh Mac can skip pnpm without affecting another home or creating a config", () => {
    const { run, yaml } = macHome();
    expect(run("--skip-pnpm")).toBe(0);
    expect(run()).toBe(0);
    expect(run("--check")).toBe(0);
    expect(existsSync(dirname(yaml))).toBe(false);
    const other = macHome();
    expect(other.run()).toBe(0);
    expect(existsSync(other.yaml)).toBe(true);
  });

  test("skipping pnpm leaves personal, empty and edited files alone even on undo", () => {
    for (const text of ["ignoreScripts: true\n", "", "minimumReleaseAge: 4320\n", "minimumReleaseAge: 30 # Hedge package-age\n"]) {
      const { run, yaml } = macHome();
      write(yaml, text);
      expect(run("--skip-pnpm")).toBe(0);
      expect(run()).toBe(0);
      expect(run("--check")).toBe(0);
      expect(run("--undo")).toBe(0);
      expect(run("--left")).toBe(1);
      expect(readFileSync(yaml, "utf8")).toBe(text);
      expect(readdirSync(dirname(yaml))).toEqual(["config.yaml"]);
    }
  });

  test("skipping keeps a mixed file intact until the workflow is turned off", () => {
    const { run, yaml, toml } = macHome();
    const personal = "ignoreScripts: true\n";
    write(yaml, personal);
    write(toml, "[install]\nminimumReleaseAge = 0\n");
    expect(run()).toBe(0);
    const mixed = readFileSync(yaml, "utf8");
    expect(mixed).toContain("# Hedge package-age");
    expect(run("--skip-pnpm")).toBe(0);
    expect(run()).toBe(0);
    expect(readFileSync(yaml, "utf8")).toBe(mixed);
    expect(run("--left")).toBe(0);
    expect(run("--undo")).toBe(0);
    expect(run("--left")).toBe(1);
    expect(readFileSync(yaml, "utf8")).toBe(personal);
  });

  test("skipping pnpm never moves a symlink to a matching file", () => {
    const { home, yaml, run } = macHome();
    const target = join(home, "my-config.yaml");
    write(target, "minimumReleaseAge: 4320 # Hedge package-age\n");
    mkdirSync(dirname(yaml), { recursive: true });
    symlinkSync(target, yaml);
    expect(run("--skip-pnpm")).toBe(0);
    expect(run()).toBe(0);
    expect(readFileSync(yaml, "utf8")).toBe(readFileSync(target, "utf8"));
    expect(readdirSync(dirname(yaml))).toEqual(["config.yaml"]);
  });

  test("a linked opt-out directory cannot trigger a backup or disable pnpm", () => {
    const { home, yaml, run } = macHome();
    expect(run()).toBe(0);
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    symlinkSync(home, join(home, ".config/hedge/skip-pnpm-package-age"));
    expect(() => run("--skip-pnpm")).toThrow();
    expect(existsSync(yaml)).toBe(true);
  });

  test("the Mac switch never moves a custom XDG config or opts Linux out", () => {
    const { home } = macHome();
    const xdgConfigHome = join(home, "custom");
    const inputs = { home, xdgConfigHome, print: () => {} };
    const path = join(xdgConfigHome, "pnpm/config.yaml");
    const text = "minimumReleaseAge: 4320 # Hedge package-age\n";
    write(path, text);
    expect(packageAgeCommand(["--skip-pnpm"], { ...inputs, platform: "darwin" })).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(text);
    const linux = { home, platform: "linux" as const, print: () => {} };
    expect(() => packageAgeCommand(["--skip-pnpm"], linux)).toThrow();
    expect(packageAgeCommand([], linux)).toBe(0);
    expect(readFileSync(join(home, ".config/pnpm/config.yaml"), "utf8")).toBe(text);
  });

  test("finds pnpm's config where pnpm reads it on a Mac", () => {
    const home = temp.make("home-");
    expect(packageAgeCommand([], { home, platform: "darwin", print: () => {} })).toBe(0);
    expect(readFileSync(join(home, "Library/Preferences/pnpm/config.yaml"), "utf8")).toBe("minimumReleaseAge: 4320 # Hedge package-age\n");
  });
});

describe("the OOM survival workflow", () => {
  test("keeps T3's agent scopes alive and asks a person to install earlyoom, on a Linux devbox only", () => {
    expect(plan({}).files.map((file) => file.target)).not.toContain(".config/systemd/user/t3code-.scope.d/90-hedge-oom.conf");
    const on = plan({ "oom-survival": true });
    const dropIn = on.files.find((file) => file.target === ".config/systemd/user/t3code-.scope.d/90-hedge-oom.conf");
    expect(dropIn && "source" in dropIn ? readFileSync(dropIn.source, "utf8") : "").toBe("[Scope]\nOOMPolicy=continue\n");
    expect(on.steps.find((step) => step.id === "oom-scope-reload")?.run).toEqual(["systemctl", "--user", "daemon-reload"]);
    expect(on.human.find((step) => step.id === "earlyoom")).toMatchObject({ command: "sudo sh ~/.local/share/hedge/guards/earlyoom.sh", probe: ["sh", "-c", 'sh "$HOME/.local/share/hedge/guards/earlyoom.sh" --check'], interactive: true });
    const onMac = plan({ "oom-survival": true }, mac);
    expect(onMac.files.filter((file) => file.target.includes("systemd"))).toEqual([]);
    expect(onMac.human).toEqual([]);
    expect(onMac.checks).toEqual([]);
  });

  test("says when systemd is too old to keep T3's agent scopes alive", () => {
    const check = plan({ "oom-survival": true }).checks.find((item) => item.id === "scope-oom-policy")!;
    expect(check.say).toContain("systemd 253");
    const bin = temp.make("bin-");
    const systemdVersion = (version: string) => {
      writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "systemd ${version} (${version}.1-1)"\necho "+PAM +AUDIT"\n`);
      chmodSync(join(bin, "systemctl"), 0o755);
      return Bun.spawnSync(check.run, { env: { PATH: `${bin}:${process.env.PATH}` } }).exitCode;
    };
    expect([systemdVersion("252"), systemdVersion("253"), systemdVersion("257")]).toEqual([1, 0, 0]);
  });

  const packageDefault = 'EARLYOOM_ARGS="-r 3600"\n';

  function machine() {
    const root = temp.make("root-");
    const state = temp.make("state-");
    const bin = temp.make("bin-");
    const config = join(root, "etc/default/earlyoom");
    const stub = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    const md5 = new Bun.CryptoHasher("md5").update(packageDefault).digest("hex");
    stub("dpkg-query", `[ -e "${state}/installed" ] || exit 1\ncase "$*" in *Status*) printf 'install ok installed' ;; *) [ -e "${state}/no-conffiles" ] || printf ' /etc/default/earlyoom ${md5}\\n /etc/other 0\\n' ;; esac`);
    stub("md5sum", `[ -e "${state}/no-md5sum" ] && exit 127\nexec ${Bun.which("md5sum")} "$@"`);
    stub(
      "apt-get",
      [
        `[ "$DEBIAN_FRONTEND" = noninteractive ] || read -r answer || { echo "debconf: unable to initialize frontend: Dialog" >&2; exit 1; }`,
        `case "\${NEEDRESTART_MODE:-i}" in`,
        `  a) touch "${state}/restarted-others" ;;`,
        `  l) echo "Services to be restarted: unrelated.service" ;;`,
        `  *) read -r answer || { echo "Which services should be restarted?" >&2; exit 1; } ;;`,
        `esac`,
      ].join("\n") + `\ntouch "${state}/installed"\nmkdir -p "${root}/etc/default"\nprintf '%s' '${packageDefault}' > "${config}"`);
    stub(
      "systemctl",
      [
        `start() { [ -e "${state}/broken" ] && return; cp "${config}" "${state}/running-config"; echo x >> "${state}/starts"; }`,
        `case "$*" in`,
        `  "is-active --quiet earlyoom") [ -e "${state}/running-config" ] ;;`,
        `  "enable earlyoom") touch "${state}/enabled" ;;`,
        `  "enable --now earlyoom") touch "${state}/enabled"; [ -e "${state}/running-config" ] || start ;;`,
        `  "restart earlyoom") start ;;`,
        `esac`,
      ].join("\n"),
    );
    const read = (name: string) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : undefined);
    const service = () => ({ installed: existsSync(join(state, "installed")), enabled: existsSync(join(state, "enabled")), runningConfig: read("running-config"), starts: (read("starts") ?? "").split("\n").filter(Boolean).length });
    const writeConfig = (text: string) => {
      mkdirSync(join(root, "etc/default"), { recursive: true });
      writeFileSync(config, text);
    };
    const run = (...args: string[]) => {
      const result = Bun.spawnSync(["sh", join(import.meta.dir, "system/earlyoom.sh"), ...args], { env: { PATH: `${bin}:${process.env.PATH}`, HEDGE_SYSTEM_ROOT: root }, stdout: "pipe", stderr: "pipe" });
      return { code: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
    };
    const install = () => writeFileSync(join(state, "installed"), "");
    const start = () => writeFileSync(join(state, "running-config"), readFileSync(config, "utf8"));
    const stop = () => rmSync(join(state, "running-config"));
    const flag = (name: string) => writeFileSync(join(state, name), "");
    return { config, run, service, writeConfig, install, start, stop, flag, restartedOthers: () => existsSync(join(state, "restarted-others")) };
  }

  test("installs earlyoom, enables it, and runs it with Hedge's config instead of the package's default", () => {
    const box = machine();
    expect(box.run()).toMatchObject({ code: 0, stdout: expect.stringContaining("earlyoom: on.") });
    const config = readFileSync(box.config, "utf8");
    expect(config).toStartWith("# Managed by Hedge's Guards pack.");
    expect(config).toContain("-m 10,7 -s 100,100 --prefer ^(node|");
    expect(config).toMatch(/--avoid \^\(t3\|[^)]*claude\|codex/);
    expect(box.service()).toEqual({ installed: true, enabled: true, runningConfig: config, starts: 1 });

    expect(box.run().code).toBe(0);
    expect(box.service().starts).toBe(1);
    box.stop();
    expect(box.run().code).toBe(0);
    expect(box.service()).toMatchObject({ runningConfig: config, starts: 2 });
  });

  test("installs earlyoom with no terminal and no prompt, so needrestart cannot hold an install over SSH, and restarts no other service", () => {
    const box = machine();
    expect(box.run()).toMatchObject({ code: 0, stdout: expect.stringContaining("earlyoom: on.") });
    expect(box.service().installed).toBe(true);
    expect(box.restartedOthers()).toBe(false);
  });

  test("keeps an earlyoom config the person wrote and runs earlyoom with it", () => {
    const box = machine();
    box.install();
    box.writeConfig('EARLYOOM_ARGS="-m 5"\n');
    expect(box.run()).toMatchObject({ code: 0, stdout: expect.stringContaining("kept your own") });
    expect(readFileSync(box.config, "utf8")).toBe('EARLYOOM_ARGS="-m 5"\n');
    expect(box.service()).toMatchObject({ enabled: true, runningConfig: 'EARLYOOM_ARGS="-m 5"\n' });
  });

  test("replaces a config an older Hedge wrote, and restarts earlyoom with the new one", () => {
    const box = machine();
    box.install();
    box.writeConfig(`# Managed by Hedge's Guards pack. Delete this line to keep your own settings.\nEARLYOOM_ARGS="-m 20"\n`);
    box.start();
    expect(box.run().code).toBe(0);
    expect(box.service().runningConfig).toContain("-m 10,7");
  });

  test("replaces a config that Hedge wrote before the rename, when its marker still said Fleet", () => {
    const box = machine();
    box.install();
    box.writeConfig(`# Managed by Fleet's Guards pack. Delete this line to keep your own settings.\nEARLYOOM_ARGS="-m 20"\n`);
    box.start();
    expect(box.run().code).toBe(0);
    expect(box.service().runningConfig).toContain("-m 10,7");
  });

  test("never takes a config it cannot tell from the package's default, and its check fails until a person decides", () => {
    for (const missing of ["no-conffiles", "no-md5sum"]) {
      const box = machine();
      box.install();
      box.writeConfig(packageDefault);
      box.start();
      box.flag(missing);
      expect([missing, box.run().code, box.run("--check").code]).toEqual([missing, 1, 1]);
      expect([missing, readFileSync(box.config, "utf8")]).toEqual([missing, packageDefault]);
    }
  });

  test("its check passes only while earlyoom runs with Hedge's config or one the person wrote, and changes nothing", () => {
    const box = machine();
    expect(box.run("--check").code).toBe(1);
    expect(box.service()).toEqual({ installed: false, enabled: false, runningConfig: undefined, starts: 0 });
    box.install();
    box.writeConfig(packageDefault);
    box.start();
    expect(box.run("--check").code).toBe(1);
    expect(readFileSync(box.config, "utf8")).toBe(packageDefault);
    box.run();
    const before = box.service();
    expect(box.run("--check").code).toBe(0);
    expect(box.service()).toEqual(before);
    box.writeConfig('EARLYOOM_ARGS="-m 5"\n');
    expect(box.run("--check").code).toBe(0);
    box.writeConfig(`# Managed by Hedge's Guards pack. Delete this line to keep your own settings.\nEARLYOOM_ARGS="-m 20"\n`);
    expect(box.run("--check").code).toBe(1);
    box.flag("no-conffiles");
    box.writeConfig(packageDefault);
    expect(box.run("--check").code).toBe(1);
  });

  test("fails and says where to look when earlyoom does not start", () => {
    const box = machine();
    box.flag("broken");
    const result = box.run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("journalctl -u earlyoom");
  });
});

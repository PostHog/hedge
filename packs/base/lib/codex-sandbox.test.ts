import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AvailableSource, waitsForPerson } from "../../../src/pack/types.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine } from "../../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const script = join(import.meta.dir, "codex-sandbox.sh");
const packaged = "profile bwrap /usr/bin/bwrap flags=(attach_disconnected) {}\n";
const blocked = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

/** An Ubuntu 24.04 machine. Its codex starts a sandboxed command only through a system bwrap whose AppArmor profile is loaded. */
function ubuntu({ restrict = "1", container = false, codex = "home" as "home" | "PATH" | "none" } = {}) {
  const root = temp.make("root-");
  const home = temp.make("home-");
  const bin = temp.make("bin-");
  const state = temp.make("state-");
  const profile = join(root, "etc/apparmor.d/bwrap-userns-restrict");
  const stub = (name: string, body: string) => write(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${state}/calls"\n${body}\n`, 0o755);
  write(join(root, "proc/sys/kernel/apparmor_restrict_unprivileged_userns"), `${restrict}\n`);
  mkdirSync(dirname(profile), { recursive: true });
  if (!container) mkdirSync(join(root, "sys/kernel/security/apparmor"), { recursive: true });
  if (codex !== "none")
    write(
      codex === "home" ? join(home, ".local/bin/codex") : join(bin, "codex"),
      `#!/bin/sh\n[ "$*" = "sandbox -P :read-only -- true" ] || exit 2\n[ ! -e "${state}/old" ] || { echo "error: unexpected argument '-P' found" >&2; exit 2; }\n[ -x "${root}/usr/bin/bwrap" ] && grep -q "profile bwrap" "${state}/loaded" 2>/dev/null && [ ! -e "${state}/broken" ] || { echo "${blocked}" >&2; exit 1; }\n`,
      0o755,
    );
  stub(
    "apt-get",
    `case "$*" in
  update) [ ! -e "${state}/offline" ] ;;
  "install -y bubblewrap") [ "$DEBIAN_FRONTEND $NEEDRESTART_MODE" = "noninteractive l" ] && mkdir -p "${root}/usr/bin" && printf '#!/bin/sh\\n' > "${root}/usr/bin/bwrap" && chmod 755 "${root}/usr/bin/bwrap" ;;
  "-o APT::Sandbox::User=root download apparmor-profiles") : > apparmor-profiles_4.0.1_all.deb ;;
  *) exit 100 ;;
esac`,
  );
  stub("dpkg-deb", `[ "$1" = -x ] && [ -f "$2" ] && mkdir -p "$3/usr/share/apparmor/extra-profiles" && printf '%s' '${packaged}' > "$3/usr/share/apparmor/extra-profiles/bwrap-userns-restrict"`);
  stub("apparmor_parser", `[ "$1" = -r ] && cp "$2" "${state}/loaded"`);
  stub("install", `[ ! -e "${state}/full" ] || { rm "${state}/full"; for last; do :; done; printf 'profile bw' > "$last"; exit 1; }\nexec /usr/bin/install "$@"`);
  stub("sudo", `[ "$1 $2 $3" = "-u someone -H" ] || exit 1\nshift 3\nHOME="${home}" exec "$@"`);
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(["sh", script, ...args], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: args.length ? home : root, SUDO_USER: "someone", HEDGE_SYSTEM_ROOT: root }, stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
  };
  const calls = () => (existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8") : "").split("\n").filter(Boolean);
  return { profile, run, calls, flag: (name: string) => write(join(state, name), ""), loaded: () => readFileSync(join(state, "loaded"), "utf8") };
}

describe("codex-sandbox.sh", () => {
  test("names the root step in a To do line on Linux with Codex, and nowhere else", () => {
    const plan = (ai: "claude" | "codex" | "both", machine = devbox) => resolveEngine([engine], { packs: ["base"], plan: ai }, machine);
    for (const ai of ["codex", "both"] as const) {
      const check = plan(ai).checks.find((item) => item.id === "codex-sandbox");
      expect(check).toMatchObject({ run: ["sh", "-c", 'sh "$HOME/.local/share/hedge/base/codex-sandbox.sh" --check'], todo: expect.stringContaining("Run: sudo sh ~/.local/share/hedge/base/codex-sandbox.sh") });
      const file = plan(ai).files.find((item) => item.target === ".local/share/hedge/base/codex-sandbox.sh");
      expect(file && "source" in file ? file.source : "").toBe(script);
    }
    for (const other of [plan("claude"), plan("both", mac)]) expect([...other.checks.map((check) => check.id), ...other.files.map((file) => file.target)].filter((name) => name.includes("codex-sandbox"))).toEqual([]);
  });

  test("its check fails while Codex cannot start a sandboxed command, and changes nothing", () => {
    const box = ubuntu();
    expect(box.run("--check")).toEqual({ code: waitsForPerson, stdout: "", stderr: blocked });
    expect(box.calls()).toEqual([]);
  });

  test("checks a Codex that is only on PATH, which Hedge keeps instead of installing its own", () => {
    const box = ubuntu({ codex: "PATH" });
    expect(box.run("--check")).toMatchObject({ code: waitsForPerson, stderr: blocked });
    expect(box.run().code).toBe(0);
    expect(box.run("--check").code).toBe(0);
  });

  test("does not blame AppArmor when Codex fails for another reason, such as a version without -P", () => {
    const box = ubuntu();
    box.flag("old");
    expect(box.run("--check")).toMatchObject({ code: 0, stderr: expect.stringContaining("unexpected argument '-P'") });
  });

  test("a run that stopped while it copied the profile leaves nothing that blocks the next one", () => {
    const box = ubuntu();
    box.flag("full");
    expect(box.run().code).not.toBe(0);
    expect(existsSync(box.profile)).toBe(false);
    expect(box.run().code).toBe(0);
    expect(readFileSync(box.profile, "utf8")).toBe(packaged);
  });

  test("installs bubblewrap, takes only bwrap's profile from apparmor-profiles, and then the check passes", () => {
    const box = ubuntu();
    expect(box.run()).toMatchObject({ code: 0, stdout: expect.stringContaining("codex-sandbox: on.") });
    expect(readFileSync(box.profile, "utf8")).toBe(packaged);
    expect(box.calls().filter((call) => call.startsWith("apt-get"))).toEqual(["apt-get update", "apt-get install -y bubblewrap", "apt-get -o APT::Sandbox::User=root download apparmor-profiles"]);
    expect(box.run("--check").code).toBe(0);
    const before = box.calls().length;
    expect(box.run().code).toBe(0);
    expect(box.calls().slice(before).filter((call) => !call.startsWith("sudo"))).toEqual([`apparmor_parser -r ${box.profile}`]);
  });

  test("keeps a profile that is already there, as on Ubuntu 25.04 and later, and loads it", () => {
    const box = ubuntu();
    write(box.profile, `# from the apparmor package\n${packaged}`);
    expect(box.run().code).toBe(0);
    expect(box.loaded()).toStartWith("# from the apparmor package");
    expect(box.calls().join("\n")).not.toContain("download");
  });

  test("goes on with the package lists it has when apt-get update fails", () => {
    const box = ubuntu();
    box.flag("offline");
    expect(box.run()).toMatchObject({ code: 0, stderr: expect.stringContaining("apt-get update failed") });
  });

  test("fails with Codex's own error when the sandbox still does not start", () => {
    const box = ubuntu();
    box.flag("broken");
    const result = box.run();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(blocked);
    expect(result.stdout).not.toContain("codex-sandbox: on.");
  });

  test("its check passes where the fix does not apply: no Codex, no restriction, or a container", () => {
    expect(ubuntu({ codex: "none" }).run("--check").code).toBe(0);
    expect(ubuntu({ restrict: "0" }).run("--check").code).toBe(0);
    expect(ubuntu({ container: true }).run("--check").code).toBe(0);
    const box = ubuntu({ restrict: "0" });
    expect(box.run()).toMatchObject({ code: 0, stdout: expect.stringContaining("nothing to do") });
    expect(box.calls()).toEqual([]);
  });
});

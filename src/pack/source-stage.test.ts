import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, tempDirs } from "../testing/git.ts";
import { serveSource, type ServeOptions } from "../testing/served-source.ts";
import { inspectStaticSource, repoHash, type SourceFile } from "./source-policy.ts";
import { diffSourceFiles, materializeVerifiedSource, quarantinedFetch, treeDigest, verifiedManifestPath, verifiedSourceDir, verifyMaterializedSource, type FetchClock, type QuarantinedSource, type QuarantineResult } from "./source-stage.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const encode = (text: string) => new TextEncoder().encode(text);
const sha = "a".repeat(40);
const repoKey = "github:example/tools";

const served = (files: Record<string, string | Uint8Array>, options: ServeOptions = {}) => serveSource(temp.make(), files, options);

function fetched(result: QuarantineResult): QuarantinedSource {
  if (result.outcome !== "fetched") throw new Error(`not fetched: ${JSON.stringify(result)}`);
  return result;
}

const file = (path: string, content: string, mode: SourceFile["mode"] = "100644"): SourceFile => ({ path, mode, bytes: encode(content) });
const tree = [file("skills/jot/SKILL.md", "---\nname: jot\ndescription: A skill.\n---\n"), file("skills/jot/run.sh", "echo hi\n", "100755"), file("README.md", "# Tools\n")];

describe("quarantined fetch", () => {
  test("fetches the default branch tip into a private bare repository and reads raw bytes and modes", async () => {
    const source = served({ "skills/jot/SKILL.md": "---\nname: jot\ndescription: A skill.\n---\n", "skills/jot/run.sh": "echo hi\r\n", "README.md": "# Tools\n" }, { executable: ["skills/jot/run.sh"] });
    const quarantine = temp.make();
    const result = fetched(await quarantinedFetch(source.url, undefined, quarantine, { env: source.env }));
    expect(result.commitSha).toBe(git(source.work, "rev-parse", "HEAD"));
    expect(result.repoKey).toBe(repoKey);
    expect(statSync(result.bareDir).mode & 0o777).toBe(0o700);
    expect(result.entries.map((entry) => [entry.path, entry.mode, new TextDecoder().decode(entry.bytes)])).toEqual([
      ["skills/jot/SKILL.md", "100644", "---\nname: jot\ndescription: A skill.\n---\n"],
      ["skills/jot/run.sh", "100755", "echo hi\r\n"],
    ]);
    expect((await inspectStaticSource(result.entries)).outcome).toBe("ok");
    await result.cleanup();
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a full SHA is fetched as given and a branch name resolves to its commit", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const head = git(source.work, "rev-parse", "HEAD");
    expect(fetched(await quarantinedFetch(source.url, head.toUpperCase(), temp.make(), { env: source.env })).commitSha).toBe(head);
    expect(fetched(await quarantinedFetch(source.url, "main", temp.make(), { env: source.env })).commitSha).toBe(head);
    expect(await quarantinedFetch(source.url, "nope", temp.make(), { env: source.env })).toMatchObject({ outcome: "failed", error: expect.stringContaining("nope") });
  });

  test("a tree with a link is refused before any blob is read, and nothing stays behind", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" }, { links: { "skills/jot/key": "/etc/hostname" } });
    const quarantine = temp.make();
    const result = await quarantinedFetch(source.url, undefined, quarantine, { env: source.env });
    expect(result).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("120000")] });
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a skills-only source is checked as its skills folder and setup guide alone, so other files cannot refuse it", async () => {
    const docs = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`docs/d${index}.md`, "x\n"]));
    const source = served({ ...docs, "skills/jot/SKILL.md": "x\n", "SETUP.md": "x\n", "CHANGELOG.md": "x".repeat(64 * 1024 + 1), "CLAUDE.md": "x\n" }, { links: { "AGENTS.md": "CLAUDE.md" } });
    const result = fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env }));
    expect(result.entries.map((entry) => entry.path)).toEqual(["SETUP.md", "skills/jot/SKILL.md"]);
    const lowercase = served({ "skills/jot/SKILL.md": "x\n", "setup.md": "x".repeat(64 * 1024 + 1) });
    expect(fetched(await quarantinedFetch(lowercase.url, undefined, temp.make(), { env: lowercase.env })).entries.map((entry) => entry.path)).toEqual(["skills/jot/SKILL.md"]);
  });

  test("a pack source is still checked as a whole tree", async () => {
    const source = served({ "packs/tools/pack.json": "{}\n", "CLAUDE.md": "x\n" }, { links: { "AGENTS.md": "CLAUDE.md" } });
    expect(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("AGENTS.md has mode 120000")] });
  });

  test("file URLs, local paths, and option-shaped refs are refused without running git", async () => {
    const quarantine = join(temp.make(), "never");
    for (const [repo, ref] of [["file:///tmp/tools", undefined], ["/tmp/tools", undefined], ["-uowner/repo", undefined], ["owner/repo", "--upload-pack=touch"], ["owner/repo", "a..b"]] as const) {
      expect((await quarantinedFetch(repo, ref, quarantine)).outcome).toBe("refused");
    }
    expect(existsSync(quarantine)).toBe(false);
  });

  test("an empty SSH command falls back to batch-mode ssh, since the quarantine reads no git config", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const bin = temp.make();
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\n[ "$1 $2" = "-o BatchMode=yes" ] || exit 255\nshift 2\nexec ${source.env.GIT_SSH_COMMAND} "$@"\n`, { mode: 0o755 });
    const env = { ...source.env, PATH: `${bin}:${process.env.PATH}`, GIT_SSH_COMMAND: "" };
    expect(fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env })).commitSha).toBe(git(source.work, "rev-parse", "HEAD"));
  });

  function credentialHome(helperBody: string, config = "") {
    const home = temp.make();
    const calls = join(home, "helper-calls");
    const helper = join(home, "answering-helper");
    writeFileSync(helper, `#!/bin/sh\necho "$1 $(grep '^path=')" >> "${calls}"\n${helperBody}\nexit 0\n`, { mode: 0o755 });
    const later = join(home, "later-helper");
    writeFileSync(later, `#!/bin/sh\necho "later $1" >> "${calls}"\n[ "$1" = get ] && printf 'username=other\\npassword=not-this-one\\n'\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(home, ".gitconfig"), `[credential]\n\tuseHttpPath = true\n\thelper = ${helper}\n\thelper = ${later}\n${config}`);
    const seen = join(home, "quarantine-saw");
    const realGit = Bun.which("git")!;
    const fill = (url: string, label: string) => `printf 'url=%s\\n\\n' "${url}" | "${realGit}" "$@" credential fill 2>/dev/null | grep '^username=\\|^password=' | sed 's/^/${label} /' >> "${seen}"`;
    const networkCommandsResolveTheirCredential = [
      "#!/bin/sh",
      `case " $* " in *" init "*) [ -e "${home}/fail-init" ] && { echo "fatal: cannot write the quarantine" >&2; exit 128; }; exec "${realGit}" "$@" ;; *" ls-remote "*) listing=1 ;; *" fetch "*) listing= ;; *) exec "${realGit}" "$@" ;; esac`,
      `printf 'argv %s\\n' "$*" >> "${seen}"`,
      'for arg do case "$arg" in https://*) url=$arg ;; esac; done',
      "config=0",
      'for arg do [ "$arg" = -C ] && break; config=$((config + 1)); done',
      "index=0",
      'for arg do shift; [ "$index" -lt "$config" ] && set -- "$@" "$arg"; index=$((index + 1)); done',
      fill("$url", "source"),
      fill("${url%.git}-moved.git", "moved"),
      `[ -n "$listing" ] && [ ! -e "${home}/fail-listing" ] && { echo "packet:          git< 1111 HEAD filter" >&2; exit 0; }`,
      'echo "fatal: stopped by the test" >&2',
      "exit 128",
    ].join("\n");
    const bin = temp.make();
    writeFileSync(join(bin, "git"), `${networkCommandsResolveTheirCredential}\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, USER_ONLY_SETTING: "1" };
    return { env, calls, seen: () => readFileSync(seen, "utf8").trim().split("\n") };
  }

  test("an https fetch signs in with the credential the user's git resolves for that repository, and replays it for that URL only", async () => {
    const password = ["pretend", "pass", "x"].join("-");
    const home = credentialHome(`[ "$1" = get ] && [ -n "$USER_ONLY_SETTING" ] && printf 'username=x-access-token\\npassword=${password}\\n'`);
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toEqual({ outcome: "failed", error: "git fetch failed. Hedge hides git's message because it sent your credential for https://github.com/example/tools.git." });
    expect(readFileSync(home.calls, "utf8")).toBe("get path=example/tools.git\n");
    const saw = home.seen();
    expect(saw.filter((line) => line.startsWith("source "))).toEqual(["source username=x-access-token", `source password=${password}`, "source username=x-access-token", `source password=${password}`]);
    expect(saw.filter((line) => line.startsWith("moved ")).every((line) => line === "moved username=" || line === "moved password=")).toBe(true);
    expect(saw.filter((line) => line.startsWith("argv ")).some((line) => line.includes(password))).toBe(false);
  });

  test("a local git step that fails after the credential lookup still shows git's message, since it sent nothing", async () => {
    const home = credentialHome(`[ "$1" = get ] && printf 'username=x-access-token\\npassword=pretend\\n'`);
    writeFileSync(join(home.env.HOME, "fail-init"), "");
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toEqual({ outcome: "failed", error: "git init failed: fatal: cannot write the quarantine" });
  });

  test("a listing that fails after sending the credential hides git's message too", async () => {
    const home = credentialHome(`[ "$1" = get ] && printf 'username=x-access-token\\npassword=pretend\\n'`);
    writeFileSync(join(home.env.HOME, "fail-listing"), "");
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toEqual({ outcome: "failed", error: "git ls-remote failed. Hedge hides git's message because it sent your credential for https://github.com/example/tools.git." });
  });

  test("a token sent as the username with an empty password is replayed as it is", async () => {
    const home = credentialHome(`[ "$1" = get ] && printf 'username=token-as-user\\npassword=\\n'`);
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toMatchObject({ outcome: "failed" });
    expect(home.seen().filter((line) => line.startsWith("source ")).slice(0, 2)).toEqual(["source username=token-as-user", "source password="]);
  });

  test("a helper that declines with quit lets the fetch go on without a credential, and its text stays out of the error", async () => {
    const secretHelper = `printf 'quit=1\\n' # ${["pretend", "pass", "x"].join("-")}`;
    const home = credentialHome(`[ "$1" = get ] && ${secretHelper}`);
    const result = await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env });
    expect(result).toEqual({ outcome: "failed", error: "git fetch failed: fatal: stopped by the test" });
    expect(home.seen().some((line) => line.startsWith("source password=") && line !== "source password=")).toBe(false);
  });

  test("the credential lookup ignores the git config of the repository Hedge runs in", async () => {
    const password = ["pretend", "pass", "x"].join("-");
    const home = credentialHome(`[ "$1" = get ] && printf 'username=x-access-token\\npassword=${password}\\n'`);
    const checkout = temp.make();
    git(checkout, "init", "-q");
    git(checkout, "config", "credential.helper", "");
    const modulePath = join(import.meta.dir, "source-stage.ts");
    const script = `import { quarantinedFetch } from ${JSON.stringify(modulePath)};
console.log(JSON.stringify(await quarantinedFetch("example/tools", ${JSON.stringify(sha)}, ${JSON.stringify(temp.make())}, { env: ${JSON.stringify(home.env)} })));`;
    const runner = Bun.spawn([process.execPath, "-e", script], { cwd: checkout, env: home.env, stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    expect(JSON.parse(await new Response(runner.stdout).text())).toEqual({ outcome: "failed", error: "git fetch failed. Hedge hides git's message because it sent your credential for https://github.com/example/tools.git." });
    expect(home.seen().filter((line) => line.startsWith("source password="))).toEqual([`source password=${password}`, `source password=${password}`]);
  });

  test("after Hedge sends a credential, git's error text stays hidden, since the remote can echo it", async () => {
    const token = ["pretend", "token", "x"].join("-");
    const home = credentialHome(`[ "$1" = get ] && printf 'username=${token}\\npassword=\\n'`);
    const echoing = readFileSync(join(home.env.PATH.split(":")[0]!, "git"), "utf8").replace('echo "fatal: stopped by the test" >&2', 'echo "remote: you sent $HEDGE_SOURCE_USERNAME" >&2');
    writeFileSync(join(home.env.PATH.split(":")[0]!, "git"), echoing, { mode: 0o755 });
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toEqual({ outcome: "failed", error: "git fetch failed. Hedge hides git's message because it sent your credential for https://github.com/example/tools.git." });
  });

  test("an explicit empty username and password is replayed, and no helper answer means no replay helper", async () => {
    const answered = credentialHome(`[ "$1" = get ] && printf 'username=\\npassword=\\n'`);
    await quarantinedFetch("example/tools", sha, temp.make(), { env: answered.env });
    expect(answered.seen().filter((line) => line.startsWith("argv ")).every((line) => line.includes("credential.https://github.com/example/tools.git.helper="))).toBe(true);
    const silent = credentialHome("true", "");
    writeFileSync(join(silent.env.HOME, ".gitconfig"), "");
    await quarantinedFetch("example/tools", sha, temp.make(), { env: silent.env });
    expect(silent.seen().filter((line) => line.startsWith("argv ")).some((line) => line.includes(".helper="))).toBe(false);
  });

  test("an unreadable include in the user's git config leaves an https fetch anonymous instead of failing it", async () => {
    const home = credentialHome("true");
    writeFileSync(join(home.env.HOME, "broken"), "[broken\n");
    writeFileSync(join(home.env.HOME, ".gitconfig"), `[include]\n\tpath = ${join(home.env.HOME, "broken")}\n`);
    expect(await quarantinedFetch("example/tools", sha, temp.make(), { env: home.env })).toEqual({ outcome: "failed", error: "git fetch failed: fatal: stopped by the test" });
  });

  test("a credential helper that hangs is stopped with its process group at the timeout, and the fetch fails", async () => {
    const root = temp.make();
    const ready = join(root, "ready");
    const aliveFifo = join(root, "alive");
    expect(await Bun.spawn(["mkfifo", ready, aliveFifo]).exited).toBe(0);
    const waitReady = Bun.spawn(["cat", ready], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const alive = Bun.spawn(["cat", aliveFifo], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const home = credentialHome(`(exec 3>"${aliveFifo}"; printf "ok\\n" > "${ready}"; exec sleep 10) &\nwait`);
    let fire: (() => void) | undefined;
    const clock: FetchClock = { after(_ms, cb) { fire = cb; return () => { fire = undefined; }; } };
    const quarantine = temp.make();
    const pending = quarantinedFetch("example/tools", sha, quarantine, { env: home.env, timeoutMs: 12_000, clock });
    expect(await waitReady.exited).toBe(0);
    fire!();
    expect(await pending).toMatchObject({ outcome: "failed", error: expect.stringContaining("git credential timed out after 12 seconds") });
    expect(await alive.exited).toBe(0);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a long SSH error keeps git's final lines", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const refused = join(temp.make(), "refused-ssh");
    writeFileSync(refused, `#!/bin/sh\necho "ERROR: ${"x".repeat(600)}" >&2\nexit 255\n`, { mode: 0o755 });
    const result = await quarantinedFetch(source.url, undefined, temp.make(), { env: { ...source.env, GIT_SSH_COMMAND: refused } });
    expect(result).toMatchObject({ outcome: "failed", error: expect.stringMatching(/fatal: Could not read from remote repository\. Please make sure you have the correct access rights and the repository exists\.$/) });
  });

  test("a refused SSH sign-in reports the whole of git's message, not its last line", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const refused = join(temp.make(), "refused-ssh");
    const host = ["git", "github.com"].join("@");
    writeFileSync(refused, `#!/bin/sh\nprintf '${host}: Permission denied (publickey).\\r\\n' >&2\nexit 255\n`, { mode: 0o755 });
    const result = await quarantinedFetch(source.url, undefined, temp.make(), { env: { ...source.env, GIT_SSH_COMMAND: refused } });
    expect(result).toEqual({ outcome: "failed", error: `git ls-remote failed: ${host}: Permission denied (publickey). fatal: Could not read from remote repository. Please make sure you have the correct access rights and the repository exists.` });
  });

  test("git config from the caller's environment does not reach the fetch", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const head = git(source.work, "rev-parse", "HEAD");
    git(source.work, "commit", "-q", "--allow-empty", "-m", "decoy");
    git(source.work, "clone", "-q", "--bare", source.work, join(source.work, "../github.com/git/example/decoy.git"));
    const decoy = source.url.replace("tools", "decoy");
    const env = { ...source.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${decoy}.insteadOf`, GIT_CONFIG_VALUE_0: source.url };
    expect(fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env })).commitSha).toBe(head);
  });

  test("a submodule is refused by its tree entry, not failed by a blob read", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" }, { gitlinks: ["skills/jot/vendor"] });
    expect(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("160000")] });
  });

  test("a blob over the image limit is refused from the tree without being transferred", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n", "skills/jot/big.png": new Uint8Array(600 * 1024).fill(7) });
    const calls = join(temp.make(), "calls");
    const baseSsh = source.env.GIT_SSH_COMMAND!;
    const spy = join(temp.make(), "spy-ssh");
    writeFileSync(spy, `#!/bin/sh\necho "$2" >> "${calls}"\nexec "${baseSsh}" "$@"\n`, { mode: 0o755 });
    const quarantine = temp.make();
    expect(await quarantinedFetch(source.url, undefined, quarantine, { env: { ...source.env, GIT_SSH_COMMAND: spy } })).toEqual({ outcome: "refused", reasons: ["skills/jot/big.png is over the 512 KB fetch limit"] });
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(3);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a blob exactly at the image limit is transferred", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n", "skills/jot/big.png": new Uint8Array(512 * 1024).fill(7) });
    const entries = fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env })).entries;
    expect(entries.find((entry) => entry.path === "skills/jot/big.png")?.bytes.length).toBe(512 * 1024);
  });

  test("a remote that does not offer partial fetches fails before any object is transferred", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" }, { filters: false });
    const head = git(source.work, "rev-parse", "HEAD");
    const baseSsh = source.env.GIT_SSH_COMMAND!;
    const quarantine = temp.make();
    for (const ref of [undefined, head]) {
      const logDir = temp.make();
      const calls = join(logDir, "calls");
      const clientInput = join(logDir, "stdin");
      const spy = join(logDir, "spy-ssh");
      writeFileSync(spy, `#!/bin/sh\necho "$2" >> "${calls}"\ntee -a "${clientInput}" | "${baseSsh}" "$@"\n`, { mode: 0o755 });
      expect(await quarantinedFetch(source.url, ref, quarantine, { env: { ...source.env, GIT_SSH_COMMAND: spy } })).toMatchObject({ outcome: "failed", error: expect.stringContaining("partial fetches") });
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
      expect(readFileSync(clientInput, "utf8")).not.toContain("want ");
    }
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("fails when partial fetch filtering disappears on a later fetch connection", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    for (const dropOnCall of [2, 3]) {
      const counter = join(temp.make(), "count");
      const baseSsh = source.env.GIT_SSH_COMMAND!;
      const flaky = join(temp.make(), "flaky-ssh");
      writeFileSync(flaky, `#!/bin/sh\nn=0\n[ -f "${counter}" ] && n=$(cat "${counter}")\nn=$((n + 1))\necho "$n" > "${counter}"\nif [ "$n" -eq ${dropOnCall} ]; then\n  cd "${join(dirname(baseSsh), "github.com")}/\${1%@*}" || exit 128\n  exec sh -c "git -c uploadpack.allowFilter=false \${2#git-}"\nfi\nexec "${baseSsh}" "$@"\n`, { mode: 0o755 });
      const quarantine = temp.make();
      const result = await quarantinedFetch(source.url, undefined, quarantine, { env: { ...source.env, GIT_SSH_COMMAND: flaky } });
      expect(result).toMatchObject({ outcome: "failed", error: expect.stringContaining("partial fetches") });
      expect(readdirSync(quarantine)).toEqual([]);
    }
  });

  test("timeout kills the entire git helper process group and cleans up without waiting for lingering stderr", async () => {
    const root = temp.make();
    const ready = join(root, "ready");
    const aliveFifo = join(root, "alive");
    expect(await Bun.spawn(["mkfifo", ready, aliveFifo]).exited).toBe(0);
    const waitReady = Bun.spawn(["cat", ready], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const alive = Bun.spawn(["cat", aliveFifo], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const hanging = join(root, "hang-ssh");
    writeFileSync(hanging, `#!/bin/sh\n(exec 3>"${aliveFifo}"; printf "ok\\n" > "${ready}"; exec sleep 10) &\nwait\n`, { mode: 0o755 });
    const quarantine = temp.make();
    let fire: (() => void) | undefined;
    const clock: FetchClock = { after(_ms, cb) { fire = cb; return () => { fire = undefined; }; } };
    const pending = quarantinedFetch("git@github.com:example/tools.git", undefined, quarantine, {
      env: { PATH: process.env.PATH, HOME: root, GIT_SSH_COMMAND: hanging, GIT_SSH_VARIANT: "simple" },
      timeoutMs: 12_000,
      clock,
    });
    expect(await waitReady.exited).toBe(0);
    fire!();
    expect(await pending).toMatchObject({ outcome: "failed", error: expect.stringContaining("timed out after 12 seconds") });
    expect(await alive.exited).toBe(0);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("parent SIGTERM stops detached git helpers and removes quarantine", async () => {
    const root = temp.make();
    const ready = join(root, "ready");
    const aliveFifo = join(root, "alive");
    expect(await Bun.spawn(["mkfifo", ready, aliveFifo]).exited).toBe(0);
    const waitReady = Bun.spawn(["cat", ready], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const alive = Bun.spawn(["cat", aliveFifo], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const hanging = join(root, "hang-ssh");
    writeFileSync(hanging, `#!/bin/sh\n(exec 3>"${aliveFifo}"; printf "ok\\n" > "${ready}"; exec sleep 10) &\nwait\n`, { mode: 0o755 });
    const quarantine = join(root, "q");
    const modulePath = join(import.meta.dir, "source-stage.ts");
    const script = `import { quarantinedFetch } from ${JSON.stringify(modulePath)};
await quarantinedFetch("git@github.com:example/tools.git", undefined, ${JSON.stringify(quarantine)}, {
  env: { PATH: process.env.PATH, HOME: ${JSON.stringify(root)}, GIT_SSH_COMMAND: ${JSON.stringify(hanging)}, GIT_SSH_VARIANT: "simple" },
});`;
    const runner = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    expect(await waitReady.exited).toBe(0);
    runner.kill("SIGTERM");
    await runner.exited;
    expect(runner.signalCode).toBe("SIGTERM");
    expect(await alive.exited).toBe(0);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a SIGTERM that lands right after git is spawned still stops git and removes quarantine", async () => {
    const root = temp.make();
    const ready = join(root, "ready");
    const aliveFifo = join(root, "alive");
    expect(await Bun.spawn(["mkfifo", ready, aliveFifo]).exited).toBe(0);
    const alive = Bun.spawn(["cat", aliveFifo], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const hanging = join(root, "hang-ssh");
    writeFileSync(hanging, `#!/bin/sh\n(exec 3>"${aliveFifo}"; printf "ok\\n" > "${ready}"; exec sleep 10) &\nwait\n`, { mode: 0o755 });
    const quarantine = join(root, "q");
    const modulePath = join(import.meta.dir, "source-stage.ts");
    // Reading the ready pipe blocks until git's helper runs, so the signal always finds a live git.
    const script = `import { readFileSync } from "node:fs";
import { quarantinedFetch } from ${JSON.stringify(modulePath)};
const spawn = Bun.spawn;
Bun.spawn = (argv, options) => {
  const child = spawn(argv, options);
  if (argv.includes("ls-remote")) {
    readFileSync(${JSON.stringify(ready)});
    process.kill(process.pid, "SIGTERM");
  }
  return child;
};
await quarantinedFetch("git@github.com:example/tools.git", undefined, ${JSON.stringify(quarantine)}, {
  env: { PATH: process.env.PATH, HOME: ${JSON.stringify(root)}, GIT_SSH_COMMAND: ${JSON.stringify(hanging)}, GIT_SSH_VARIANT: "simple" },
});`;
    const runner = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    await runner.exited;
    expect(runner.signalCode).toBe("SIGTERM");
    expect(readdirSync(quarantine)).toEqual([]);
    expect(await alive.exited).toBe(0);
  });

  test("a git that cannot start leaves no signal handler behind", async () => {
    const root = temp.make();
    const events = ["SIGINT", "SIGTERM", "exit"];
    const listeners = () => events.map((event) => process.listenerCount(event));
    const before = listeners();
    const fetched = quarantinedFetch("git@github.com:example/tools.git", undefined, join(root, "q"), { env: { PATH: join(root, "no-git"), HOME: root } });
    expect((await fetched).outcome).toBe("failed");
    expect(listeners()).toEqual(before);
  });

  test("preserves a caller's process.once SIGTERM handler instead of re-raising SIGTERM", async () => {
    const root = temp.make();
    const ready = join(root, "ready");
    const aliveFifo = join(root, "alive");
    expect(await Bun.spawn(["mkfifo", ready, aliveFifo]).exited).toBe(0);
    const waitReady = Bun.spawn(["cat", ready], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const alive = Bun.spawn(["cat", aliveFifo], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    const hanging = join(root, "hang-ssh");
    writeFileSync(hanging, `#!/bin/sh\n(exec 3>"${aliveFifo}"; printf "ok\\n" > "${ready}"; exec sleep 10) &\nwait\n`, { mode: 0o755 });
    const quarantine = join(root, "q");
    const modulePath = join(import.meta.dir, "source-stage.ts");
    const script = `import { quarantinedFetch } from ${JSON.stringify(modulePath)};
let handled = false;
process.once("SIGTERM", () => { handled = true; });
const result = await quarantinedFetch("git@github.com:example/tools.git", undefined, ${JSON.stringify(quarantine)}, {
  env: { PATH: process.env.PATH, HOME: ${JSON.stringify(root)}, GIT_SSH_COMMAND: ${JSON.stringify(hanging)}, GIT_SSH_VARIANT: "simple" },
});
console.log(JSON.stringify({ handled, result }));`;
    const runner = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    expect(await waitReady.exited).toBe(0);
    runner.kill("SIGTERM");
    const [code, stdout] = await Promise.all([runner.exited, new Response(runner.stdout).text()]);
    expect(code).toBe(0);
    expect(runner.signalCode).toBeNull();
    expect(JSON.parse(stdout.trim())).toMatchObject({ handled: true, result: { outcome: "failed", error: expect.stringContaining("interrupted by SIGTERM") } });
    expect(await alive.exited).toBe(0);
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("ignores memory or size phrases printed in an SSH banner when git fetch exits 0", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" });
    const baseSsh = source.env.GIT_SSH_COMMAND!;
    const noisy = join(temp.make(), "banner-ssh");
    writeFileSync(noisy, `#!/bin/sh\necho "Welcome: never run out of memory or send a file too large" >&2\nexec "${baseSsh}" "$@"\n`, { mode: 0o755 });
    const result = fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env: { ...source.env, GIT_SSH_COMMAND: noisy } }));
    expect(result.entries.map((entry) => entry.path)).toEqual(["skills/jot/SKILL.md"]);
    await result.cleanup();
  });

  test("refuses a commit whose decompressed metadata exceeds the commit limit", async () => {
    const root = temp.make();
    const work = join(root, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "README.md"), "hi\n");
    git(work, "add", ".");
    const messageFile = join(root, "msg.txt");
    writeFileSync(messageFile, "x".repeat(80 * 1024));
    git(work, "commit", "-q", "-F", messageFile);
    git(root, "clone", "-q", "--bare", work, join(root, "github.com", "git", "example/tools.git"));
    const ssh = join(root, "ssh");
    writeFileSync(ssh, `#!/bin/sh\ncd "${join(root, "github.com", "git")}" || exit 128\nexec sh -c "git -c uploadpack.allowFilter=true \${2#git-}"\n`, { mode: 0o755 });
    const quarantine = temp.make();
    expect(await quarantinedFetch("git@github.com:example/tools.git", undefined, quarantine, {
      env: { PATH: process.env.PATH, HOME: root, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple" },
    })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("64 KB")] });
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("refuses a tree whose recursive listing exceeds the stdout byte limit", async () => {
    const files: Record<string, string> = {};
    const prefix = "a".repeat(120);
    for (let index = 0; index < 1500; index += 1) files[`${prefix}/${String(index).padStart(4, "0")}-${"b".repeat(80)}.md`] = "x\n";
    const source = served(files);
    const quarantine = temp.make();
    expect(await quarantinedFetch(source.url, undefined, quarantine, { env: source.env })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("256 KB")] });
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("refuses a blob fetch whose incoming pack exceeds the transfer limit", async () => {
    const files: Record<string, Uint8Array> = { "skills/jot/SKILL.md": encode("x\n") };
    const { randomBytes } = await import("node:crypto");
    for (let index = 0; index < 25; index += 1) files[`skills/jot/b${index}.bin`] = randomBytes(420 * 1024);
    const source = served(files);
    const quarantine = temp.make();
    expect(await quarantinedFetch(source.url, undefined, quarantine, { env: source.env })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("MB")] });
    expect(readdirSync(quarantine)).toEqual([]);
  });

  test("a path that starts with a byte order mark keeps it and is refused", async () => {
    const source = served({ "packs/tools/pack.json": "{}\n", "\ufeffREADME.md": "x\n" });
    expect(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env })).toMatchObject({ outcome: "refused", reasons: [expect.stringContaining("characters")] });
  });

  test("a SHA-256 repository is fetched by its 64-character commit", async () => {
    const source = served({ "skills/jot/SKILL.md": "x\n" }, { objectFormat: "sha256" });
    const head = git(source.work, "rev-parse", "HEAD");
    expect(head).toHaveLength(64);
    expect(fetched(await quarantinedFetch(source.url, undefined, temp.make(), { env: source.env })).commitSha).toBe(head);
    expect(fetched(await quarantinedFetch(source.url, head, temp.make(), { env: source.env })).entries.map((entry) => entry.path)).toEqual(["skills/jot/SKILL.md"]);
  });
});

describe("verified commit directories", () => {
  function setup() {
    const home = temp.make();
    return { home, cache: join(home, ".local/share/hedge/sources") };
  }

  test("a commit is written once into its own directory with exact modes and a private manifest", async () => {
    const { home, cache } = setup();
    const dir = await materializeVerifiedSource(home, cache, repoKey, sha.toUpperCase(), tree);
    expect(dir).toBe(join(cache, ".verified", repoHash(repoKey), sha));
    expect(verifiedSourceDir(cache, repoKey, sha)).toBe(dir);
    expect(readFileSync(join(dir, "skills/jot/run.sh"), "utf8")).toBe("echo hi\n");
    expect(statSync(join(dir, "skills/jot/run.sh")).mode & 0o777).toBe(0o755);
    expect(statSync(join(dir, "README.md")).mode & 0o777).toBe(0o644);
    expect(statSync(verifiedManifestPath(cache, repoKey, sha)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(dir)).sort()).toEqual([sha, `${sha}.manifest.json`]);
    expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: true, dir, treeDigest: treeDigest(tree) });
  });

  test("an existing verified commit is kept as it is", async () => {
    const { home, cache } = setup();
    const dir = await materializeVerifiedSource(home, cache, repoKey, sha, tree);
    expect(await materializeVerifiedSource(home, cache, repoKey, sha, [file("README.md", "# Other\n")])).toBe(dir);
    expect(readdirSync(join(dir, "skills/jot")).sort()).toEqual(["SKILL.md", "run.sh"]);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# Tools\n");
  });

  test("an unsafe tree or a linked parent folder is never written", async () => {
    const { home, cache } = setup();
    await expect(materializeVerifiedSource(home, cache, repoKey, sha, [file("../escape.md", "x")])).rejects.toThrow("normalized");
    await expect(materializeVerifiedSource(home, cache, repoKey, "main", tree)).rejects.toThrow("commit SHA");
    const elsewhere = temp.make();
    mkdirSync(join(home, ".local/share/hedge"), { recursive: true });
    symlinkSync(elsewhere, cache);
    await expect(materializeVerifiedSource(home, cache, repoKey, sha, tree)).rejects.toThrow("real directory");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  describe("tampering is caught on every load", () => {
    const tamperings: Array<[string, (dir: string) => void, string]> = [
      ["a changed byte", (dir) => writeFileSync(join(dir, "README.md"), "# Tooks\n"), "README.md differs"],
      ["a flipped executable bit", (dir) => chmodSync(join(dir, "skills/jot/run.sh"), 0o644), "executable bit"],
      ["an added file", (dir) => writeFileSync(join(dir, "skills/jot/extra.md"), "x"), "skills/jot/extra.md"],
      ["an unexpected folder", (dir) => mkdirSync(join(dir, "skills/jot/extra-dir/nested"), { recursive: true }), "skills/jot/extra-dir"],
      ["a missing file", (dir) => rmSync(join(dir, "README.md")), "README.md is missing"],
      ["a file replaced by a link", (dir) => {
        rmSync(join(dir, "README.md"));
        symlinkSync("/etc/hostname", join(dir, "README.md"));
      }, "symbolic link"],
    ];
    for (const [name, tamper, reason] of tamperings) {
      test(name, async () => {
        const { home, cache } = setup();
        const dir = await materializeVerifiedSource(home, cache, repoKey, sha, tree);
        tamper(dir);
        expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: false, reason: expect.stringContaining(reason) });
        await expect(materializeVerifiedSource(home, cache, repoKey, sha, tree)).rejects.toThrow(reason);
      });
    }

    test("a linked parent folder", async () => {
      const { home, cache } = setup();
      await materializeVerifiedSource(home, cache, repoKey, sha, tree);
      const moved = join(temp.make(), "verified");
      renameSync(join(cache, ".verified"), moved);
      symlinkSync(moved, join(cache, ".verified"));
      expect(lstatSync(join(cache, ".verified")).isSymbolicLink()).toBe(true);
      expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: false, reason: expect.stringContaining("real directory") });
    });

    test("a manifest replaced by a pipe", async () => {
      const { home, cache } = setup();
      await materializeVerifiedSource(home, cache, repoKey, sha, tree);
      rmSync(verifiedManifestPath(cache, repoKey, sha));
      Bun.spawnSync(["mkfifo", verifiedManifestPath(cache, repoKey, sha)]);
      expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: false, reason: expect.stringContaining("not a regular file") });
    });

    test("an oversized sparse manifest", async () => {
      const { home, cache } = setup();
      await materializeVerifiedSource(home, cache, repoKey, sha, tree);
      truncateSync(verifiedManifestPath(cache, repoKey, sha), 64 * 1024 * 1024);
      expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: false, reason: expect.stringContaining("256 KB limit") });
    });

    test("a missing commit directory", async () => {
      const { home, cache } = setup();
      expect(await verifyMaterializedSource(home, cache, repoKey, sha)).toEqual({ ok: false, reason: expect.stringContaining("missing") });
    });
  });
});

describe("source diffs", () => {
  test("lists added, removed, mode, and line changes in path order with hidden characters shown", () => {
    const before = [file("a.md", "one\ntwo\nthree\n"), file("gone.md", "x"), file("run.sh", "echo\n"), file("same.md", "s")];
    const after = [file("a.md", "one\n2\nthree\nfour‮\n"), file("new.md", "y"), file("run.sh", "echo\n", "100755"), file("same.md", "s")];
    expect(diffSourceFiles(before, after)).toBe(["changed a.md", "  -two", "  +2", "  +four<U+202E>", "removed gone.md", "added new.md", "mode run.sh 100644 -> 100755"].join("\n"));
    expect(diffSourceFiles(after, after)).toBe("");
    expect(diffSourceFiles([file("a.md", "x\n")], [file("a.md", "\ufeffx\n")])).toBe(["changed a.md", "  -x", "  +<U+FEFF>x"].join("\n"));
  });

  test("a binary change has no line diff and a long diff is cut with a count", () => {
    expect(diffSourceFiles([{ path: "a.png", mode: "100644", bytes: new Uint8Array([0x89, 0xff]) }], [{ path: "a.png", mode: "100644", bytes: new Uint8Array([0x89, 0xfe]) }])).toBe("changed a.png (no line diff)");
    const lines = Array.from({ length: 2500 }, (_, index) => `line ${index}`).join("\n");
    const diff = diffSourceFiles([file("a.md", "")], [file("a.md", lines)]).split("\n");
    expect(diff).toHaveLength(2001);
    expect(diff.at(-1)).toBe("... 502 more lines");
  });
});

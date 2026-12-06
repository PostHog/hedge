import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { git, isolateGit, tempDirs } from "../testing/git.ts";
import { getShHarness, onLinuxHost } from "../testing/get-sh.ts";
import { listInProfile, overSsh, pairing, profileForBox, sshHosts } from "./devbox.ts";
import { boxHome, deadEnvironmentToken, fakeMachine, hedgeSetup, machineFile, onBox, remote } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());
const { engine, sandbox, shellEnv } = getShHarness();

function homeWithHosts(config = "Host node-1\n  HostName 10.0.0.5\nHost *.internal !bastion\nhost node-2 node-3\nMatch host x\n") {
  const home = temp.make("home-");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh/config"), config);
  return home;
}

describe("the devbox over SSH", () => {
  test("lists the concrete hosts in ~/.ssh/config", () => {
    expect(sshHosts(homeWithHosts())).toEqual(["node-1", "node-2", "node-3"]);
    expect(sshHosts(temp.make("home-"))).toEqual([]);
  });

  test("runs box commands over SSH with the tools on PATH, in a scratch directory when asked", async () => {
    const box = fakeMachine(temp.make("home-"));
    await overSsh(box.machine, "node-1").exec(["codex", "exec", "it's ok"], { cwd: "/tmp/x", timeoutMs: 20000 });
    expect(box.calls[0]).toEqual({
      command: ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "node-1", `PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; d=$(mktemp -d) && cd "$d" && codex exec 'it'\\''s ok'; s=$?; cd / && rm -rf "$d"; exit $s`],
      timeoutMs: 20000,
    });
  });

  test("reads the origin and the code from t3 pair", () => {
    expect(pairing("Pairing with box.\n\nPairing URL: https://box.example/pair#token=x\nApp link: t3://x\nToken: ABC123\n")).toEqual({ url: "https://box.example", code: "ABC123" });
    expect(pairing("no server running")).toBeUndefined();
  });

  onLinuxHost("installs Hedge on the chosen host, signs it in with the codes shown here, applies the profile, and links T3 Code both ways", async () => {
    const home = homeWithHosts();
    const node = sandbox("Linux");
    const box = fakeMachine(home, { "box:github": 1, "box:claude": 1, "box:chatgpt": 2, "box:t3": 1 }, { installerEnv: shellEnv(node), exits: { "box:chatgpt": 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter"], ["", "", "", "1"], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain("? Which SSH host is your devbox?");
    expect(result.output).toContain("  1) node-1");
    expect(result.output).toContain("  Devbox          node-1: the same profile, signed in, linked with T3 Code here, and it makes signed commits.");
    expect(result.output).toContain("  ✓ node-1 makes signed commits");
    expect(machineFile(home).devboxes).toEqual(["node-1"]);

    const onTheBox = remote(box);
    const nodeHome = boxHome(home, "node-1");
    expect(git(join(nodeHome, ".local/share/hedge/engine"), "rev-parse", "HEAD")).toBe(git(engine.repo, "rev-parse", "main"));
    const installed = Bun.spawnSync(["sh", "-c", 'PATH="$HOME/.local/bin:$PATH"; command -v hedge && hedge --help'], { cwd: nodeHome, env: { PATH: node.bin, HOME: nodeHome } });
    expect(installed.stderr.toString()).toBe("");
    expect(installed.stdout.toString()).toStartWith(`${join(nodeHome, ".local/bin/hedge")}\nHedge: one setup for T3 Code, agents, and your workflows\n`);
    expect(installed.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(nodeHome, ".config/hedge/machine.json"), "utf8"))).toEqual({ schema: 1, role: "devbox", name: "node-1", os: "linux" });
    expect(onTheBox).toContain("gh auth login --hostname github.com --git-protocol https --web --scopes repo,read:org,admin:public_key,admin:ssh_signing_key,workflow");
    expect(onTheBox).toContain("gh auth setup-git");
    expect(onTheBox).toContainEqual(expect.stringContaining(`gh repo clone https://github.com/nora/nora-hedge.git "$HOME/.local/share/hedge/profile" -- -q && sh "$HOME/.local/share/hedge/engine/get.sh" --ref main --profile "$HOME/.local/share/hedge/profile"`));
    expect((await overSsh(box.machine, "node-1").exec(["codex", "exec", "ok"])).code).toBe(0);
    expect(onTheBox).toContain("t3 up --connect --yes --headless");
    expect(box.runs).toContainEqual({ command: ["ssh", "-t", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "node-1", expect.stringContaining("claude auth login")], input: true });
    expect(box.opened).toEqual(["https://github.com/login/device"]);
    const here = box.calls.map((call) => call.command.join(" "));
    expect(here).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
    expect(onTheBox).toContain(`t3 pair --ttl 5m --label ${hostname()}`);
    expect(onTheBox).not.toContainEqual(expect.stringContaining("t3 environment link"));
    expect(here).not.toContain("t3 pair --ttl 5m --label node-1");
    expect(result.output).toContain("  · node-1 does not link back to this machine, because T3 Connect is off here. Turn it on with t3 up --connect, and T3 Code on node-1 can pair with this machine.");
  });

  test("links back from the devbox when T3 Connect is on here, and installs the engine of a tracking profile from main", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { connectHere: true });
    const result = await hedgeSetup(home, ["--preset", "starter", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(remote(box)).toContain("t3 environment link https://here.relay.example --pairing-code HERECODE --access full-access");

    const dir = join(home, ".local/share/hedge/profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, engine: { ...file.engine, ref: "v0.1.0", channel: "track" } }));
    expect((await profileForBox(box.machine, dir)).engineRef).toBe("main");
  });

  test("links the devbox at the tunnel hostname that t3 connect status prints, not at the shared relay", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { cliPrintsTunnel: true });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
    expect(box.sessions()).toEqual([]);
  });

  test("with a T3 CLI that prints no tunnel hostname, reads it from the T3 server there with a session it revokes and never shows", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { connectHere: true });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
    expect(remote(box)).toContain("t3 environment link https://here.relay.example --pairing-code HERECODE --access full-access");
    const sessions = box.sessions();
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.filter((session) => !session.revoked)).toEqual([]);
    for (const { token } of sessions) {
      expect(result.output).not.toContain(token);
      expect(box.calls.flatMap((call) => call.command)).not.toContainEqual(expect.stringContaining(token));
    }
  });

  test("stops before linking, and says to update T3 Code, when neither the T3 CLI nor its server gives the tunnel hostname", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { serverWithoutLinkState: ["box"] });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("node-1 has no T3 Connect address yet. Update T3 Code on node-1, then run hedge setup again.");
    expect(box.calls.map((call) => call.command.join(" "))).not.toContainEqual(expect.stringContaining("t3 environment link"));
    expect(box.sessions().filter((session) => !session.revoked)).toEqual([]);
  });

  const limitRefusal = "[10:02:11.904] WARN (#12): T3 Connect could not provision the managed tunnel\n    error: 'Relay managed tunnel limit reached: this account allows at most 3 tunnels'\n";
  const serverStart = "[10:02:11.120] INFO (#12): Listening on http://127.0.0.1:3773\n";

  function nodeWithServiceLog(log: string) {
    const home = homeWithHosts();
    const path = join(boxHome(home, "node-1"), ".t3/userdata/logs/boot-service.log");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, log);
    return home;
  }

  test("names the T3 Connect tunnel limit and the way out when the relay gave node-1 no tunnel", async () => {
    const home = nodeWithServiceLog(`${serverStart}${limitRefusal}[10:02:12.001] INFO (#12): Agent scopes are on\n`);
    const box = fakeMachine(home, {}, { tunnelStartsAfter: Number.POSITIVE_INFINITY });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("node-1 has no T3 Connect tunnel: T3 Code there says Relay managed tunnel limit reached: this account allows at most 3 tunnels. Free one: run t3 connect logout on a machine that no longer needs T3 Connect, or unlink it in T3 Connect. Then run systemctl --user restart t3code.service on node-1, and run hedge setup again.");
    expect(result.output).not.toContain("Update T3 Code on node-1");
  });

  test("does not blame the tunnel limit that T3 Code on node-1 hit before its last restart", async () => {
    const home = nodeWithServiceLog(`${serverStart}${limitRefusal}${serverStart}[10:09:40.300] WARN (#12): Relay client exited; restarting\n`);
    const box = fakeMachine(home, {}, { tunnelStartsAfter: Number.POSITIVE_INFINITY });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.output).toContain("node-1 has no T3 Connect address yet. Update T3 Code on node-1, then run hedge setup again.");
    expect(result.output).not.toContain("tunnel limit");
  });

  test.each([
    ["a server record that is not on this machine", { runtimeOrigin: "http://192.0.2.7:41773" }],
    ["a loopback-looking name on another domain", { runtimeOrigin: "http://127.0.0.1.evil.example:41773" }],
    ["userinfo in front of another host", { runtimeOrigin: "http://127.0.0.1@evil.example:41773" }],
    ["an https origin", { runtimeOrigin: "https://127.0.0.1:41773" }],
    ["a pid that is not a number", { runtimePid: "4242" }],
    ["a pid that names every process", { runtimePid: -1 }],
    ["a pid of 0", { runtimePid: 0 }],
    ["a pid that is not whole", { runtimePid: 4242.5 }],
    ["localhost, which curl and T3 may resolve to different listeners", { runtimeOrigin: "http://localhost:41773" }],
    ["a server record whose process is gone", { serverGone: true }],
  ])("never issues a T3 session for %s", async (_, server) => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, server);
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.output).toContain("node-1 has no T3 Connect address yet. Update T3 Code on node-1, then run hedge setup again.");
    expect(box.sessions()).toEqual([]);
  });

  test("reads the tunnel from a T3 server that its record names in another spelling and at another port", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { runtimeOrigin: "HTTP://127.0.0.1:52000/path?q=x" });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(remote(box)).toContainEqual(expect.stringContaining("http://127.0.0.1:52000/api/connect/link-state"));
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
  });

  test.each([
    ["signed in but not linked", { authenticated: true, linked: false }],
    ["linked but not signed in", { authenticated: false, linked: true }],
  ])("never links a box whose T3 Connect is %s", async (_, boxConnect) => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { boxConnect, exits: { "box:t3": 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.output).toContain("but Link T3 Connect on node-1 still does not pass its check");
    expect(box.calls.map((call) => call.command.join(" "))).not.toContainEqual(expect.stringContaining("t3 environment link"));
    expect(box.sessions()).toEqual([]);
  });

  test.each([
    ["~ that T3 expands", () => "~/.t3"],
    ["a relative path that T3 resolves", () => "relative/t3"],
    ["blanks that T3 ignores", () => "  "],
    ["a trailing blank that T3 trims", (home: string) => `${home}/t3 `],
    ["a .. that T3 resolves before the link it passes through", (home: string) => (mkdirSync(join(home, "deep", "inner"), { recursive: true }), symlinkSync(join(home, "deep", "inner"), join(home, "x")), `${home}/x/../t3`)],
    ["a trailing .. that T3 resolves before the link it passes through", (home: string) => (mkdirSync(join(home, "deep", "inner"), { recursive: true }), symlinkSync(join(home, "deep", "inner"), join(home, "x")), `${home}/x/..`)],
  ])("never issues a T3 session when T3CODE_HOME holds %s", async (_, t3Home) => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { t3Home: t3Home(home), connectHere: true });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.output).toContain("node-1 has no T3 Connect address yet.");
    expect(box.sessions()).toEqual([]);
    expect(box.calls.flatMap((call) => call.command).join(" ")).not.toContain(":6666");
  });

  test("reads the T3 record under an absolute T3CODE_HOME, and none while a dev server moves T3's state", async () => {
    const home = homeWithHosts();
    const custom = fakeMachine(home, {}, { t3Home: join(home, "custom-t3") });
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], custom)).code).toBe(0);
    expect(remote(custom)).toContainEqual(expect.stringContaining("http://127.0.0.1:41773/api/connect/link-state"));

    const devHome = homeWithHosts();
    const dev = fakeMachine(devHome, {}, { devServerUrl: "http://127.0.0.1:5173" });
    expect((await hedgeSetup(devHome, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], dev)).output).toContain("node-1 has no T3 Connect address yet.");
    expect(dev.sessions()).toEqual([]);
  });

  test.each([
    ["the IPv6 loopback", { runtimeOrigin: "http://[::1]:41773" }, "box-1.relay.example", "http://[::1]:41773/api/connect/link-state"],
    ["a recorded pid other than the usual one", { runtimePid: 77 }, "box-1.relay.example", undefined],
  ])("links the box through %s", async (_, server, tunnel, lookup) => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, server);
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain(`t3 environment link https://${tunnel} --pairing-code BOXCODE --access full-access`);
    if (lookup) expect(remote(box)).toContainEqual(expect.stringContaining(lookup));
  });

  test("waits for a tunnel that is still starting after T3 Connect links", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { tunnelStartsAfter: 3 });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("t3 environment link https://box-1.relay.example --pairing-code BOXCODE --access full-access");
    expect(box.sessions().filter((session) => !session.revoked)).toEqual([]);
  });

  test("waits for this machine's tunnel that is still starting, then links back from the devbox", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { connectHere: true, hereTunnelStartsAfter: 3 });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.peerLinks.box).toEqual(["https://here.relay.example"]);
    expect(box.sessions().filter((session) => !session.revoked)).toEqual([]);
  });

  test("stops when T3 Connect is on here but its tunnel address cannot be found, instead of calling it off", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { connectHere: true, serverWithoutLinkState: ["here"] });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.code).toBe(1);
    expect(result.output).toContain("T3 Connect is on here, but Hedge could not find this machine's tunnel address. Update T3 Code here, then run hedge setup again so node-1 links back.");
    expect(result.output).not.toContain("because T3 Connect is off here");
  });

  test("a skip, or no host in ~/.ssh/config, leaves a plan for this machine only", async () => {
    for (const home of [homeWithHosts(), temp.make("home-")]) {
      const box = fakeMachine(home);
      const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", "", ""], box);
      expect(result.code).toBe(0);
      expect(result.output).toContain("  ✓ No devbox for now. Add one later with hedge machine add <host>.");
      expect(remote(box)).toEqual([]);
      expect(machineFile(home).devboxes).toEqual([]);
    }
  });

  test("a box whose Claude token from its environment is dead stops with how to refresh it, not with claude auth login", async () => {
    const home = homeWithHosts();
    const box = fakeMachine(home, {}, { claude: { "box:claude": deadEnvironmentToken } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-1"], ["", "", ""], box);
    expect(result.output).toContain("The CLAUDE_CODE_OAUTH_TOKEN that node-1 gets from its environment is no longer valid");
    expect(result.output).toContain("hogli devbox:setup --configure-claude");
    expect(box.runs.map((run) => run.command.join(" "))).not.toContainEqual(expect.stringContaining("claude auth login"));
  });

  test("--devbox picks the host without asking, and a run without a person lists the box sign-ins it needs", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { "box:github": 1 });
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "node-9"], [], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("  Sign in to GitHub on node-9: do it once in a terminal, then run hedge setup again");
    expect(remote(box)).toContainEqual(expect.stringContaining("--install-only"));
    expect(box.starts).toEqual([]);
  });

  test("hedge setup refuses a devbox name the hub cannot use, or a pool box name, and its list of SSH hosts leaves them out", async () => {
    for (const [host, says] of [
      ["box-7", "hedge setup: box-7 is a pool box name. Names that start with box- are kept for the boxes the hub starts; give the devbox another SSH name."],
      ["Node-1", "hedge setup: Node-1 is not a name the hub can use."],
    ]) {
      const home = temp.make("home-");
      const box = fakeMachine(home);
      const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", host!], [], box);
      expect(result.code).toBe(2);
      expect(result.output).toStartWith(says!);
      expect(remote(box)).toEqual([]);
    }
    const home = homeWithHosts("Host box-1 Node-2 node-3\n");
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", "", "1"], fakeMachine(home));
    expect(result.output).toContain("  1) node-3");
    expect(result.output).not.toContain(") box-1");
    expect(result.output).not.toContain(") Node-2");
    expect(machineFile(home).devboxes).toEqual(["node-3"]);
  });
});

test("listing a devbox in the profile names the hub that another machine saved while it listed the box", async () => {
  const root = temp.make("listed-");
  const origin = join(root, "remote.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const dir = join(root, "profile");
  git(root, "clone", "-q", origin, dir);
  const answers = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "claude", settings: {}, workflows: {}, hub: "old-hub", devboxes: ["node-1"] };
  writeFileSync(join(dir, "hedge.json"), JSON.stringify(answers, null, 2) + "\n");
  git(dir, "add", "hedge.json");
  git(dir, "commit", "-q", "-m", "Start");
  git(dir, "push", "-q", "-u", "origin", "main");
  const elsewhere = join(root, "elsewhere");
  git(root, "clone", "-q", origin, elsewhere);
  writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...answers, hub: "new-hub" }, null, 2) + "\n");
  git(elsewhere, "commit", "-q", "-am", "Move the hub");
  const hook = join(dir, ".git/hooks/reference-transaction");
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] && grep -q ' ORIG_HEAD$' || exit 0\n[ -e '${root}/pushed' ] && exit 0\ntouch '${root}/pushed'\nunset GIT_DIR GIT_INDEX_FILE\ncd '${elsewhere}' && git push -q\n`);
  chmodSync(hook, 0o755);
  expect(await listInProfile(dir, "node-2")).toBe("new-hub");
  expect(JSON.parse(git(origin, "show", "main:hedge.json"))).toMatchObject({ hub: "new-hub", devboxes: ["node-1", "node-2"] });
});

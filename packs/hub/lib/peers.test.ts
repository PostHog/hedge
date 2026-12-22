import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { installPeerConfig, linkPeers, peerConfig, peerDoctor, peersCommand, peersToRenew, renewPeers, restorePeers, unlinkPeer, type PeerLink } from "./peers.ts";
import { modeOf } from "./run-testing.ts";
import { fakeMachine, linkedHere, ok, writeHome } from "./testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const t3 = (home: string) => join(home, ".local/bin/t3");

test("unlinking a peer forgets only that peer's link and forward, never a box", async () => {
  const home = temp.make("hedge-peers-");
  const box = linkedHere(home);
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-peer", port: 21001 }) });
  const { machine, calls } = fakeMachine(home);
  expect(await unlinkPeer(machine, "devbox-2")).toBe(true);
  expect(calls).toEqual([`run ${t3(home)} environment unlink env-peer`, "run systemctl --user stop hedge-peer-devbox-2-t3.service"]);
  expect(existsSync(join(home, ".config/hedge/peer-links/devbox-2.json"))).toBe(false);
  expect(existsSync(box)).toBe(true);
});

test("linking peers never targets this machine and names each peer it could not link", async () => {
  const forwarded: string[] = [];
  const { machine, lines } = fakeMachine(temp.make("hedge-peers-"), {
    run: async (argv) => {
      if (argv[2] === "list") return { ...ok, stdout: "[]" };
      if (argv[0] !== "systemd-run") return ok;
      forwarded.push(argv.find((arg) => arg.startsWith("--unit="))!);
      return { ...ok, code: 1, stderr: "no user bus" };
    },
  });
  expect(await linkPeers(machine)).toBe(1);
  expect(lines).toContain("not linked: my-hub, devbox-2");
  expect(forwarded).toEqual(["--unit=hedge-peer-my-hub-t3", "--unit=hedge-peer-devbox-2-t3"]);
});

test("a peer link forwards the peer's T3 over the person's own SSH config, pairs with a code made there, and records the link with mode 600", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, calls } = fakeMachine(home, { onPeer: async (alias, command) => (calls.push(`peer ${alias}: ${command}`), { ...ok, stdout: "pair-code\n" }) });
  expect(await linkPeers(machine, ["devbox-2"])).toBe(0);
  const forward = calls.find((call) => call.startsWith("run systemd-run"))!;
  expect(forward).toBe("run systemd-run --user --collect --unit=hedge-peer-devbox-2-t3 -p Restart=always -p RestartSec=30 ssh -NT -o BatchMode=yes -o ForwardAgent=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:21000:127.0.0.1:3773 devbox-2");
  expect(calls).toContain("peer devbox-2: ~/.local/bin/t3 pair --ttl 5m --label devbox-1 | sed -n 's/^Token: //p'");
  expect(calls).toContain("link http://127.0.0.1:21000 with full-access access");
  const record = join(home, ".config/hedge/peer-links/devbox-2.json");
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ environmentId: "env-box", port: 21000 });
  expect(modeOf(statSync(record))).toBe("600");
  expect(calls.join("\n")).not.toContain("coder");
});

test("linking a peer that already has a working link renews it in place, and keeps its record and forward when the pairing fails", async () => {
  const home = temp.make("hedge-peers-");
  const record = join(home, ".config/hedge/peer-links/devbox-2.json");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-peer-2", port: 22000 }) });
  const listed = JSON.stringify([{ environmentId: "env-peer-2", label: "Second devbox", urls: ["http://127.0.0.1:22000"], status: "reachable", expiresAt: "2026-12-30T00:00:00Z" }]);
  const failing = fakeMachine(home, {
    onPeer: async () => ({ ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => (failing.calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: listed } : ok),
    linkEnvironment: async () => { throw new Error("T3 is busy"); },
  });
  expect(await linkPeers(failing.machine, ["devbox-2"])).toBe(1);
  expect(failing.calls.some((call) => /environment unlink|systemctl --user stop|systemd-run/.test(call))).toBe(false);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ environmentId: "env-peer-2", port: 22000 });
  const working = fakeMachine(home, {
    onPeer: async () => ({ ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => (working.calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: listed } : ok),
  });
  expect(await linkPeers(working.machine, ["devbox-2"])).toBe(0);
  expect(working.calls).toContain("link http://127.0.0.1:22000 with full-access access");
  expect(working.calls.some((call) => /environment unlink|systemctl --user stop|systemd-run/.test(call))).toBe(false);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ environmentId: "env-peer-2", port: 22000 });
});

test("linking a name that is not a peer refuses before it links anything", async () => {
  const { machine, calls } = fakeMachine(temp.make("hedge-peers-"));
  await expect(linkPeers(machine, ["devbox-2", "box-9"])).rejects.toThrow("Not a peer of devbox-1: box-9");
  expect(calls).toEqual([]);
});

const now = Date.parse("2026-10-30T00:00:00Z");
test("a node can read the hub but can still start full-access work on other nodes", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, calls } = fakeMachine(home, {
    run: async (argv) => argv[2] === "list" ? { ...ok, stdout: "[]" } : ok,
    onPeer: async (alias, command) => (calls.push(`peer ${alias}: ${command}`), { ...ok, stdout: "pair-code\n" }),
  });
  expect(await linkPeers(machine)).toBe(0);
  expect(calls.filter((call) => call.startsWith("link "))).toEqual([
    "link http://127.0.0.1:21000 with read-only access",
    "link http://127.0.0.1:21000 with full-access access",
  ]);
  expect(calls.find((call) => call.startsWith("peer my-hub:"))).toContain("--scope orchestration:read");
});

test.each(["my-hub", "coder.my-hub"])("renewal narrows a long-lived link to %s and keeps the node link", async (hubAlias) => {
  const links = ["my-hub", "devbox-2"].map((name) => ({ ...linkTo(name, "2026-12-30T00:00:00Z"), access: "full-access" }));
  const { machine, calls } = fakeMachine(temp.make("hedge-peers-"), {
    hubAlias, peers: [hubAlias, "devbox-2"],
    now: () => now,
    linkEnvironment: async (input) => {
      links[0]!.access = input.access;
      calls.push(`link ${input.url} with ${input.access} access`);
    },
    onPeer: async () => ({ ...ok, stdout: "pair-code\n" }),
    run: async (argv) => argv[2] === "list" ? { ...ok, stdout: JSON.stringify(links) } : ok,
  });
  expect(await renewPeers(machine)).toBe(0);
  expect(await renewPeers(machine)).toBe(0);
  expect(calls).toEqual(["link https://my-hub.relay.example.com with read-only access"]);
});

test("renewal reports when T3 keeps the old hub access", async () => {
  const hub = { ...linkTo("my-hub", "2026-12-30T00:00:00Z"), access: "full-access" };
  const { machine, lines } = fakeMachine(temp.make("hedge-peers-"), {
    hubAlias: "my-hub", peers: ["coder.my-hub"],
    onPeer: async () => ({ ...ok, stdout: "pair-code\n" }),
    run: async () => ({ ...ok, stdout: JSON.stringify([hub]) }),
  });
  expect(await renewPeers(machine)).toBe(1);
  expect(lines.join(" ")).toContain("could not confirm read-only access to env-my-hub");
});

const linkTo = (label: string, expiresAt: string, status: PeerLink["status"] = "reachable"): PeerLink => ({ environmentId: `env-${label}`, label, urls: [`https://${label}.relay.example.com`], status, expiresAt });

test.each([linkPeers, renewPeers])("a hub alias also listed as a node can only get read access", async (run) => {
  const node = { ...linkTo("build", "2026-12-30T00:00:00Z"), access: "full-access" };
  const { machine, calls } = fakeMachine(temp.make("hedge-peers-"), {
    hubAlias: "coder.build", peers: ["build"], devboxes: ["build"],
    run: async (argv) => argv[2] === "list" ? { ...ok, stdout: JSON.stringify([node]) } : ok,
    onPeer: async (_, command) => (calls.push(command), { ...ok, stdout: "pair-code\n" }),
    linkEnvironment: async (input) => { node.access = input.access; },
  });
  expect(await run(machine)).toBe(0);
  expect(node.access).toBe("read-only");
  expect(calls[0]).toContain("--scope orchestration:read");
});

test.each([linkPeers, renewPeers])("a dead hub relay can be replaced through a fresh forward", async (run) => {
  const hub = { ...linkTo("my-hub", "2026-12-30T00:00:00Z", "unreachable"), access: "full-access" };
  const { machine, calls } = fakeMachine(temp.make("hedge-peers-"), {
    peers: ["my-hub"], environmentId: async () => hub.environmentId,
    run: async (argv) => {
      if (argv[2] === "unlink") calls.push(`unlink ${argv[3]}`);
      return argv[2] === "list" ? { ...ok, stdout: JSON.stringify([hub]) } : ok;
    },
    linkEnvironment: async (input) => {
      if ("expectedEnvironmentId" in input || !calls.includes("unlink env-my-hub")) throw new Error("Forget the old address before using a loopback forward");
      calls.push(input.url);
      hub.access = input.access;
    },
    onPeer: async () => ({ ...ok, stdout: "pair-code\n" }),
  });
  expect(await run(machine)).toBe(0);
  expect(calls).toEqual(["unlink env-my-hub", "http://127.0.0.1:21000"]);
  expect(hub.access).toBe("read-only");
});

test.each([linkPeers, renewPeers])("a replacement forward must reach the same hub before pairing", async (run) => {
  const hub = { ...linkTo("my-hub", "2026-12-30T00:00:00Z", "unreachable"), access: "full-access" };
  const { machine, calls, lines } = fakeMachine(temp.make("hedge-peers-"), {
    peers: ["my-hub"], environmentId: async () => "different",
    run: async (argv) => {
      if (argv[2] === "unlink") calls.push("unlink");
      return argv[2] === "list" ? { ...ok, stdout: JSON.stringify([hub]) } : ok;
    },
    onPeer: async () => (calls.push("pair"), { ...ok, stdout: "pair-code\n" }),
  });
  expect(await run(machine)).toBe(1);
  expect(calls).toEqual([]);
  expect(lines.join(" ")).toContain("expected env-my-hub");
  expect(lines.join(" ")).not.toContain("unlink");
});

test("a hub link with unknown access needs an updated T3 before renewing", async () => {
  const { machine, calls, lines } = fakeMachine(temp.make("hedge-peers-"), {
    peers: ["my-hub"],
    run: async () => ({ ...ok, stdout: JSON.stringify([linkTo("my-hub", "2026-12-30T00:00:00Z")]) }),
  });
  expect(await renewPeers(machine)).toBe(1);
  expect(lines.join(" ")).toContain("Update T3");
  expect(calls).toEqual([]);
});

test("renewal links missing peers and links that lapse within a week, and leaves lasting links alone", () => {
  const links = [linkTo("box-1", "2026-11-27T00:00:00Z"), linkTo("box-2", "2026-11-05T00:00:00Z"), linkTo("box-3", "2026-10-29T00:00:00Z", "expired"), linkTo("mac", "2026-11-01T00:00:00Z")];
  expect(peersToRenew(["box-1", "box-2", "box-3", "box-4"], links, now)).toEqual(["box-2", "box-3", "box-4"]);
});

test("renewal keeps a peer's working address, such as a relay address, instead of moving it to a forward", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, calls, lines } = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    onPeer: async (alias, command) => (calls.push(`peer ${alias}: ${command}`), { ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => {
      calls.push(`run ${argv.join(" ")}`);
      return argv[1] === "environment" && argv[2] === "list" ? { ...ok, stdout: JSON.stringify([{ ...linkTo("devbox-2", "2026-11-02T00:00:00Z"), urls: ["https://devbox-2.relay.example.com", "http://127.0.0.1:21000"] }]) } : ok;
    },
  });
  expect(await renewPeers(machine)).toBe(0);
  expect(calls).toContain("link https://devbox-2.relay.example.com http://127.0.0.1:21000 with full-access access");
  expect(calls.some((call) => call.startsWith("run systemd-run"))).toBe(false);
  expect(lines).toContain("1 of 1 peer links renewed");
});

test("renewal first starts the dead forwards of recorded peer links on their recorded ports, and says when every link lasts", async () => {
  const home = temp.make("hedge-peers-");
  for (const [alias, port] of [["devbox-2", 22000], ["devbox-3", 23000]] as const) writeHome(home, { [`.config/hedge/peer-links/${alias}.json`]: JSON.stringify({ environmentId: `env-${alias}`, port }) });
  const started: string[] = [];
  const { machine, lines } = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    run: async (argv) => {
      if (argv[2] === "is-active") return { ...ok, code: argv[4] === "hedge-peer-devbox-3-t3.service" ? 0 : 3 };
      if (argv[0] === "systemd-run") started.push(argv.slice(3).join(" "));
      if (argv[2] === "list") return { ...ok, stdout: JSON.stringify([linkTo("devbox-2", "2026-12-30T00:00:00Z")]) };
      return ok;
    },
  });
  expect(await renewPeers(machine)).toBe(0);
  expect(started).toHaveLength(1);
  expect(started[0]).toStartWith("--unit=hedge-peer-devbox-2-t3 ");
  expect(started[0]).toEndWith("-L 127.0.0.1:22000:127.0.0.1:3773 devbox-2");
  expect(lines).toContain("every peer link lasts more than a week");
});

test("renewal fails when T3 cannot list its links", async () => {
  const { machine } = fakeMachine(temp.make("hedge-peers-"), { run: async (argv) => (argv[2] === "list" ? { ...ok, code: 1, stderr: "T3 is not running" } : ok) });
  await expect(renewPeers(machine)).rejects.toThrow("Cannot list the linked environments: T3 is not running");
});

test("the peer SSH config names each peer by its alias and leaves reaching it to the person's own SSH or Coder config", () => {
  const config = peerConfig(["my-hub", "box-1"]);
  expect(config).toBe("# Managed by Hedge peer access.\nHost my-hub box-1\n  ForwardAgent no\n  ServerAliveInterval 30\n  ServerAliveCountMax 3\n");
  expect(config).not.toMatch(/HostName|ProxyCommand|ProxyJump|IdentityFile|KnownHosts|Port /);
  expect(() => peerConfig(["box-1\n  ProxyCommand evil"])).toThrow("not an SSH name");
  expect(peerConfig([])).toBe("# Managed by Hedge peer access.\n");
});

test("peer install writes the config with mode 600, includes it first in the person's SSH config once, and keeps their own lines", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".ssh/config": "Host github.com\n  User git\n" });
  expect(await installPeerConfig(home, ["my-hub", "box-1"], true)).toEqual(["my-hub", "box-1"]);
  expect(await installPeerConfig(home, ["my-hub", "box-1"], true)).toEqual(["my-hub", "box-1"]);
  const include = `Include "${join(home, ".ssh/hedge-peers.conf")}"`;
  expect(readFileSync(join(home, ".ssh/config"), "utf8")).toBe(`${include}\nHost github.com\n  User git\n`);
  expect(readFileSync(join(home, ".ssh/hedge-peers.conf"), "utf8")).toBe(peerConfig(["my-hub", "box-1"]));
  expect([modeOf(statSync(join(home, ".ssh/config"))), modeOf(statSync(join(home, ".ssh/hedge-peers.conf")))]).toEqual(["600", "600"]);
});

test("peer install takes over the peer file that Hedge wrote before the rename, whose marker still said Fleet", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".ssh/hedge-peers.conf": "# Managed by Fleet peer access.\nHost old-hub\n" });
  expect(await installPeerConfig(home, ["my-hub"], true)).toEqual(["my-hub"]);
  expect(readFileSync(join(home, ".ssh/hedge-peers.conf"), "utf8")).toBe(peerConfig(["my-hub"]));
});

test("peer plan writes nothing, and install keeps a linked SSH config and a peer file Hedge did not write", async () => {
  const home = temp.make("hedge-peers-");
  expect(await installPeerConfig(home, ["box-1"], false)).toEqual(["box-1"]);
  expect(existsSync(join(home, ".ssh"))).toBe(false);
  const personal = join(temp.make("hedge-personal-"), "config");
  writeFileSync(personal, "Host *\n");
  mkdirSync(join(home, ".ssh"), { mode: 0o700 });
  symlinkSync(personal, join(home, ".ssh/config"));
  await expect(installPeerConfig(home, ["box-1"], true)).rejects.toThrow("Keep linked SSH config path");
  expect(readFileSync(personal, "utf8")).toBe("Host *\n");
  const other = temp.make("hedge-peers-");
  writeHome(other, { ".ssh/hedge-peers.conf": "Host box-1\n  HostName 10.0.0.1\n" });
  await expect(installPeerConfig(other, ["box-1"], true)).rejects.toThrow("Keep unmanaged SSH config file");
});

test("hedge peers takes plan, install, link with names, and renew, and nothing else", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, lines } = fakeMachine(home);
  expect(await peersCommand(["plan"], machine)).toBe(0);
  expect(lines).toEqual(["Peer access plan: my-hub, devbox-2"]);
  expect(await peersCommand(["install"], machine)).toBe(0);
  expect(existsSync(join(home, ".ssh/hedge-peers.conf"))).toBe(true);
  for (const args of [["renew", "box-1"], ["restore", "box-1"], ["doctor", "box-1"], ["sync"], ["plan", "extra"]]) expect(await peersCommand(args, machine)).toBe(2);
});

test("a pairing code never reaches argv or a log line, even when linking fails with it in the error", async () => {
  const code = "SECRET-PAIR-7";
  const home = temp.make("hedge-peers-");
  const paired: string[] = [];
  const { machine, calls, lines } = fakeMachine(home, {
    onPeer: async () => ({ ...ok, stdout: `${code}\n` }),
    linkEnvironment: async (input) => {
      paired.push(input.pairingCode);
      throw new Error(`T3 refused pairing code ${input.pairingCode}`);
    },
  });
  expect(await linkPeers(machine, ["devbox-2"])).toBe(1);
  expect(paired).toEqual([code]);
  expect(lines).toContain("devbox-2: Cannot link devbox-2: T3 refused pairing code [pairing code]");
  const renewing = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    onPeer: async () => ({ ...ok, stdout: `${code}\n` }),
    run: async (argv) => (renewing.calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: JSON.stringify([linkTo("devbox-2", "2026-11-01T00:00:00Z")]) } : ok),
    linkEnvironment: async (input) => { throw new Error(`bad ${input.pairingCode}`); },
  });
  expect(await renewPeers(renewing.machine)).toBe(1);
  for (const line of [...calls, ...lines, ...renewing.calls, ...renewing.lines]) expect(line).not.toContain(code);
  expect(renewing.lines).toContain("devbox-2: Cannot renew the link to devbox-2: bad [pairing code]");
});

test("peer link state refuses a linked peer-links folder or a linked parent before it reads, deletes, or writes", async () => {
  for (const linked of [".config/hedge/peer-links", ".config/hedge"]) {
    const home = temp.make("hedge-peers-");
    const outside = temp.make("hedge-outside-");
    writeFileSync(join(outside, "devbox-2.json"), JSON.stringify({ environmentId: "env-outside", port: 22000 }));
    mkdirSync(join(home, linked, ".."), { recursive: true });
    symlinkSync(outside, join(home, linked));
    const { machine, calls } = fakeMachine(home, { now: () => now, peers: ["devbox-2"] });
    await expect(unlinkPeer(machine, "devbox-2")).rejects.toThrow("Keep linked peer link folder");
    await expect(linkPeers(machine, ["devbox-2"])).rejects.toThrow("Keep linked peer link folder");
    await expect(renewPeers(machine)).rejects.toThrow("Keep linked peer link folder");
    await expect(restorePeers(machine)).rejects.toThrow("Keep linked peer link folder");
    expect(calls).toEqual([]);
    expect(readFileSync(join(outside, "devbox-2.json"), "utf8")).toContain("env-outside");
  }
});

test("a peer link record is written whole through a private temporary file, and leaves no temporary file behind", async () => {
  const home = temp.make("hedge-peers-");
  const { machine } = fakeMachine(home, { onPeer: async () => ({ ...ok, stdout: "pair-code\n" }) });
  expect(await linkPeers(machine, ["devbox-2"])).toBe(0);
  expect(readdirSync(join(home, ".config/hedge/peer-links"))).toEqual(["devbox-2.json"]);
  expect(modeOf(statSync(join(home, ".config/hedge/peer-links")))).toBe("700");
});

test("peers restore starts only the dead recorded forwards, does nothing when they all run, and fails when one cannot start", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-2", port: 22000 }) });
  const running = fakeMachine(home, { run: async (argv) => (running.calls.push(`run ${argv.join(" ")}`), ok) });
  expect(await peersCommand(["restore"], running.machine)).toBe(0);
  expect(running.calls).toEqual(["run systemctl --user is-active --quiet hedge-peer-devbox-2-t3.service"]);
  expect(running.lines).toEqual([]);
  const dead = fakeMachine(home, { run: async (argv) => (dead.calls.push(`run ${argv.join(" ")}`), argv[2] === "is-active" ? { ...ok, code: 3 } : ok) });
  expect(await peersCommand(["restore"], dead.machine)).toBe(0);
  expect(dead.calls.some((call) => call.startsWith("run systemd-run --user --collect --unit=hedge-peer-devbox-2-t3 "))).toBe(true);
  const broken = fakeMachine(home, { run: async (argv) => (argv[2] === "is-active" ? { ...ok, code: 3 } : argv[0] === "systemd-run" ? { ...ok, code: 1, stderr: "no user bus" } : ok) });
  expect(await peersCommand(["restore"], broken.machine)).toBe(1);
  expect(broken.lines).toContain("Cannot start hedge-peer-devbox-2-t3: no user bus");
});

test("renewal fails, and says so in its last line, when a recorded forward cannot restart", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-devbox-2", port: 22000 }) });
  const { machine, lines } = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    run: async (argv) => {
      if (argv[2] === "is-active") return { ...ok, code: 3 };
      if (argv[0] === "systemd-run") return { ...ok, code: 1, stderr: "no user bus" };
      if (argv[2] === "list") return { ...ok, stdout: JSON.stringify([linkTo("devbox-2", "2026-12-30T00:00:00Z")]) };
      return ok;
    },
  });
  expect(await renewPeers(machine)).toBe(1);
  expect(lines.at(-1)).toBe("a recorded peer forward did not restart, or a peer that left the list kept its link");
});

test("the peer doctor passes after install, fails with what to run before it, and writes nothing", async () => {
  const home = temp.make("hedge-peers-");
  await expect(peerDoctor(home, ["my-hub", "box-1"])).rejects.toThrow("Run hedge peers install");
  expect(existsSync(join(home, ".ssh"))).toBe(false);
  await installPeerConfig(home, ["my-hub", "box-1"], true);
  expect(await peerDoctor(home, ["my-hub", "box-1"])).toBe(true);
  await expect(peerDoctor(home, ["my-hub", "box-2"])).rejects.toThrow("Run hedge peers install");
  writeFileSync(join(home, ".ssh/config"), "Host github.com\n");
  await expect(peerDoctor(home, ["my-hub", "box-1"])).rejects.toThrow("Run hedge peers install");
  const { machine, lines } = fakeMachine(home);
  await installPeerConfig(home, machine.peers, true);
  expect(await peersCommand(["doctor"], machine)).toBe(0);
  expect(lines).toEqual(["Peer access: the SSH config names my-hub, devbox-2"]);
});

test("a peer link record that is a symlink or not a regular file is refused before any read or delete, restore included", async () => {
  for (const shape of ["symlink", "folder"] as const) {
    const home = temp.make("hedge-peers-");
    const box = linkedHere(home, "env-other-box");
    const record = join(home, ".config/hedge/peer-links/devbox-2.json");
    mkdirSync(join(record, ".."), { recursive: true });
    if (shape === "symlink") symlinkSync(box, record);
    else mkdirSync(record);
    const unlinking = fakeMachine(home);
    await expect(unlinkPeer(unlinking.machine, "devbox-2")).rejects.toThrow(`Keep ${record}: it is not a regular file`);
    const restoring = fakeMachine(home, { run: async (argv) => (restoring.calls.push(`run ${argv.join(" ")}`), argv[2] === "is-active" ? { ...ok, code: 3 } : ok) });
    expect(await restorePeers(restoring.machine)).toBe(1);
    expect(restoring.lines).toContain(`Keep ${record}: it is not a regular file`);
    for (const call of [...unlinking.calls, ...restoring.calls]) expect(call).not.toMatch(/environment unlink|systemd-run/);
    expect(existsSync(box)).toBe(true);
    expect(existsSync(record)).toBe(true);
  }
});

test("renewal finds a recorded peer by its environment id, whatever its T3 label, and keeps that link's addresses", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, {
    ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-peer-2", port: 22000 }),
    ".config/hedge/peer-links/devbox-3.json": JSON.stringify({ environmentId: "env-peer-3", port: 23000 }),
  });
  const listed = [
    { environmentId: "env-peer-2", label: "Second devbox", urls: ["https://devbox-2.relay.example.com"], status: "reachable", expiresAt: "2026-11-02T00:00:00Z" },
    { environmentId: "env-peer-3", label: "Third devbox", urls: ["http://127.0.0.1:23000"], status: "reachable", expiresAt: "2026-12-30T00:00:00Z" },
    { environmentId: "env-stranger", label: "devbox-3", urls: ["https://stranger.example.com"], status: "expired", expiresAt: "2026-10-01T00:00:00Z" },
  ];
  const { machine, calls, lines } = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2", "devbox-3"],
    onPeer: async () => ({ ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => (calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: JSON.stringify(listed) } : ok),
  });
  expect(await renewPeers(machine)).toBe(0);
  expect(calls.filter((call) => call.startsWith("link "))).toEqual(["link https://devbox-2.relay.example.com with full-access access"]);
  expect(calls.some((call) => /environment unlink|systemd-run/.test(call))).toBe(false);
  expect(lines).toContain("1 of 1 peer links renewed");
});

test("renewal of a recorded peer that T3 no longer lists pairs first, and unlinks nothing when the pairing fails", async () => {
  const home = temp.make("hedge-peers-");
  const record = join(home, ".config/hedge/peer-links/devbox-2.json");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-old", port: 22000 }) });
  const failing = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    onPeer: async () => ({ ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => (failing.calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: "[]" } : ok),
    linkEnvironment: async () => { throw new Error("T3 is busy"); },
  });
  expect(await renewPeers(failing.machine)).toBe(1);
  expect(failing.calls.some((call) => call.includes("environment unlink"))).toBe(false);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ environmentId: "env-old", port: 22000 });
  const working = fakeMachine(home, {
    now: () => now,
    peers: ["devbox-2"],
    onPeer: async () => ({ ...ok, stdout: "pairing-code\n" }),
    run: async (argv) => (working.calls.push(`run ${argv.join(" ")}`), argv[2] === "list" ? { ...ok, stdout: "[]" } : ok),
  });
  expect(await renewPeers(working.machine)).toBe(0);
  expect(working.calls.some((call) => call.includes("environment unlink"))).toBe(false);
  expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ environmentId: "env-box", port: 21000 });
});

test("a peer whose pairing times out fails alone while the others still link", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, lines } = fakeMachine(home, {
    run: async (argv) => argv[2] === "list" ? { ...ok, stdout: "[]" } : ok,
    onPeer: async (alias) => (alias === "my-hub" ? { code: 124, stdout: "", stderr: "timed out after 300000 ms" } : { ...ok, stdout: "pair-code\n" }),
  });
  expect(await linkPeers(machine)).toBe(1);
  expect(lines).toContain("my-hub: my-hub did not issue a pairing code: timed out after 300000 ms");
  expect(lines).toContain("not linked: my-hub");
  expect(existsSync(join(home, ".config/hedge/peer-links/devbox-2.json"))).toBe(true);
});

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};

function forwardRig(running: number | undefined) {
  const state = { running, linked: [] as string[] };
  const run = async (argv: string[]) => {
    if (argv[2] === "is-active") return { ...ok, code: state.running === undefined ? 3 : 0 };
    if (argv[2] === "stop") state.running = undefined;
    if (argv[0] === "systemd-run") state.running = Number(argv.find((arg) => arg.startsWith("127.0.0.1:"))!.split(":")[1]);
    if (argv[2] === "list") return { ...ok, stdout: "[]" };
    return ok;
  };
  const renewing = (home: string, fields: Parameters<typeof fakeMachine>[1] = {}) => fakeMachine(home, {
    peers: ["devbox-2"], run, environmentId: async () => "env-new",
    onPeer: async () => ({ ...ok, stdout: "pair-code\n" }),
    linkEnvironment: async (input) => void state.linked.push(input.url),
    ...fields,
  });
  return { state, run, renewing };
}

const peerRecord = (home: string, alias: string) => join(home, `.config/hedge/peer-links/${alias}.json`);
const portOf = (home: string, alias: string) => (JSON.parse(readFileSync(peerRecord(home, alias), "utf8")) as { port: number }).port;

test("a renew waits for a restore that holds the peer, so the forward, the record and T3 all end on the renewed port", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-old", port: 22000 }) });
  const rig = forwardRig(undefined);
  const stopping = gate();
  const resume = gate();
  const waiting = gate();
  const restorer = fakeMachine(home, { peers: ["devbox-2"], run: async (argv) => {
    if (argv[2] === "stop") { stopping.open(); await resume.opened; }
    return rig.run(argv);
  } });
  const restoring = restorePeers(restorer.machine);
  await stopping.opened;
  const said: string[] = [];
  const renewing = renewPeers(rig.renewing(home, { say: (line) => { said.push(line); if (line.includes("waiting")) waiting.open(); } }).machine);
  await Promise.race([waiting.opened, renewing]);
  resume.open();
  expect(await restoring).toBe(0);
  expect(await renewing).toBe(0);
  expect(rig.state.running).toBe(21000);
  expect(portOf(home, "devbox-2")).toBe(21000);
  expect(rig.state.linked).toEqual(["http://127.0.0.1:21000"]);
  expect(said).toContain("devbox-2: waiting for another hedge peers operation on it to end");
});

test("a restore during a renew skips the peer the renew holds and says so, so the renewed forward stays", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-old", port: 22000 }) });
  const rig = forwardRig(22000);
  const pairing = gate();
  const resume = gate();
  const renewing = renewPeers(rig.renewing(home, { onPeer: async () => {
    pairing.open();
    await resume.opened;
    return { ...ok, stdout: "pair-code\n" };
  } }).machine);
  await pairing.opened;
  const restorer = fakeMachine(home, { peers: ["devbox-2"], run: async (argv) => (argv[2] === "is-active" ? { ...ok, code: 3 } : rig.run(argv)) });
  expect(await restorePeers(restorer.machine)).toBe(0);
  expect(restorer.lines).toEqual(["devbox-2: another hedge peers operation holds it; skipped"]);
  resume.open();
  expect(await renewing).toBe(0);
  expect(rig.state.running).toBe(21000);
  expect(portOf(home, "devbox-2")).toBe(21000);
  expect(rig.state.linked).toEqual(["http://127.0.0.1:21000"]);
});

test("restore and renew stop, unlink and forget a peer that left the peer list, and never restart its forward", async () => {
  for (const command of ["restore", "renew"]) {
    const home = temp.make("hedge-peers-");
    for (const [alias, port] of [["devbox-2", 22000], ["devbox-3", 23000]] as const) writeHome(home, { [`.config/hedge/peer-links/${alias}.json`]: JSON.stringify({ environmentId: `env-${alias}`, port }) });
    const { machine, calls, lines } = fakeMachine(home, {
      now: () => now,
      peers: ["devbox-2"],
      run: async (argv) => {
        calls.push(`run ${argv.join(" ")}`);
        if (argv[2] === "is-active") return { ...ok, code: 3 };
        if (argv[2] === "list") return { ...ok, stdout: JSON.stringify([linkTo("devbox-2", "2026-12-30T00:00:00Z")]) };
        return ok;
      },
    });
    expect(await peersCommand([command], machine)).toBe(0);
    expect(calls).toContain(`run ${t3(home)} environment unlink env-devbox-3`);
    expect(calls).toContain("run systemctl --user stop hedge-peer-devbox-3-t3.service");
    expect(calls.filter((call) => call.startsWith("run systemd-run")).map((call) => call.split(" ")[4])).toEqual(["--unit=hedge-peer-devbox-2-t3"]);
    expect(existsSync(peerRecord(home, "devbox-3"))).toBe(false);
    expect(portOf(home, "devbox-2")).toBe(22000);
    expect(lines).toContain("devbox-3 left the peer list: stopped its forward and forgot its link");
  }
});

test("a peer that left the list keeps its record when T3 cannot unlink it or Hedge did not write it, and restore fails without restarting it", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, {
    ".config/hedge/peer-links/devbox-3.json": JSON.stringify({ environmentId: "env-devbox-3", port: 23000 }),
    ".config/hedge/peer-links/devbox-4.json": JSON.stringify({ notes: "mine" }),
  });
  const { machine, calls, lines } = fakeMachine(home, {
    peers: ["devbox-2"],
    run: async (argv) => {
      calls.push(`run ${argv.join(" ")}`);
      if (argv[2] === "is-active") return { ...ok, code: 3 };
      if (argv[2] === "unlink") return { ...ok, code: 1, stderr: "T3 is not running" };
      return ok;
    },
  });
  expect(await restorePeers(machine)).toBe(1);
  expect(calls).toContain("run systemctl --user stop hedge-peer-devbox-3-t3.service");
  expect(calls.some((call) => call.startsWith("run systemd-run"))).toBe(false);
  expect(calls.some((call) => call.includes("devbox-4"))).toBe(false);
  expect(existsSync(peerRecord(home, "devbox-3"))).toBe(true);
  expect(readFileSync(peerRecord(home, "devbox-4"), "utf8")).toBe(JSON.stringify({ notes: "mine" }));
  expect(lines).toContain("could not unlink env-devbox-3: T3 is not running");
  expect(lines).toContain(`Keep ${peerRecord(home, "devbox-4")}: Hedge did not write it`);
});

test("a peer that left the list keeps its record and its T3 link when its forward does not stop, and an absent forward counts as stopped", async () => {
  for (const [stopCode, kept] of [[1, true], [5, false]] as const) {
    const home = temp.make("hedge-peers-");
    writeHome(home, { ".config/hedge/peer-links/devbox-3.json": JSON.stringify({ environmentId: "env-devbox-3", port: 23000 }) });
    const { machine, calls, lines } = fakeMachine(home, {
      peers: ["devbox-2"],
      run: async (argv) => {
        calls.push(`run ${argv.join(" ")}`);
        if (argv[2] === "is-active") return { ...ok, code: 3 };
        if (argv[2] === "stop") return { ...ok, code: stopCode, stderr: stopCode === 5 ? "Unit not loaded." : "Access denied" };
        return ok;
      },
    });
    expect(await restorePeers(machine)).toBe(kept ? 1 : 0);
    expect(existsSync(peerRecord(home, "devbox-3"))).toBe(kept);
    expect(calls.includes(`run ${t3(home)} environment unlink env-devbox-3`)).toBe(!kept);
    if (kept) expect(lines).toContain("could not stop hedge-peer-devbox-3-t3: Access denied");
  }
});

test("a box in the devbox list is not a peer, and hedge peers says so once", async () => {
  const home = temp.make("hedge-peers-");
  const { machine, lines } = fakeMachine(home, { devboxes: ["devbox-1", "devbox-2", "box-lane"] });
  expect(await peersCommand(["plan"], machine)).toBe(0);
  expect(lines).toEqual(["box-lane: skipped: a box is not a peer", "Peer access plan: my-hub, devbox-2"]);
});

test("on a box, every hedge peers job and step does nothing and passes", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, {
    ".config/hedge/box-marker": "",
    ".config/hedge/peer-links/devbox-2.json": JSON.stringify({ environmentId: "env-devbox-2", port: 22000 }),
  });
  for (const mode of ["renew", "restore", "install", "doctor", "plan", "link"]) {
    const { machine, calls, lines } = fakeMachine(home, { run: async (argv) => (calls.push(`run ${argv.join(" ")}`), { ...ok, code: 1, stderr: "unreachable" }) });
    expect(await peersCommand([mode], machine)).toBe(0);
    expect(calls).toEqual([]);
    expect(lines).toEqual(["This machine is a box. A box has no peers, so hedge peers has nothing to do."]);
  }
  expect(existsSync(join(home, ".ssh"))).toBe(false);
  expect(existsSync(peerRecord(home, "devbox-2"))).toBe(true);
});

test("peer remove deletes the peer file and its Include line, keeps the person's own lines, and left then reports nothing left", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".ssh/config": "Host github.com\n  User git\n" });
  const { machine } = fakeMachine(home);
  expect(await peersCommand(["install"], machine)).toBe(0);
  expect(await peersCommand(["left"], machine)).toBe(0);
  expect(await peersCommand(["remove"], machine)).toBe(0);
  expect(existsSync(join(home, ".ssh/hedge-peers.conf"))).toBe(false);
  expect(readFileSync(join(home, ".ssh/config"), "utf8")).toBe("Host github.com\n  User git\n");
  expect(await peersCommand(["left"], machine)).toBe(1);
  expect(await peersCommand(["remove"], machine)).toBe(0);
  expect(readFileSync(join(home, ".ssh/config"), "utf8")).toBe("Host github.com\n  User git\n");
});

test("peer remove keeps a peer file that Hedge did not write", async () => {
  const home = temp.make("hedge-peers-");
  writeHome(home, { ".ssh/hedge-peers.conf": "Host box-1\n  HostName 10.0.0.1\n" });
  const { machine } = fakeMachine(home);
  await expect(peersCommand(["remove"], machine)).rejects.toThrow("Keep unmanaged SSH config file");
  expect(readFileSync(join(home, ".ssh/hedge-peers.conf"), "utf8")).toBe("Host box-1\n  HostName 10.0.0.1\n");
});

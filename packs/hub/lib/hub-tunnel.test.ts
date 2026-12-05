import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { agentPlist, coderProgram, hubTunnel, tunnelLabel, type MacTunnel } from "./hub-tunnel.ts";
import { fakeRun, modeOf } from "./run-testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function mac(fields: Partial<MacTunnel> & { loaded?: boolean; healthy?: number; legacy?: "loaded" | "unclear"; sshConfig?: (forwards: string, command: string[]) => { code: number; stdout: string } } = {}) {
  const { loaded = false, healthy = 1, legacy, sshConfig = (forwards: string) => ({ code: 0, stdout: `user me\nhostname hub-1.example.com\nsessiontype none\nforkafterauthentication no\nclearallforwardings no\n${forwards}forwardagent no\n` }), ...overrides } = fields;
  const home = fields.home ?? temp.make("hedge-mac-");
  const launchd = { running: loaded ? readIfThere(agent(home)) ?? "an agent loaded before" : undefined, starts: 0, legacy: legacy ?? "absent", changes: [] as string[] };
  const target = `gui/501/${tunnelLabel}`;
  const legacyTarget = "gui/501/com.fleet.hub-tunnel";
  const fake = fakeRun((command) => {
    const [tool, verb, domain, path] = command;
    if (tool === "/usr/bin/ssh" && verb === "-G") return sshConfig(command.flatMap((arg, at) => (command[at - 1] === "-L" ? [`localforward ${arg.replace(/^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/, "[127.0.0.1]:$1 [127.0.0.1]:$2")}\n`] : [])).join(""), command);
    if (tool !== "launchctl") return { code: 127 };
    if (verb !== "print") launchd.changes.push(`${verb} ${domain}`);
    if (domain === legacyTarget && verb === "bootout") return (launchd.legacy = "absent"), { code: 0 };
    if (domain === legacyTarget && verb === "print") return { code: launchd.legacy === "unclear" ? 127 : launchd.legacy === "absent" ? 113 : 0 };
    if (verb === "bootstrap" && launchd.legacy !== "absent") throw new Error("launchd loaded the new hub tunnel while the one from before the rename still runs");
    if (verb === "print") return { code: domain === target && launchd.running !== undefined ? 0 : 113 };
    if (verb === "bootout" && domain === target && launchd.running !== undefined) return (launchd.running = undefined), { code: 0 };
    if (verb === "bootstrap" && domain === "gui/501" && path && launchd.running === undefined) return (launchd.running = readFileSync(path, "utf8")), launchd.starts++, { code: 0 };
    return { code: 5 };
  });
  let asked = 0;
  const slept: number[] = [];
  const printed: string[] = [];
  const deps: MacTunnel = {
    home, platform: "darwin", uid: 501, alias: "my-hub", relayPort: 60002, gateway: true, proxy: false, httpsHost: "hub.internal.example.com", coder: "/opt/bin/coder",
    run: fake.run,
    fetch: async (url) => (asked++, new Response(null, { status: asked >= healthy && String(url) === "http://127.0.0.1:3317/health" ? 200 : 502 })),
    sleep: async (ms) => void slept.push(ms),
    print: (line) => printed.push(line),
    ...overrides,
  };
  return { deps, home, launchd, slept, printed };
}

function agent(home: string) {
  return join(home, `Library/LaunchAgents/${tunnelLabel}.plist`);
}

function readIfThere(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

const programOf = (plist: string | undefined) => [...((plist ?? "").match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);
const forwards = (plist: string | undefined) => [...(plist ?? "").matchAll(/<string>127\.0\.0\.1:(\d+):\d+<\/string>/g)].map((match) => Number(match[1]));

test("the Mac's launch agent forwards only the hub ports it is given, here the MCP gateway port and the relay port", () => {
  const plist = agentPlist(coderProgram("/opt/bin/coder", "my-hub", [3317, 60002]), "/Users/me/Library/Logs/hedge-hub-tunnel.log");
  const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);
  expect(args).toEqual([tunnelLabel, "/opt/bin/coder", "port-forward", "my-hub", "--tcp", "127.0.0.1:3317:3317", "--tcp", "127.0.0.1:60002:60002", "--disable-autostart", "/Users/me/Library/Logs/hedge-hub-tunnel.log", "/Users/me/Library/Logs/hedge-hub-tunnel.log"]);
  expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
  expect(plist).not.toContain("8317");
  expect(agentPlist(coderProgram("/odd&<path>/coder", "my-hub", [3317, 60002]), "/log")).toContain("<string>/odd&amp;&lt;path&gt;/coder</string>");
});

test("the agent's label is not one of the engine's job labels, so hedge apply never removes it as a stale job", () => {
  expect(tunnelLabel.startsWith("dev.hedge.")).toBe(false);
});

test("install writes the agent with mode 600, loads it, points the gateway key at the tunnel, and waits for the gateway on the injected clock", async () => {
  const { deps, home, launchd, slept, printed } = mac({ healthy: 3 });
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/mcphub.client.json"), JSON.stringify({ baseUrl: "https://hub.internal.example.com:60002/mcphub", token: "secret_token" }));
  expect(await hubTunnel("install", deps)).toBe(0);
  const plist = readFileSync(agent(home), "utf8");
  expect(programOf(plist)).toEqual(["/opt/bin/coder", "port-forward", "my-hub", "--tcp", "127.0.0.1:3317:3317", "--tcp", "127.0.0.1:60002:60002", "--disable-autostart"]);
  expect(plist.match(/<key>StandardErrorPath<\/key>\s*<string>([^<]*)<\/string>/)?.[1]).toBe(join(home, "Library/Logs/hedge-hub-tunnel.log"));
  expect(modeOf(statSync(agent(home)))).toBe("600");
  expect(launchd.running).toBe(readFileSync(agent(home), "utf8"));
  expect(JSON.parse(readFileSync(join(home, ".config/hedge/mcphub.client.json"), "utf8"))).toEqual({ baseUrl: "http://127.0.0.1:3317/mcphub", token: "secret_token" });
  expect(modeOf(statSync(join(home, ".config/hedge/mcphub.client.json")))).toBe("600");
  expect(slept).toEqual([1000, 1000]);
  expect(printed.join("\n")).not.toContain("secret_token");
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:3317 and 127.0.0.1:60002 to my-hub from login.");
});

test("a second install with nothing changed leaves the loaded agent alone, and a new relay port reloads it", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const again = mac({ home, loaded: true });
  await hubTunnel("install", again.deps);
  expect(again.launchd.starts).toBe(0);
  const moved = mac({ home, loaded: true, relayPort: 60003 });
  await hubTunnel("install", moved.deps);
  expect(moved.launchd.starts).toBe(1);
  expect(forwards(moved.launchd.running)).toEqual([3317, 60003]);
});

test("the doctor fails with what to run when the gateway never answers through the tunnel", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const down = mac({ home, loaded: true, healthy: 99 });
  await expect(hubTunnel("doctor", down.deps)).rejects.toThrow("127.0.0.1:3317 does not reach the MCP gateway on my-hub");
  expect(down.slept).toHaveLength(9);
  await expect(hubTunnel("doctor", mac().deps)).rejects.toThrow("Run hedge hub-tunnel install");
});

test("the doctor fails with what to run when nothing answers on the model proxy's port through a tunnel that only balancing needs", async () => {
  const { deps, home } = mac({ gateway: false, proxy: true, httpsHost: undefined });
  const silent: MacTunnel["fetch"] = async () => { throw new Error("connection refused"); };
  await hubTunnel("install", { ...deps, fetch: async () => new Response(null, { status: 401 }) });
  const down = mac({ home, loaded: true, gateway: false, proxy: true, httpsHost: undefined, fetch: silent });
  await expect(hubTunnel("doctor", down.deps)).rejects.toThrow("127.0.0.1:8317 does not reach the model proxy on my-hub");
  expect(down.slept).toHaveLength(9);
  const up = mac({ home, loaded: true, gateway: false, proxy: true, httpsHost: undefined, fetch: async () => new Response(null, { status: 401 }) });
  expect(await hubTunnel("doctor", up.deps)).toBe(0);
});

test("install refuses off a Mac, as root, without the Coder CLI, and with a bad hub name", async () => {
  await expect(hubTunnel("install", mac({ platform: "linux" }).deps)).rejects.toThrow("Only a Mac opens its own hub tunnel");
  await expect(hubTunnel("install", mac({ uid: 0 }).deps)).rejects.toThrow("not root");
  await expect(hubTunnel("install", mac({ coder: undefined }).deps)).rejects.toThrow("Install the Coder CLI");
  await expect(hubTunnel("install", mac({ alias: "-bad" }).deps)).rejects.toThrow("hub.alias");
});

test("install keeps a linked agent path and an agent Hedge did not write", async () => {
  const home = temp.make("hedge-mac-");
  const elsewhere = temp.make("hedge-elsewhere-");
  mkdirSync(join(home, "Library"), { recursive: true });
  symlinkSync(elsewhere, join(home, "Library/LaunchAgents"));
  await expect(hubTunnel("install", mac({ home }).deps)).rejects.toThrow("Keep linked hub tunnel path");
  expect(existsSync(join(elsewhere, `${tunnelLabel}.plist`))).toBe(false);
  const other = temp.make("hedge-mac-");
  mkdirSync(join(other, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(agent(other), "<plist>someone else's</plist>");
  await expect(hubTunnel("install", mac({ home: other }).deps)).rejects.toThrow("Keep unmanaged hub tunnel file");
});

test("remove unloads and deletes the agent, and plan changes nothing", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const plan = mac({ home: temp.make("hedge-mac-") });
  expect(await hubTunnel("plan", plan.deps)).toBe(0);
  expect(plan.launchd.running).toBeUndefined();
  expect(existsSync(join(plan.home, "Library"))).toBe(false);
  const removed = mac({ home, loaded: true });
  expect(await hubTunnel("remove", removed.deps)).toBe(0);
  expect(removed.launchd.running).toBeUndefined();
  expect(existsSync(agent(home))).toBe(false);
});

test("remove keeps a linked LaunchAgents folder and an agent Hedge did not write, and unloads nothing", async () => {
  const home = temp.make("hedge-mac-");
  const elsewhere = temp.make("hedge-elsewhere-");
  writeFileSync(join(elsewhere, `${tunnelLabel}.plist`), agentPlist(coderProgram("/opt/bin/coder", "my-hub", [3317, 60002]), "/log"));
  mkdirSync(join(home, "Library"), { recursive: true });
  symlinkSync(elsewhere, join(home, "Library/LaunchAgents"));
  const linked = mac({ home, loaded: true });
  await expect(hubTunnel("remove", linked.deps)).rejects.toThrow("Keep linked hub tunnel path");
  expect(existsSync(join(elsewhere, `${tunnelLabel}.plist`))).toBe(true);
  const other = temp.make("hedge-mac-");
  mkdirSync(join(other, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(agent(other), `<plist><string>${tunnelLabel}</string></plist>`);
  const unmanaged = mac({ home: other, loaded: true });
  await expect(hubTunnel("remove", unmanaged.deps)).rejects.toThrow("Keep unmanaged hub tunnel file");
  expect(existsSync(agent(other))).toBe(true);
  expect([linked.launchd.running, unmanaged.launchd.running]).toEqual([readFileSync(join(elsewhere, `${tunnelLabel}.plist`), "utf8"), readFileSync(agent(other), "utf8")]);
});

test("the agent carries its ownership mark as a comment right after the XML declaration, and a plist that only quotes the label elsewhere is not Hedge's", async () => {
  const plist = agentPlist(coderProgram("/opt/bin/coder", "my-hub", [3317, 60002]), "/log");
  expect(plist.split("\n").slice(0, 2)).toEqual([`<?xml version="1.0" encoding="UTF-8"?>`, "<!-- Managed by Hedge hub tunnel. -->"]);
  const home = temp.make("hedge-mac-");
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  const quoting = plist.replace("<!-- Managed by Hedge hub tunnel. -->\n", "").replace("</dict>", "  <key>Comment</key>\n  <string><!-- Managed by Hedge hub tunnel. --></string>\n</dict>");
  writeFileSync(agent(home), quoting);
  await expect(hubTunnel("install", mac({ home }).deps)).rejects.toThrow("Keep unmanaged hub tunnel file");
});

test("the doctor fails when the owned agent differs from what install writes now, such as an old hub name or relay port", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  expect(await hubTunnel("doctor", mac({ home, loaded: true }).deps)).toBe(0);
  await expect(hubTunnel("doctor", mac({ home, loaded: true, relayPort: 60003 }).deps)).rejects.toThrow(agent(home));
  await expect(hubTunnel("doctor", mac({ home, loaded: true, alias: "new-hub" }).deps)).rejects.toThrow("Run hedge hub-tunnel install");
  await expect(hubTunnel("doctor", mac({ home, loaded: true, coder: "/usr/local/bin/coder" }).deps)).rejects.toThrow(agent(home));
});

test("a hub named by its Coder SSH name, as coder config-ssh writes it, forwards from its workspace", async () => {
  const { deps, home, printed } = mac({ alias: "coder.my-hub" });
  expect(await hubTunnel("install", deps)).toBe(0);
  const args = [...readFileSync(agent(home), "utf8").matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]);
  expect(args.slice(1, 4)).toEqual(["/opt/bin/coder", "port-forward", "my-hub"]);
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:3317 and 127.0.0.1:60002 to coder.my-hub from login.");
  await expect(hubTunnel("install", mac({ alias: "other.my-hub" }).deps)).rejects.toThrow("hub.alias");
});

test("with hub HTTPS and without the MCP gateway the agent forwards only the relay port, and asks the gateway nothing", async () => {
  const { deps, home, launchd, printed } = mac({ gateway: false, healthy: 99 });
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  const client = JSON.stringify({ baseUrl: "https://hub.internal.example.com:60002/mcphub", token: "secret_token" });
  writeFileSync(join(home, ".config/hedge/mcphub.client.json"), client);
  expect(await hubTunnel("install", deps)).toBe(0);
  expect(forwards(launchd.running)).toEqual([60002]);
  expect(readFileSync(join(home, ".config/hedge/mcphub.client.json"), "utf8")).toBe(client);
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:60002 to my-hub from login.");
  expect(await hubTunnel("doctor", mac({ home, loaded: true, gateway: false, healthy: 99 }).deps)).toBe(0);
});

test("with the MCP gateway and without hub HTTPS the agent forwards only the gateway port", async () => {
  const { deps, launchd, printed } = mac({ httpsHost: undefined });
  expect(await hubTunnel("install", deps)).toBe(0);
  expect(forwards(launchd.running)).toEqual([3317]);
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:3317 to my-hub from login.");
});

const notNeeded = "Hub tunnel: not needed. Neither the MCP gateway nor own-account balancing uses this Mac's tunnel, and hub.httpsHost is empty, so this Mac forwards nothing to the hub.";

test("without the MCP gateway or hub HTTPS the doctor fails while Hedge's agent is still there, and install takes it away", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const off = { gateway: false, httpsHost: undefined };
  await expect(hubTunnel("doctor", mac({ home, loaded: true, ...off }).deps)).rejects.toThrow("The hub tunnel should go. Neither the MCP gateway nor own-account balancing uses this Mac's tunnel, and hub.httpsHost is empty, so this Mac forwards nothing to the hub. Run hedge hub-tunnel install to remove it.");
  const removing = mac({ home, loaded: true, ...off });
  expect(await hubTunnel("install", removing.deps)).toBe(0);
  expect(existsSync(agent(home))).toBe(false);
  expect(removing.launchd.running).toBeUndefined();
  expect(removing.printed.at(-1)).toBe(notNeeded);
  expect(await hubTunnel("doctor", mac({ home, ...off }).deps)).toBe(0);
});

test("without the MCP gateway or hub HTTPS a loaded agent whose file is gone fails the doctor until install unloads it", async () => {
  const off = { gateway: false, httpsHost: undefined };
  const stray = mac({ loaded: true, ...off });
  await expect(hubTunnel("doctor", stray.deps)).rejects.toThrow("The hub tunnel should go");
  expect(await hubTunnel("install", stray.deps)).toBe(0);
  expect(stray.launchd.running).toBeUndefined();
  expect(await hubTunnel("doctor", stray.deps)).toBe(0);
});

test("without the MCP gateway or hub HTTPS a Mac that never had the agent passes the doctor, and install writes nothing", async () => {
  const fresh = mac({ gateway: false, httpsHost: undefined, coder: undefined });
  expect(await hubTunnel("doctor", fresh.deps)).toBe(0);
  expect(await hubTunnel("install", fresh.deps)).toBe(0);
  expect(fresh.printed).toEqual([notNeeded, notNeeded]);
  expect(fresh.launchd.starts).toBe(0);
  expect(existsSync(join(fresh.home, "Library"))).toBe(false);
});

async function hubTunnelCommand(profile: Record<string, unknown>, settings: Record<string, unknown> = {}) {
  const dir = temp.make("hedge-profile-");
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, packs: ["hub"], workflows: {}, ...profile }));
  const home = temp.make("hedge-mac-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "mac", os: "darwin", name: "laptop" }));
  const child = Bun.spawn(["bun", join(import.meta.dir, "../commands/hub-tunnel.ts"), "doctor"], {
    env: { ...Bun.env, HOME: home, HEDGE_PROFILE_DIR: dir, HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "coder.my-hub", "hub.relayPort": 60002, ...settings }) },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: `${stdout}${stderr}` };
}

test("hedge hub-tunnel reads from the profile whether the MCP gateway is on, which a profile with the Hub pack carries until its workflow is off, and from hub.httpsHost whether the relay is needed", async () => {
  const nothing = { code: 0, output: `${notNeeded}\n` };
  const tunnel = process.platform === "darwin" ? "hub tunnel" : "Only a Mac opens its own hub tunnel";
  expect(await hubTunnelCommand({ workflows: { "mcp-gateway": false } })).toEqual(nothing);
  expect(await hubTunnelCommand({ packs: ["hub", "mcp-gateway"], workflows: { "mcp-gateway": false } })).toEqual(nothing);
  for (const packs of [["hub"], ["hub", "mcp-gateway"]]) {
    const on = await hubTunnelCommand({ packs });
    expect(on.code).not.toBe(0);
    expect(on.output).toContain(tunnel);
  }
  const relay = await hubTunnelCommand({ workflows: { "mcp-gateway": false } }, { "hub.httpsHost": "hub.internal.example.com" });
  expect(relay.code).not.toBe(0);
  expect(relay.output).toContain(tunnel);
});

test("hedge hub-tunnel needs the tunnel for the model proxy alone on a Mac member while own-account balancing is on, which the hub.proxyAccounts setting of its workflow carries", async () => {
  const tunnel = process.platform === "darwin" ? "hub tunnel" : "Only a Mac opens its own hub tunnel";
  const balancing = { workflows: { "mcp-gateway": false, "own-account-balancing": true }, hub: "my-hub", devboxes: ["my-hub", "laptop"] };
  const proxy = await hubTunnelCommand({ ...balancing, systems: { laptop: "darwin" } }, { "hub.proxyAccounts": 2 });
  expect(proxy.code).not.toBe(0);
  expect(proxy.output).toContain(tunnel);
  const nothing = { code: 0, output: `${notNeeded}\n` };
  expect(await hubTunnelCommand({ ...balancing, systems: { laptop: "darwin" } })).toEqual(nothing);
  expect(await hubTunnelCommand(balancing, { "hub.proxyAccounts": 2 })).toEqual(nothing);
});

test("while own-account balancing is on, a Mac node forwards the model proxy port beside the gateway and the relay over plain SSH, and a kept Coder tunnel forwards it too", async () => {
  const node = mac({ node: "hub-1", coder: undefined, proxy: true });
  expect(await hubTunnel("install", node.deps)).toBe(0);
  expect(programOf(readFileSync(agent(node.home), "utf8"))).toEqual(sshArgs([3317, 8317, 60002], "hub-1"));
  expect(node.printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:3317 and 127.0.0.1:8317 and 127.0.0.1:60002 to hub-1 over SSH from login.");
  expect(await hubTunnel("doctor", mac({ home: node.home, loaded: true, node: "hub-1", coder: undefined, proxy: true }).deps)).toBe(0);
  await expect(hubTunnel("doctor", mac({ home: node.home, loaded: true, node: "hub-1", coder: undefined }).deps)).rejects.toThrow("Run hedge hub-tunnel install");
  const kept = mac();
  expect(await hubTunnel("install", kept.deps)).toBe(0);
  expect(forwards(kept.launchd.running)).toEqual([3317, 60002]);
  const member = mac({ home: kept.home, loaded: true, node: "hub-1", proxy: true });
  member.launchd.running = kept.launchd.running;
  expect(await hubTunnel("install", member.deps)).toBe(0);
  expect(forwards(member.launchd.running)).toEqual([3317, 8317, 60002]);
  const coderNode = mac({ home: kept.home, loaded: true, node: "hub-1", proxy: true });
  expect(await hubTunnel("doctor", coderNode.deps)).toBe(0);
  expect(coderNode.printed[0]).toContain("this Mac keeps its Coder tunnel");
});

test("with only own-account balancing on, a Mac node still needs its tunnel for the model proxy, and once balancing is off install takes the tunnel away", async () => {
  const proxyOnly = { node: "hub-1", coder: undefined, gateway: false, httpsHost: undefined, healthy: 99 };
  const { deps, home, launchd, printed } = mac({ ...proxyOnly, proxy: true });
  expect(await hubTunnel("install", deps)).toBe(0);
  expect(programOf(launchd.running)).toEqual(sshArgs([8317], "hub-1"));
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:8317 to hub-1 over SSH from login.");
  expect(await hubTunnel("doctor", mac({ home, loaded: true, ...proxyOnly, proxy: true }).deps)).toBe(0);
  await expect(hubTunnel("doctor", mac({ home, loaded: true, ...proxyOnly }).deps)).rejects.toThrow("The hub tunnel should go");
  const off = mac({ home, loaded: true, ...proxyOnly });
  expect(await hubTunnel("install", off.deps)).toBe(0);
  expect(existsSync(agent(home))).toBe(false);
  expect(off.launchd.running).toBeUndefined();
});

test("left reports a launch agent Hedge wrote or one that is loaded, and nothing once remove took it away", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  expect(await hubTunnel("left", deps)).toBe(0);
  expect(await hubTunnel("remove", deps)).toBe(0);
  expect(existsSync(agent(home))).toBe(false);
  expect(await hubTunnel("left", deps)).toBe(1);
  expect(await hubTunnel("left", mac({ loaded: true }).deps)).toBe(0);
});

const legacyAgent = (home: string) => {
  const path = join(home, "Library/LaunchAgents/com.fleet.hub-tunnel.plist");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, agentPlist(coderProgram("/opt/bin/coder", "my-hub", [3317, 60002]), "/old.log").replace("Managed by Hedge", "Managed by Fleet"));
  return { path, content: readFileSync(path, "utf8") };
};

test("install starts no new tunnel while the one from before the rename runs, and names hedge retire-fleet", async () => {
  const { deps, home, launchd } = mac({ legacy: "loaded" });
  const legacy = legacyAgent(home);
  await expect(hubTunnel("install", deps)).rejects.toThrow("The hub tunnel from before the rename, com.fleet.hub-tunnel, still runs, so Hedge did not start the new one. Run hedge retire-fleet, then hedge hub-tunnel install.");
  expect([launchd.legacy, launchd.running, launchd.starts]).toEqual(["loaded", undefined, 0]);
  expect(existsSync(agent(home))).toBe(false);
  expect(readFileSync(legacy.path, "utf8")).toBe(legacy.content);
});

test("when launchctl cannot tell whether the old tunnel runs, install changes nothing", async () => {
  const { deps, home, launchd } = mac({ legacy: "unclear" });
  legacyAgent(home);
  await expect(hubTunnel("install", deps)).rejects.toThrow("com.fleet.hub-tunnel, may still run (launchctl print exit 127), so Hedge did not start the new one.");
  expect([launchd.legacy, launchd.running, launchd.starts]).toEqual(["unclear", undefined, 0]);
  expect(existsSync(agent(home))).toBe(false);
});

test("once the old tunnel is stopped, install starts the new one and keeps the old file", async () => {
  const { deps, home, launchd } = mac();
  const legacy = legacyAgent(home);
  expect(await hubTunnel("install", deps)).toBe(0);
  expect(launchd.running).toBe(readFileSync(agent(home), "utf8"));
  expect(readFileSync(legacy.path, "utf8")).toBe(legacy.content);
});

const sshArgs = (ports: number[], hub: string) => ["/usr/bin/ssh", "-S", "none", "-o", "ForwardX11=no", "-NT", "-o", "BatchMode=yes", "-o", "ConnectTimeout=30", "-o", "ForwardAgent=no", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", ...ports.flatMap((port) => ["-L", `127.0.0.1:${port}:127.0.0.1:${port}`]), hub];

test("a Mac node of a hub forwards the gateway and the relay over plain SSH, and needs no Coder CLI", async () => {
  const { deps, home, launchd, printed } = mac({ node: "hub-1", coder: undefined });
  expect(await hubTunnel("plan", deps)).toBe(0);
  expect(printed).toEqual([`Hub tunnel plan: write ${agent(home)} and load it at login. It forwards 127.0.0.1:3317 and 127.0.0.1:60002 to hub-1 over SSH.`]);
  expect(existsSync(agent(home))).toBe(false);
  expect(await hubTunnel("install", deps)).toBe(0);
  expect(programOf(readFileSync(agent(home), "utf8"))).toEqual(sshArgs([3317, 60002], "hub-1"));
  expect(launchd.running).toBe(readFileSync(agent(home), "utf8"));
  expect(printed.at(-1)).toBe("Hub tunnel: forwards 127.0.0.1:3317 and 127.0.0.1:60002 to hub-1 over SSH from login.");
  expect(await hubTunnel("doctor", mac({ home, loaded: true, node: "hub-1", coder: undefined }).deps)).toBe(0);
  await expect(hubTunnel("doctor", mac({ home, loaded: true, node: "hub-2" }).deps)).rejects.toThrow("Run hedge hub-tunnel install");
});

test("a Mac node of a hub that has a Coder tunnel from before keeps it until the person moves it, and moves with remove and install", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const coderAgent = readFileSync(agent(home), "utf8");
  const node = mac({ home, loaded: true, node: "hub-1" });
  expect(await hubTunnel("install", node.deps)).toBe(0);
  expect(await hubTunnel("doctor", node.deps)).toBe(0);
  expect(readFileSync(agent(home), "utf8")).toBe(coderAgent);
  expect(node.launchd.changes).toEqual([]);
  expect(node.printed[0]).toBe("Hub tunnel: this Mac keeps its Coder tunnel until you move it. To move it to the plain SSH forward, run hedge hub-tunnel remove, then hedge hub-tunnel install.");
  expect(await hubTunnel("remove", node.deps)).toBe(0);
  expect(await hubTunnel("install", node.deps)).toBe(0);
  expect(programOf(readFileSync(agent(home), "utf8"))).toEqual(sshArgs([3317, 60002], "hub-1"));
  expect(node.launchd.running).toBe(readFileSync(agent(home), "utf8"));
});

test("a Mac node waits for the gateway over SSH and names the SSH check when it does not answer", async () => {
  const { deps } = mac({ node: "hub-1", healthy: 99 });
  await expect(hubTunnel("install", deps)).rejects.toThrow("127.0.0.1:3317 does not reach the MCP gateway on hub-1. Check ~/Library/Logs/hedge-hub-tunnel.log, and check that ssh -o BatchMode=yes hub-1 true connects.");
});

test.each(["-oProxyCommand=touch /tmp/x", "hub;rm -rf ~", "me@-oProxyCommand=x", "me@hub@other", ".hub", "hub name", "hub\n-L", "me@", "@hub"])("a hub name that could pass for an ssh option or more than one host, %p, is refused before Hedge writes or loads an agent", async (hub) => {
  const { deps, home, launchd } = mac({ node: hub });
  await expect(hubTunnel("install", deps)).rejects.toThrow("The profile's hub must be an SSH host name, or user@host");
  await expect(hubTunnel("plan", deps)).rejects.toThrow("The profile's hub must be an SSH host name");
  expect(existsSync(agent(home))).toBe(false);
  expect(launchd.changes).toEqual([]);
});

test("a relay port outside 1024 to 65535 is refused before Hedge writes or loads an agent, on either tunnel", async () => {
  for (const node of [undefined, "hub-1"]) for (const relayPort of [0, 22, 65536, 3317.5]) {
    const { deps, home, launchd } = mac({ relayPort, ...(node ? { node } : {}) });
    await expect(hubTunnel("install", deps)).rejects.toThrow("hub.relayPort must be a port from 1024 to 65535");
    expect([existsSync(agent(home)), launchd.changes]).toEqual([false, []]);
  }
});

test("while balancing is on, a relay port on the model proxy's port 8317 is refused before Hedge writes or loads an agent, and is fine with balancing off", async () => {
  const taken = mac({ relayPort: 8317, node: "hub-1", proxy: true });
  await expect(hubTunnel("install", taken.deps)).rejects.toThrow("while Own-account balancing is on, hub.relayPort cannot be 8317: the proxy uses it.");
  expect([existsSync(agent(taken.home)), taken.launchd.changes]).toEqual([false, []]);
  const free = mac({ relayPort: 8317, node: "hub-1" });
  expect(await hubTunnel("install", free.deps)).toBe(0);
  expect(programOf(free.launchd.running)).toEqual(sshArgs([3317, 8317], "hub-1"));
});

test("an SSH alias the profile accepts, such as _lab-hub or me@hub-1.example.com, is the destination ssh gets", async () => {
  for (const hub of ["_lab-hub", "me@hub-1.example.com"]) {
    const { deps, home } = mac({ node: hub, coder: undefined });
    expect(await hubTunnel("install", deps)).toBe(0);
    expect(programOf(readFileSync(agent(home), "utf8"))).toEqual(sshArgs([3317, 60002], hub));
  }
});

test("hedge hub-tunnel plan prints the Coder plan before the Coder CLI is installed, as before", async () => {
  const { deps, printed } = mac({ coder: undefined });
  expect(await hubTunnel("plan", deps)).toBe(0);
  expect(printed.at(-1)).toContain("It forwards 127.0.0.1:3317 and 127.0.0.1:60002 to my-hub.");
});

test("a Mac node whose Coder tunnel lost its Coder CLI is told how to move to the plain SSH forward", async () => {
  const { deps, home } = mac();
  await hubTunnel("install", deps);
  const gone = mac({ home, loaded: true, node: "hub-1", coder: undefined });
  await expect(hubTunnel("doctor", gone.deps)).rejects.toThrow("The Coder tunnel on this Mac needs the Coder CLI, which is gone. Run hedge hub-tunnel remove, then hedge hub-tunnel install, to move it to the plain SSH forward.");
  expect(gone.printed).toEqual(["Hub tunnel: this Mac keeps its Coder tunnel until you move it. To move it to the plain SSH forward, run hedge hub-tunnel remove, then hedge hub-tunnel install."]);
});

test.each([
  ["a RemoteForward", "remoteforward 9999 [127.0.0.1]:9999"],
  ["a LocalForward", "localforward 8888 [127.0.0.1]:8888"],
  ["a DynamicForward", "dynamicforward 7777"],
])("an SSH config that adds %s for the hub is refused before Hedge writes or loads the SSH forward", async (_, line) => {
  const { deps, home, launchd } = mac({ node: "hub-1", coder: undefined, sshConfig: (forwards) => ({ code: 0, stdout: `user me\nhostname 127.0.0.1\ncontrolmaster false\nclearallforwardings no\n${forwards}${line}\nforwardagent no\n` }) });
  await expect(hubTunnel("install", deps)).rejects.toThrow("Your SSH config adds port forwards for hub-1, and the hub tunnel would keep them open from login. Remove LocalForward, RemoteForward, and DynamicForward from the Host or Match entry that matches hub-1, then run hedge hub-tunnel install.");
  expect([existsSync(agent(home)), launchd.changes]).toEqual([false, []]);
});

test("a hub forward that gains an SSH config forward after install fails the doctor, and an SSH config ssh cannot read stops the install", async () => {
  const { deps, home } = mac({ node: "hub-1", coder: undefined });
  expect(await hubTunnel("install", deps)).toBe(0);
  const later = mac({ home, loaded: true, node: "hub-1", coder: undefined, sshConfig: (forwards) => ({ code: 0, stdout: `hostname 127.0.0.1\n${forwards}remoteforward 9999 [127.0.0.1]:9999\n` }) });
  await expect(hubTunnel("doctor", later.deps)).rejects.toThrow("Your SSH config adds port forwards for hub-1");
  const clearing = mac({ node: "hub-1", coder: undefined, sshConfig: (forwards, command) => (command.includes("-NT") ? { code: 0, stdout: "hostname 127.0.0.1\nsessiontype none\nclearallforwardings yes\n" } : { code: 0, stdout: `hostname 127.0.0.1\nsessiontype default\nclearallforwardings no\n${forwards}` }) });
  await expect(hubTunnel("install", clearing.deps)).rejects.toThrow("Your SSH config drops the ports the hub tunnel forwards to hub-1, as ClearAllForwardings does.");
  expect(existsSync(agent(clearing.home))).toBe(false);
  const forking = mac({ node: "hub-1", coder: undefined, sshConfig: (forwards) => ({ code: 0, stdout: `hostname 127.0.0.1\nforkafterauthentication yes\n${forwards}` }) });
  await expect(hubTunnel("install", forking.deps)).rejects.toThrow("Your SSH config sets ForkAfterAuthentication for hub-1, so ssh would leave launchd and the hub tunnel could not stop it.");
  expect(existsSync(agent(forking.home))).toBe(false);
  const broken = mac({ node: "hub-1", coder: undefined, sshConfig: () => ({ code: 255, stdout: "" }) });
  await expect(hubTunnel("install", broken.deps)).rejects.toThrow("ssh -G hub-1 failed, so Hedge cannot check the SSH settings this Mac uses for its hub.");
  expect(existsSync(agent(broken.home))).toBe(false);
});

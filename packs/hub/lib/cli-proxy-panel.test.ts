import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { cliProxy, panelUrl, proxyUrl, type Panel, type ProxyMachine } from "./cli-proxy.ts";
import { fakeRun, modeOf, roleHome } from "./run-testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const clientKey = "c1".repeat(32);
const managementKey = "d2".repeat(32);
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const asset = (version: string, url: string, body: string) => ({ version, url, sha256: hash(body) });
const bodies: Record<string, string> = { "https://example.com/proxy.tar.gz": "proxy archive", "https://example.com/management.html": "<html>panel</html>", "https://example.com/quota-ledger.so": "ledger plugin" };
const release = asset("9.9.9", "https://example.com/proxy.tar.gz", "proxy archive");
const panel: Panel = { page: asset("1.2.3-hedge.1", "https://example.com/management.html", "<html>panel</html>"), plugin: asset("0.1.0", "https://example.com/quota-ledger.so", "ledger plugin"), historyDays: 35 };
const dataDir = (home: string) => join(home, ".local/share/hedge-cli-proxy");
const files = (home: string) => ({
  config: join(dataDir(home), "config.yaml"), unit: join(home, ".config/systemd/user/hedge-cli-proxy.service"), page: join(dataDir(home), "static/management.html"),
  plugin: join(dataDir(home), "plugins/quota-ledger.so"), ledger: join(dataDir(home), "quota-ledger/samples.jsonl"), management: join(dataDir(home), "management.env"),
});

type Proxy = { page?: number; ledger?: number };

function hub(fields: Partial<ProxyMachine> = {}, proxy: Proxy = {}, tampered?: string) {
  const home = fields.home ?? roleHome(temp.make("hedge-cli-proxy-panel-"), "hub");
  const atRestart: Array<{ panelOff: boolean; page: boolean; plugin: boolean }> = [];
  const fake = fakeRun((command) => {
    if (command.join(" ") === "systemctl --user restart hedge-cli-proxy.service") {
      atRestart.push({ panelOff: readFileSync(files(home).config, "utf8").includes("disable-control-panel: true"), page: existsSync(files(home).page), plugin: existsSync(files(home).plugin) });
    }
    if (command[0] === "curl") writeFileSync(command[command.indexOf("-o") + 1]!, command[2] === tampered ? "tampered" : bodies[command[2]!]!);
    if (command[0] === "install") writeFileSync(command.at(-1)!, "binary");
    const installed = existsSync(join(dataDir(home), "cli-proxy-api"));
    if (command[0]!.endsWith("cli-proxy-api")) return { stdout: installed ? `CLIProxyAPI Version: ${release.version}\n` : "", code: installed ? 0 : 127 };
    if (command[0] === "ss") return { stdout: "LISTEN 0 4096 127.0.0.1:8317 0.0.0.0:*\n" };
    return undefined;
  });
  const requests: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    requests.push(`${url.pathname}${url.search}`);
    if (url.origin !== proxyUrl) throw new TypeError("connection refused");
    if (url.pathname === "/management.html") return new Response("<html>panel</html>", { status: proxy.page ?? 404 });
    if (url.pathname.startsWith("/v0/management/") && auth !== `Bearer ${managementKey}`) return new Response("no", { status: 401 });
    if (url.pathname === "/v0/management/quota-ledger/samples") return proxy.ledger === undefined || proxy.ledger === 200 ? Response.json({ samples: [] }) : new Response("missing", { status: proxy.ledger });
    if (url.pathname === "/v0/management/routing/strategy") return Response.json({ strategy: "fill-first" });
    if (url.pathname === "/v0/management/auth-files") return Response.json({ files: [{ provider: "claude" }, { provider: "claude" }] });
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "claude-sonnet-5-5" }] });
    return new Response("missing", { status: 404 });
  };
  const printed: string[] = [];
  const keys = [clientKey, managementKey];
  const machine: ProxyMachine = {
    home, uid: 1000, user: "me", accounts: 2, devboxes: [], release, run: fake.run, fetch, now: () => 1_800_000_000_000, sleep: async () => {},
    readStdin: async () => "", randomKey: () => keys.shift()!, print: (line) => printed.push(line), ...fields,
  };
  return { machine, home, calls: fake.calls, requests, printed, atRestart };
}

const yaml = (home: string) => Bun.YAML.parse(readFileSync(files(home).config, "utf8")) as Record<string, unknown>;

test("by default the proxy keeps its management panel off: no page, no plugin, and a loopback config with the control panel disabled", async () => {
  const { machine, home, calls, printed } = hub();
  expect(await cliProxy("plan", machine)).toBe(0);
  expect(printed).toContain("  Keep the management panel off. Turn on the Proxy panel workflow to serve it.");
  expect(await cliProxy("install", machine)).toBe(0);
  const config = yaml(home);
  expect([config.host, config.port, config["remote-management"]]).toEqual(["127.0.0.1", 8317, { "allow-remote": false, "secret-key": "", "disable-control-panel": true }]);
  expect(config.plugins).toBeUndefined();
  expect(readFileSync(files(home).unit, "utf8")).not.toContain("MANAGEMENT_STATIC_PATH");
  expect(calls.filter((call) => call.startsWith("curl"))).toEqual([expect.stringContaining(release.url)]);
  expect([existsSync(files(home).page), existsSync(files(home).plugin)]).toEqual([false, false]);
});

test("the doctor fails a proxy that serves its panel while the Proxy panel workflow is off, and passes one that does not", async () => {
  const { machine, home } = hub();
  await cliProxy("install", machine);
  await expect(cliProxy("doctor", hub({ home }, { page: 200 }).machine)).rejects.toThrow(`The management panel answers at ${panelUrl}, but the Proxy panel workflow is off.`);
  const closed = hub({ home }, { page: 404 });
  expect(await cliProxy("doctor", closed.machine)).toBe(0);
  expect(closed.printed.join("\n")).not.toContain("management panel");
});

test("with the Proxy panel on, install fetches and checks the pinned page and plugin, and turns the panel on with quota history, still on loopback only", async () => {
  const { machine, home, calls, printed } = hub({ panel });
  expect(await cliProxy("plan", machine)).toBe(0);
  expect(printed).toContain(`  Serve the management panel 1.2.3-hedge.1 at ${panelUrl}, loopback only, with 35 days of quota history from the quota-ledger plugin 0.1.0.`);
  expect(await cliProxy("install", machine)).toBe(0);
  const config = yaml(home);
  expect([config.host, config.port, config["remote-management"]]).toEqual(["127.0.0.1", 8317, { "allow-remote": false, "secret-key": "", "disable-control-panel": false, "disable-auto-update-panel": true }]);
  expect(config.plugins).toEqual({ enabled: true, dir: join(dataDir(home), "plugins"), configs: { "quota-ledger": { enabled: true, path: files(home).ledger, "retention-days": 35 } } });
  expect(readFileSync(files(home).unit, "utf8")).toContain(`\nEnvironment=MANAGEMENT_STATIC_PATH=${files(home).page}\n`);
  expect([readFileSync(files(home).page, "utf8"), readFileSync(files(home).plugin, "utf8")]).toEqual(["<html>panel</html>", "ledger plugin"]);
  for (const path of [files(home).page, files(home).plugin]) expect([path, modeOf(statSync(path))]).toEqual([path, "600"]);
  for (const url of [panel.page.url, panel.plugin.url]) expect(calls.some((call) => call.startsWith(`curl -fsSL ${url} -o `))).toBe(true);
  expect(calls).toContain("systemctl --user restart hedge-cli-proxy.service");
  expect(calls.join("\n")).not.toContain(managementKey);

  const again = hub({ home, panel });
  expect(await cliProxy("install", again.machine)).toBe(0);
  expect(again.calls.some((call) => call.startsWith("curl") || call.includes("restart"))).toBe(false);
});

test("install stops at a panel page or plugin whose checksum differs, before it places it or turns the panel on", async () => {
  for (const url of [panel.page.url, panel.plugin.url]) {
    const { machine, home } = hub({ panel }, {}, url);
    await expect(cliProxy("install", machine)).rejects.toThrow(`Checksum mismatch for ${url}.`);
    expect([existsSync(files(home).config), existsSync(url === panel.page.url ? files(home).page : files(home).plugin)]).toEqual([false, false]);
  }
});

test("a new plugin restarts the proxy, which loads plugins only at start, and a new page does not", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  writeFileSync(files(home).page, "old page");
  const page = hub({ home, panel });
  await cliProxy("install", page.machine);
  expect([readFileSync(files(home).page, "utf8"), page.calls.includes("systemctl --user restart hedge-cli-proxy.service")]).toEqual(["<html>panel</html>", false]);
  writeFileSync(files(home).plugin, "old plugin");
  const plugin = hub({ home, panel });
  await cliProxy("install", plugin.machine);
  expect([readFileSync(files(home).plugin, "utf8"), plugin.calls.includes("systemctl --user restart hedge-cli-proxy.service")]).toEqual(["ledger plugin", true]);
});

test("with the panel on, the doctor wants the pinned files, a page that loads and a ledger that answers, and names where to sign in without the key", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  const healthy = hub({ home, panel }, { page: 200 });
  expect(await cliProxy("doctor", healthy.machine)).toBe(0);
  expect(healthy.requests).toContain("/v0/management/quota-ledger/samples?since=1800000000000");
  expect(healthy.printed).toContain(`Open the management panel at ${panelUrl} on the hub, or on a devbox through its tunnel, and sign in with the MANAGEMENT_PASSWORD in ${files(home).management}.`);
  expect(healthy.printed.join("\n")).not.toContain(managementKey);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 404 }).machine)).rejects.toThrow(`The management panel does not load at ${panelUrl}.`);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200, ledger: 404 }).machine)).rejects.toThrow("The quota-ledger plugin does not answer");
  await expect(cliProxy("doctor", hub({ home }, { page: 200 }).machine)).rejects.toThrow("differ from what install writes now");
  writeFileSync(files(home).page, "a page CLIProxyAPI fetched itself");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`${files(home).page} does not match the pinned management panel 1.2.3-hedge.1. It may have come from an unpinned source, such as CLIProxyAPI's own panel download. Run hedge cli-proxy install.`);
  rmSync(files(home).page);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`${files(home).page} is missing. Run hedge cli-proxy install.`);
});

test("turning the panel off again removes its page and plugin, keeps the quota history, disables the control panel, and restarts the proxy", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  mkdirSync(join(dataDir(home), "quota-ledger"), { recursive: true });
  writeFileSync(files(home).ledger, "{}\n");
  const off = hub({ home });
  expect(await cliProxy("install", off.machine)).toBe(0);
  expect(off.atRestart).toEqual([{ panelOff: true, page: true, plugin: true }]);
  expect([existsSync(files(home).page), existsSync(files(home).plugin), readFileSync(files(home).ledger, "utf8")]).toEqual([false, false, "{}\n"]);
  expect(yaml(home)["remote-management"]).toEqual(expect.objectContaining({ "disable-control-panel": true }));
  expect(yaml(home).plugins).toBeUndefined();
  expect(off.calls).toContain("systemctl --user restart hedge-cli-proxy.service");
});

test("a history length that is not a whole number of days stops install before it changes anything", async () => {
  for (const historyDays of [0, 1.5]) {
    const { machine, home } = hub({ panel: { ...panel, historyDays } });
    await expect(cliProxy("install", machine)).rejects.toThrow("hub.proxyHistoryDays must be a whole number of days, 1 or more");
    expect(existsSync(dataDir(home))).toBe(false);
  }
});

test("the doctor fails on any plugin in the plugins folder that Hedge did not pin, with the panel on or off", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  const plugins = join(dataDir(home), "plugins");
  const store = join(plugins, "linux", process.arch === "arm64" ? "arm64" : "amd64", "other-1.0.0.so");
  const loose = join(plugins, "Extra.SO");
  mkdirSync(join(store, ".."), { recursive: true });
  for (const path of [store, loose]) writeFileSync(path, "someone else's plugin");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${loose}, ${store}.`);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow("anyone with the management key can install plugins from CLIProxyAPI's plugin store");
  const off = hub({ home });
  await cliProxy("install", off.machine);
  await expect(cliProxy("doctor", hub({ home }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${loose}, ${store}.`);
  for (const path of [store, loose]) rmSync(path);
  expect(await cliProxy("doctor", hub({ home }).machine)).toBe(0);
});

test("turning the panel off removes only the pinned plugin and names the plugins Hedge did not install", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  const other = join(dataDir(home), "plugins/other.so");
  writeFileSync(other, "someone else's plugin");
  const off = hub({ home });
  expect(await cliProxy("install", off.machine)).toBe(0);
  expect([existsSync(files(home).plugin), readFileSync(other, "utf8")]).toEqual([false, "someone else's plugin"]);
  expect(off.printed).toContain(`Kept plugins Hedge did not install: ${other}. Remove them: hedge cli-proxy doctor fails while they are there.`);
});

test("the route check on the hub fails, for Claude Code and Codex, while doctor finds the proxy unsafe, and passes with Hedge's own panel files", async () => {
  const { machine, home } = hub({ panel, plan: "both" });
  await cliProxy("install", machine);
  const check = async (agent: "claude" | "codex") => {
    const run = hub({ home, panel, plan: "both" });
    return [await cliProxy("check", run.machine, agent), run.printed.join("\n")] as const;
  };
  expect((await check("claude"))[0]).toBe(0);
  const other = join(dataDir(home), "plugins/other.so");
  writeFileSync(other, "someone else's plugin");
  for (const agent of ["claude", "codex"] as const) {
    const [code, printed] = await check(agent);
    expect(code).toBe(1);
    expect(printed).toContain(`Remove the plugins Hedge did not install: ${other}.`);
  }
  rmSync(other);
  writeFileSync(files(home).plugin, "tampered");
  const [code, printed] = await check("claude");
  expect(code).toBe(1);
  expect(printed).toContain(`${files(home).plugin} does not match the pinned quota-ledger plugin 0.1.0.`);
});

test("once the profile turns the panel off, the route check on the hub fails while the panel's page or plugin is still there, whatever it holds, and passes once install removed them", async () => {
  const { machine, home } = hub({ panel });
  await cliProxy("install", machine);
  writeFileSync(files(home).plugin, "tampered");
  const check = async () => {
    const run = hub({ home });
    return [await cliProxy("check", run.machine), run.printed.join("\n")] as const;
  };
  const [code, printed] = await check();
  expect(code).toBe(1);
  expect(printed).toContain(`The Proxy panel is off, but ${files(home).page} and ${files(home).plugin} are still there, so the proxy may still serve or run them. Run hedge cli-proxy install.`);
  rmSync(files(home).page);
  expect((await check())[0]).toBe(1);
  await cliProxy("install", hub({ home }).machine);
  expect((await check())[0]).toBe(0);
});

test("once the profile turns the panel off, the route check on the hub fails while a dangling link sits at the panel's page or plugin, and passes once you remove the link and run install as it says", async () => {
  for (const at of ["page", "plugin"] as const) {
    const { machine, home } = hub();
    await cliProxy("install", machine);
    mkdirSync(dirname(files(home)[at]), { recursive: true });
    symlinkSync(join(home, "nowhere"), files(home)[at]);
    const run = hub({ home });
    expect(await cliProxy("check", run.machine)).toBe(1);
    expect(run.printed.join("\n")).toContain(`${files(home)[at]} is a link, which Hedge does not follow or replace. Remove it, then run hedge cli-proxy install.`);
    rmSync(files(home)[at]);
    expect(await cliProxy("install", hub({ home }).machine)).toBe(0);
    expect(await cliProxy("check", hub({ home }).machine)).toBe(0);
  }
});

test("with the panel on, the route check on the hub fails while the panel's page or plugin is a link, even to a file with the pinned bytes, and passes once you remove the link and run install", async () => {
  for (const at of ["page", "plugin"] as const) {
    const { machine, home } = hub({ panel });
    expect(await cliProxy("install", machine)).toBe(0);
    const elsewhere = join(home, `pinned-${at}`);
    writeFileSync(elsewhere, readFileSync(files(home)[at]));
    rmSync(files(home)[at]);
    symlinkSync(elsewhere, files(home)[at]);
    const run = hub({ home, panel });
    expect(await cliProxy("check", run.machine)).toBe(1);
    expect(run.printed.join("\n")).toContain(`${files(home)[at]} is a link, which Hedge does not follow or replace. Remove it, then run hedge cli-proxy install.`);
    rmSync(files(home)[at]);
    expect(await cliProxy("install", hub({ home, panel }).machine)).toBe(0);
    expect(await cliProxy("check", hub({ home, panel }).machine)).toBe(0);
  }
});

test("doctor and check accept CLIProxyAPI's content-addressed shadow copies of the pinned quota-ledger plugin, and reject tampered, linked, nested, or foreign shadow files", async () => {
  const { machine, home } = hub({ panel, plan: "both" });
  expect(await cliProxy("install", machine)).toBe(0);
  const digest = panel.plugin.sha256.slice(0, 32);
  const shadowDir = join(dataDir(home), "plugins/.shadow");
  mkdirSync(shadowDir, { recursive: true });
  const primary = join(shadowDir, `cliproxy-plugin-quota-ledger-${digest}.so`);
  const reloaded = join(shadowDir, `cliproxy-plugin-quota-ledger-reload-42-1-${digest}.so`);
  writeFileSync(primary, "ledger plugin");
  writeFileSync(reloaded, "ledger plugin");

  expect(await cliProxy("doctor", hub({ home, panel, plan: "both" }, { page: 200 }).machine)).toBe(0);
  expect(await cliProxy("check", hub({ home, panel, plan: "both" }, { page: 200 }).machine, "claude")).toBe(0);
  expect(await cliProxy("check", hub({ home, panel, plan: "both" }, { page: 200 }).machine, "codex")).toBe(4);
  const idempotent = hub({ home, panel, plan: "both" });
  expect(await cliProxy("install", idempotent.machine)).toBe(0);
  expect(idempotent.calls).not.toContain("systemctl --user restart hedge-cli-proxy.service");

  writeFileSync(primary, "tampered shadow");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${primary}.`);
  const tamperedCheck = hub({ home, panel }, { page: 200 });
  expect(await cliProxy("check", tamperedCheck.machine)).toBe(1);
  expect(tamperedCheck.printed.join("\n")).toContain(`Remove the plugins Hedge did not install: ${primary}.`);
  const repaired = hub({ home, panel });
  expect(await cliProxy("install", repaired.machine)).toBe(0);
  expect(repaired.calls).toContain("systemctl --user restart hedge-cli-proxy.service");
  expect(existsSync(primary)).toBe(false);
  expect(existsSync(reloaded)).toBe(true);

  const stale = join(shadowDir, `cliproxy-plugin-quota-ledger-${"0".repeat(32)}.so`);
  writeFileSync(stale, "old ledger plugin");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${stale}.`);
  const cleaned = hub({ home, panel });
  expect(await cliProxy("install", cleaned.machine)).toBe(0);
  expect(cleaned.calls).toContain("systemctl --user restart hedge-cli-proxy.service");
  expect(existsSync(stale)).toBe(false);

  const foreignShadow = join(shadowDir, `cliproxy-plugin-other-${digest}.so`);
  const nestedShadow = join(shadowDir, "nested", `cliproxy-plugin-quota-ledger-${digest}.so`);
  const topLevel = join(dataDir(home), "plugins", `cliproxy-plugin-quota-ledger-${digest}.so`);
  mkdirSync(dirname(nestedShadow), { recursive: true });
  for (const bad of [foreignShadow, nestedShadow, topLevel]) writeFileSync(bad, "ledger plugin");
  for (const bad of [foreignShadow, nestedShadow, topLevel]) {
    await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(bad);
    rmSync(bad);
  }
  rmSync(dirname(nestedShadow), { recursive: true });

  symlinkSync(files(home).plugin, primary);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${primary}.`);
  expect(await cliProxy("install", hub({ home, panel }).machine)).toBe(0);
  expect(existsSync(primary)).toBe(true);
  rmSync(primary);

  rmSync(shadowDir, { recursive: true });
  const outside = temp.make("shadow-elsewhere-");
  symlinkSync(outside, shadowDir);
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow("Keep linked CLI proxy path");
  const linkedCheck = hub({ home, panel }, { page: 200 });
  expect(await cliProxy("check", linkedCheck.machine)).toBe(1);
  expect(linkedCheck.printed.join("\n")).toContain(`${shadowDir} is a link, which Hedge does not follow or replace.`);
});

test("turning the panel off rejects leftover quota-ledger shadow copies until install removes them, while keeping foreign shadow plugins", async () => {
  const { machine, home } = hub({ panel });
  expect(await cliProxy("install", machine)).toBe(0);
  const digest = panel.plugin.sha256.slice(0, 32);
  const shadowDir = join(dataDir(home), "plugins/.shadow");
  mkdirSync(shadowDir, { recursive: true });
  const ownShadow = join(shadowDir, `cliproxy-plugin-quota-ledger-${digest}.so`);
  writeFileSync(ownShadow, "ledger plugin");

  const beforeClose = hub({ home });
  expect(await cliProxy("check", beforeClose.machine)).toBe(1);
  expect(beforeClose.printed.join("\n")).toContain(`The Proxy panel is off, but ${files(home).page}, ${files(home).plugin}, ${ownShadow} are still there`);

  const foreignShadow = join(shadowDir, `cliproxy-plugin-other-${digest}.so`);
  writeFileSync(foreignShadow, "someone else's plugin");
  const off = hub({ home });
  expect(await cliProxy("install", off.machine)).toBe(0);
  expect([existsSync(ownShadow), existsSync(foreignShadow)]).toEqual([false, true]);
  expect(off.printed).toContain(`Kept plugins Hedge did not install: ${foreignShadow}. Remove them: hedge cli-proxy doctor fails while they are there.`);
  await expect(cliProxy("doctor", hub({ home }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${foreignShadow}.`);

  rmSync(foreignShadow);
  expect(await cliProxy("install", hub({ home }).machine)).toBe(0);
  expect(existsSync(shadowDir)).toBe(false);
  expect(await cliProxy("doctor", hub({ home }).machine)).toBe(0);
  expect(await cliProxy("check", hub({ home }).machine)).toBe(0);
});

test("transient reload temp files in .shadow pass once published, persistent temp files fail, unreadable plugin directories fail closed, and backslash names stay foreign", async () => {
  const { machine, home } = hub({ panel });
  expect(await cliProxy("install", machine)).toBe(0);
  const digest = panel.plugin.sha256.slice(0, 32);
  const shadowDir = join(dataDir(home), "plugins/.shadow");
  mkdirSync(shadowDir, { recursive: true });

  const transient = join(shadowDir, ".cliproxy-plugin-pid-42-quota-ledger-12345.so");
  const published = join(shadowDir, `cliproxy-plugin-quota-ledger-${digest}.so`);
  writeFileSync(transient, "partial copy");
  let removed = false;
  const reloading = hub({
    home,
    panel,
    sleep: async () => {
      if (!removed) {
        removed = true;
        writeFileSync(published, "ledger plugin");
        rmSync(transient, { force: true });
      }
    },
  }, { page: 200 });
  expect(await cliProxy("doctor", reloading.machine)).toBe(0);
  rmSync(published, { force: true });

  writeFileSync(transient, "partial copy");
  let tampered = false;
  const badReload = hub({
    home,
    panel,
    sleep: async () => {
      if (!tampered) {
        tampered = true;
        writeFileSync(published, "tampered published shadow");
        rmSync(transient, { force: true });
      }
    },
  }, { page: 200 });
  await expect(cliProxy("doctor", badReload.machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${published}.`);
  rmSync(published, { force: true });

  writeFileSync(transient, "stuck temp");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${transient}.`);
  const stuckCheck = hub({ home, panel }, { page: 200 });
  expect(await cliProxy("check", stuckCheck.machine)).toBe(1);
  expect(stuckCheck.printed.join("\n")).toContain(transient);
  rmSync(transient);

  const locked = join(dataDir(home), "plugins/locked");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o000);
  try {
    await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Could not inspect ${locked}`);
    const lockedCheck = hub({ home, panel }, { page: 200 });
    expect(await cliProxy("check", lockedCheck.machine)).toBe(1);
    expect(lockedCheck.printed.join("\n")).toContain(`Could not inspect ${locked}`);
  } finally {
    chmodSync(locked, 0o700);
    rmSync(locked, { recursive: true });
  }

  const backslash = join(dataDir(home), "plugins", `.shadow\\cliproxy-plugin-quota-ledger-${digest}.so`);
  writeFileSync(backslash, "ledger plugin");
  await expect(cliProxy("doctor", hub({ home, panel }, { page: 200 }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${backslash}.`);
  const offBackslash = hub({ home });
  expect(await cliProxy("install", offBackslash.machine)).toBe(0);
  expect(existsSync(backslash)).toBe(true);
  await expect(cliProxy("doctor", hub({ home }).machine)).rejects.toThrow(`Remove the plugins Hedge did not install: ${backslash}.`);
  const offCheck = hub({ home });
  expect(await cliProxy("check", offCheck.machine)).toBe(1);
  expect(offCheck.printed.join("\n")).toContain(`Remove the plugins Hedge did not install: ${backslash}.`);
  rmSync(backslash);
  expect(await cliProxy("doctor", hub({ home }).machine)).toBe(0);
});

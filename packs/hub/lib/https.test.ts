import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { caddyfile, hubHttps, type HttpsHub } from "./https.ts";
import { fakeRun, modeOf, roleHome } from "./run-testing.ts";
import { writeHome } from "./testing.ts";
import { remoteLauncher } from "../../../src/hub/ssh.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const host = "hub.internal.example.com";

function hub(fields: Partial<HttpsHub> & { listening?: string; waits?: number } = {}) {
  const home = fields.home ?? roleHome(temp.make("hedge-https-"), "hub");
  let checks = 0;
  const fake = fakeRun((command) => {
    if (command[0] === "systemctl" && command[1] !== "--user") return { code: 1 };
    if (command[0] === "ss") return { stdout: ++checks > (fields.waits ?? 2) ? (fields.listening ?? `LISTEN 0 4096 127.0.0.1:60002 0.0.0.0:*\n`) : "" };
    return undefined;
  });
  const printed: string[] = [];
  const slept: number[] = [];
  const { listening: _listening, waits: _waits, ...overrides } = fields;
  const deps: HttpsHub = { home, alias: "my-hub", httpsHost: host, relayPort: 60002, user: "me", uid: 1000, caddyInstalled: () => true, remoteHub: () => "my-hub", run: fake.run, sleep: async (ms) => void slept.push(ms), print: (line) => printed.push(line), ...overrides };
  return { deps, home, calls: fake.calls, printed, slept };
}

const config = (home: string) => join(home, ".local/share/hedge-hub-https/Caddyfile");
const unit = (home: string) => join(home, ".config/systemd/user/hedge-hub-https.service");

test("the HTTPS config serves only loopback at hub.httpsHost and hub.relayPort with renewable private TLS", () => {
  const text = caddyfile("/home/me", host, 60002);
  expect(text).toContain(`https://${host}:60002 {`);
  expect(text).toContain("bind 127.0.0.1");
  expect(text).toContain("tls internal {\n    on_demand\n  }");
  expect(text).toContain("admin off");
  expect(text).not.toContain("60001");
});

test("the HTTPS config forwards the gateway, its OAuth callback, its sign-in pages, its health check and T3, but no proxy", () => {
  const text = caddyfile("/home/me", host, 60002);
  expect(text).toContain("handle /health {\n    reverse_proxy 127.0.0.1:3317\n  }");
  expect(text).toContain("handle /mcphub/* {\n    reverse_proxy 127.0.0.1:3317\n  }");
  expect(text).toContain("handle /mcphub {\n    reverse_proxy 127.0.0.1:3317\n  }");
  expect(text).toContain("handle /mcphub/oauth/callback {\n    rewrite * /oauth/callback\n    reverse_proxy 127.0.0.1:3317\n  }");
  expect(text).toContain(`root * "/home/me/.local/share/hedge-mcphub/signin"`);
  expect(text).toContain("reverse_proxy 127.0.0.1:3773");
  expect(text).not.toMatch(/8317|\/v1|management/);
});

test("install writes the config and unit with mode 600 in a private folder, starts the unit, and waits for the loopback listener on the injected clock", async () => {
  const { deps, home, calls, slept, printed } = hub();
  expect(await hubHttps("install", deps)).toBe(0);
  expect(readFileSync(config(home), "utf8")).toBe(caddyfile(home, host, 60002));
  expect(readFileSync(unit(home), "utf8")).toContain("Restart=always");
  expect([modeOf(statSync(config(home))), modeOf(statSync(unit(home))), modeOf(statSync(join(home, ".local/share/hedge-hub-https")))]).toEqual(["600", "600", "700"]);
  expect(calls).toContain(`/usr/bin/caddy validate --config ${config(home)} --adapter caddyfile`);
  expect(calls).toContain("sudo -n loginctl enable-linger me");
  expect(calls).toContain("systemctl --user restart hedge-hub-https.service");
  expect(calls).toContain("systemctl --user enable --now hedge-hub-https.service");
  expect(calls.filter((call) => call.startsWith("ss ")).length).toBe(4);
  expect(slept).toEqual([100, 100]);
  expect(printed.at(-1)).toBe(`Hub HTTPS: active at https://${host}:60002`);
});

test("a second install with nothing changed does not restart Caddy", async () => {
  const { deps } = hub();
  await hubHttps("install", deps);
  const again = hub({ home: deps.home, listening: "LISTEN 0 4096 127.0.0.1:60002 0.0.0.0:*\n" });
  expect(await hubHttps("install", again.deps)).toBe(0);
  expect(again.calls).not.toContain("systemctl --user restart hedge-hub-https.service");
});

test("install puts Caddy in only when it is missing, and masks the packaged system service first", async () => {
  const { deps, calls } = hub({ caddyInstalled: () => false });
  await hubHttps("install", deps);
  const mask = calls.indexOf("sudo -n systemctl mask caddy.service caddy-api.service");
  expect(mask).toBeGreaterThanOrEqual(0);
  expect(calls.indexOf("sudo -n apt-get install -y caddy")).toBe(mask + 1);
  expect(hub().calls.some((call) => call.includes("apt-get"))).toBe(false);
});

test("install keeps an unmanaged system Caddy service and stops", async () => {
  const home = roleHome(temp.make("hedge-https-"), "hub");
  const { run, calls } = fakeRun((command) => (command.join(" ") === "systemctl is-active --quiet caddy.service" ? { code: 0 } : command[0] === "systemctl" && command[1] !== "--user" ? { code: 1 } : undefined));
  await expect(hubHttps("install", { ...hub({ home }).deps, run })).rejects.toThrow("Keep unmanaged system Caddy");
  expect(existsSync(config(home))).toBe(false);
  expect(calls.some((call) => call.startsWith("systemctl --user"))).toBe(false);
});

test("a changed host name replaces Hedge's own config, but a file Hedge did not write stays", async () => {
  const { deps, home } = hub();
  await hubHttps("install", deps);
  await hubHttps("install", { ...hub({ home }).deps, httpsHost: "other.internal.example.com" });
  expect(readFileSync(config(home), "utf8")).toContain("https://other.internal.example.com:60002 {");
  writeFileSync(unit(home), "[Service]\nExecStart=/usr/bin/caddy\n");
  await expect(hubHttps("install", hub({ home }).deps)).rejects.toThrow(`Keep unmanaged hub HTTPS file: ${unit(home)}`);
  expect(readFileSync(unit(home), "utf8")).toBe("[Service]\nExecStart=/usr/bin/caddy\n");
});

test("install refuses symlinked paths and writes nothing through them", async () => {
  const home = roleHome(temp.make("hedge-https-"), "hub");
  const elsewhere = temp.make("hedge-elsewhere-");
  mkdirSync(join(home, ".local/share/hedge-hub-https"), { recursive: true });
  symlinkSync(join(elsewhere, "Caddyfile"), config(home));
  await expect(hubHttps("install", hub({ home }).deps)).rejects.toThrow("Keep linked hub HTTPS path");
  expect(existsSync(join(elsewhere, "Caddyfile"))).toBe(false);
  const other = roleHome(temp.make("hedge-https-"), "hub");
  mkdirSync(join(other, ".local/share/hedge-hub-https/caddy/pki/authorities"), { recursive: true });
  symlinkSync(elsewhere, join(other, ".local/share/hedge-hub-https/caddy/pki/authorities/local"));
  await expect(hubHttps("install", hub({ home: other }).deps)).rejects.toThrow("Keep linked hub HTTPS path");
});

test("with hub.httpsHost empty, every mode does nothing and passes, on any machine", async () => {
  for (const mode of ["plan", "install", "doctor"] as const) {
    const { deps, calls, printed } = hub({ home: roleHome(temp.make("hedge-https-"), "devbox"), httpsHost: undefined });
    expect(await hubHttps(mode, deps)).toBe(0);
    expect(calls).toEqual([]);
    expect(printed).toEqual(["Hub HTTPS is off: hub.httpsHost is empty."]);
  }
});

test("hub HTTPS runs only on the hub", async () => {
  const { deps, calls } = hub({ home: roleHome(temp.make("hedge-https-"), "devbox") });
  await expect(hubHttps("install", deps)).rejects.toThrow("hedge hub-https install runs only on the hub");
  expect(calls).toEqual([]);
});

test("doctor fails when Caddy listens anywhere but loopback, and rejects a host name that is not one", async () => {
  const { deps } = hub();
  await hubHttps("install", deps);
  const open = hub({ home: deps.home, waits: 0, listening: "LISTEN 0 4096 127.0.0.1:60002 0.0.0.0:*\nLISTEN 0 4096 0.0.0.0:60002 0.0.0.0:*\n" });
  await expect(hubHttps("doctor", open.deps)).rejects.toThrow("must listen on loopback only");
  await expect(hubHttps("plan", hub({ httpsHost: "bad host\nExecStart=x" }).deps)).rejects.toThrow("hub.httpsHost is not a host name");
});

const authority = (home: string) => join(home, ".local/share/hedge-hub-https/caddy/pki/authorities/local");
const certificate = "-----BEGIN CERTIFICATE-----\nMIIBroot\n-----END CERTIFICATE-----\n";
const keyLabel = ["EC", "PRIVATE", "KEY"].join(" ");
const privateKey = `-----BEGIN ${keyLabel}-----\nnot-a-real-key-secret\n-----END ${keyLabel}-----\n`;

test("ca prints the path and contents of Caddy's public root certificate on the hub, and never its key", async () => {
  const { deps, home, calls, printed } = hub();
  writeHome(home, { ".local/share/hedge-hub-https/caddy/pki/authorities/local/root.crt": certificate, ".local/share/hedge-hub-https/caddy/pki/authorities/local/root.key": privateKey });
  expect(await hubHttps("ca", deps)).toBe(0);
  expect(printed).toEqual([`Hub HTTPS root certificate: ${join(authority(home), "root.crt")}`, certificate.trimEnd()]);
  expect(printed.join("\n")).not.toMatch(/PRIVATE KEY|secret/);
  expect(calls).toEqual([]);
});

test("ca refuses a certificate file that holds a private key, a linked authority folder, and a hub without a certificate yet", async () => {
  const mixed = hub();
  writeHome(mixed.home, { ".local/share/hedge-hub-https/caddy/pki/authorities/local/root.crt": certificate + privateKey });
  await expect(hubHttps("ca", mixed.deps)).rejects.toThrow("is not a public certificate");
  expect(mixed.printed.join("\n")).not.toContain("secret");
  const linked = hub();
  const elsewhere = temp.make("hedge-elsewhere-");
  writeHome(elsewhere, { "root.crt": certificate });
  mkdirSync(join(authority(linked.home), ".."), { recursive: true });
  symlinkSync(elsewhere, authority(linked.home));
  await expect(hubHttps("ca", linked.deps)).rejects.toThrow("Keep linked hub HTTPS path");
  await expect(hubHttps("ca", hub().deps)).rejects.toThrow("Run hedge hub-https install");
  await expect(hubHttps("ca", hub({ home: roleHome(temp.make("hedge-https-"), "mac") }).deps)).rejects.toThrow("runs only on the hub");
});

test("trusted passes at once without an HTTPS host, and runs nothing", async () => {
  const off = hub({ home: roleHome(temp.make("hedge-https-"), "mac"), httpsHost: undefined });
  expect(await hubHttps("trusted", off.deps)).toBe(0);
  expect(off.calls).toEqual([]);
});

function trustSandbox(fields: { trusted: boolean; answer?: string; sshCode?: number; ownAuthority?: string; machine?: Record<string, unknown>; profile?: Record<string, unknown>; alias?: string; keychainTrusts?: string }) {
  const home = temp.make("hedge-https-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(fields.machine ?? { schema: 1, role: "mac" }));
  if (fields.ownAuthority !== undefined) {
    mkdirSync(join(home, ".local/share/hedge-hub-https/caddy/pki/authorities/local"), { recursive: true });
    writeFileSync(join(home, ".local/share/hedge-hub-https/caddy/pki/authorities/local/root.crt"), fields.ownAuthority);
  }
  const bin = temp.make("hedge-bin-");
  const log = join(bin, "calls.log");
  const trustedCertificate = join(bin, "trusted.crt");
  writeFileSync(trustedCertificate, fields.keychainTrusts ?? certificate);
  writeFileSync(join(bin, "answer"), fields.answer ?? `Hub HTTPS root certificate: /home/me/.local/share/hedge-hub-https/caddy/pki/authorities/local/root.crt\n${certificate}`);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "ssh $*" >> "${log}"\n/bin/cat "${join(bin, "answer")}"\nexit ${fields.sshCode ?? 0}\n`);
  writeFileSync(join(bin, "security"), `#!/bin/sh\necho "security $*" >> "${log}"\nwhile [ $# -gt 0 ]; do [ "$1" = -c ] && /bin/cat "$2" > "${join(bin, "checked.crt")}"; shift; done\n[ "$(/bin/cat "${join(bin, "checked.crt")}")" = "$(/bin/cat "${trustedCertificate}")" ] || { echo 'Cert Verify Result: CSSMERR_TP_NOT_TRUSTED' >&2; exit 1; }\n${fields.trusted ? "exit 0" : "echo 'Cert Verify Result: CSSMERR_TP_NOT_TRUSTED' >&2; exit 1"}\n`);
  for (const name of ["ssh", "security"]) chmodSync(join(bin, name), 0o755);
  const settings = { "hub.alias": fields.alias ?? "my-hub", "hub.httpsHost": host, "hub.relayPort": 60002 };
  const env: Record<string, string> = { HOME: home, PATH: bin, TMPDIR: temp.make("hedge-tmp-"), HEDGE_SETTINGS: JSON.stringify(settings) };
  const profileDir = temp.make("hedge-profile-");
  writeFileSync(join(profileDir, "hedge.json"), JSON.stringify(fields.profile ?? {}));
  env.HEDGE_PROFILE_DIR = profileDir;
  const probe = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "../commands/hub-https.ts"), "trusted"], { env });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { bin, probe, calls, profileDir };
}

test("trusted fetches the hub's root certificate over SSH and passes only when this Mac's keychain trust settings accept it", () => {
  const trusted = trustSandbox({ trusted: true });
  expect(trusted.probe().exitCode).toBe(0);
  const [ssh, security] = trusted.calls();
  expect(ssh).toStartWith("ssh -T -o BatchMode=yes -o ConnectTimeout=30 -o ForwardAgent=no my-hub ");
  expect(ssh).toContain(`${remoteLauncher} hub-https ca`);
  expect(security).toMatch(/^security verify-cert -l -L -p ssl -c \S+$/);
  expect(readFileSync(join(trusted.bin, "checked.crt"), "utf8")).toBe(certificate);
  expect(existsSync(security!.split(" ").at(-1)!)).toBe(false);
  const present = trustSandbox({ trusted: false });
  expect(present.probe().exitCode).toBe(1);
  expect(present.calls()[1]).toStartWith("security verify-cert ");
});

const hubCa = readFileSync(join(import.meta.dir, "fixtures/hub-ca.crt"), "utf8");
const formerHubCa = readFileSync(join(import.meta.dir, "fixtures/former-hub-ca.crt"), "utf8");
const checkedCertificate = (bin: string) => new X509Certificate(readFileSync(join(bin, "checked.crt"))).subject;

test("on the hub itself trusted reads the hub's own root certificate and never dials the hub over SSH", () => {
  const onTheHub = { machine: { schema: 1, role: "hub", name: "my-hub" }, profile: { hub: "my-hub", devboxes: ["my-hub"] }, keychainTrusts: hubCa };
  const own = trustSandbox({ trusted: true, ownAuthority: hubCa, ...onTheHub });
  expect(own.probe().exitCode).toBe(0);
  expect(own.calls().map((call) => call.split(" ")[0])).toEqual(["security"]);
  expect(checkedCertificate(own.bin)).toBe("CN=Hedge Test Hub CA");
  const broken = trustSandbox({ trusted: true, ownAuthority: "not a certificate", ...onTheHub });
  expect(broken.probe().exitCode).toBe(1);
  expect(broken.calls()).toEqual([]);
  const missing = trustSandbox({ trusted: true, ...onTheHub });
  const result = missing.probe();
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("Hub HTTPS has no root certificate yet.");
  expect(missing.calls()).toEqual([]);
});

test("a former hub whose alias still names itself fetches the current hub's root certificate from the current hub, and ignores the one it kept", () => {
  const former = { ownAuthority: formerHubCa, alias: "old-hub", machine: { schema: 1, role: "hub", name: "old-hub" }, profile: { hub: "my-hub" }, keychainTrusts: hubCa };
  const moved = trustSandbox({ trusted: true, answer: `Hub HTTPS root certificate: /x/root.crt\n${hubCa}`, ...former });
  expect(moved.probe().exitCode).toBe(0);
  const [ssh, security] = moved.calls();
  expect(ssh!.split(" ")).toContain("my-hub");
  expect(ssh!.split(" ")).not.toContain("old-hub");
  expect(security).toStartWith("security verify-cert ");
  expect(checkedCertificate(moved.bin)).toBe("CN=Hedge Test Hub CA");
  const stillOld = trustSandbox({ trusted: true, answer: `Hub HTTPS root certificate: /x/root.crt\n${hubCa}`, ...former, keychainTrusts: formerHubCa });
  expect(stillOld.probe().exitCode).toBe(1);
});

test.each([
  ["caught mid-write", (dir: string) => writeFileSync(join(dir, "hedge.json"), '{"hub": "my-')],
  ["missing", (dir: string) => rmSync(join(dir, "hedge.json"))],
  ["not an object", (dir: string) => writeFileSync(join(dir, "hedge.json"), "[]")],
])("trusted fails, and checks no certificate, while the profile that names the hub is %s", (_, damage) => {
  const sandbox = trustSandbox({ trusted: true, ownAuthority: formerHubCa, alias: "my-hub", machine: { schema: 1, role: "hub", name: "old-hub" }, profile: { hub: "my-hub" }, keychainTrusts: formerHubCa });
  damage(sandbox.profileDir);
  const result = sandbox.probe();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString() + result.stdout.toString()).toContain("Hedge cannot read the profile that names the hub");
  expect(sandbox.calls()).toEqual([]);
});

test("trusted fails, and checks no certificate, when neither the profile nor hub.alias names the hub", () => {
  const sandbox = trustSandbox({ trusted: true, ownAuthority: formerHubCa, alias: "", machine: { schema: 1, role: "mac", name: "laptop" }, profile: {}, keychainTrusts: formerHubCa });
  const result = sandbox.probe();
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("Neither the profile nor hub.alias names the hub.");
  expect(sandbox.calls()).toEqual([]);
});

test("trusted gives the SSH call and the keychain check a time limit", async () => {
  const home = roleHome(temp.make("hedge-https-"), "mac");
  const limits: Array<[string, number | undefined]> = [];
  const answer = `Hub HTTPS root certificate: /x/root.crt\n${certificate}`;
  const { deps } = hub({ home, run: async (command, options) => (limits.push([command[0]!, options?.timeoutMs]), { code: 0, stdout: command[0] === "ssh" ? answer : "", stderr: "" }) });
  expect(await hubHttps("trusted", deps)).toBe(0);
  expect(limits.map(([name]) => name)).toEqual(["ssh", "security"]);
  for (const [, limit] of limits) expect(limit).toBeGreaterThan(0);
});

test("trusted fails without asking the keychain when the hub gives no certificate, or one that holds a key", () => {
  for (const fields of [{ trusted: true, sshCode: 255, answer: "" }, { trusted: true, answer: `Hub HTTPS root certificate: /x/root.crt\n${certificate}${privateKey}` }]) {
    const sandbox = trustSandbox(fields);
    expect(sandbox.probe().exitCode).not.toBe(0);
    expect(sandbox.calls().some((call) => call.startsWith("security"))).toBe(false);
  }
});

test("remove stops and deletes the unit and config it wrote, keeps the certificate authority, and left then reports nothing left", async () => {
  const { deps, home } = hub();
  await hubHttps("install", deps);
  const authority = join(home, ".local/share/hedge-hub-https/caddy/pki/authorities/local/root.crt");
  mkdirSync(join(authority, ".."), { recursive: true });
  writeFileSync(authority, "certificate\n");
  expect(await hubHttps("left", { ...deps, httpsHost: undefined })).toBe(0);
  const removing = hub({ home, httpsHost: undefined });
  expect(await hubHttps("remove", removing.deps)).toBe(0);
  expect(removing.calls).toContain("systemctl --user disable --now hedge-hub-https.service");
  expect(removing.calls).toContain("systemctl --user daemon-reload");
  expect([existsSync(config(home)), existsSync(unit(home)), existsSync(authority)]).toEqual([false, false, true]);
  expect(await hubHttps("left", removing.deps)).toBe(1);
  const again = hub({ home });
  expect(await hubHttps("remove", again.deps)).toBe(0);
  expect(again.calls).toEqual([]);
});

test("remove keeps a unit file that Hedge did not write", async () => {
  const { deps, home, calls } = hub();
  mkdirSync(join(unit(home), ".."), { recursive: true });
  writeFileSync(unit(home), "[Unit]\nDescription=mine\n");
  await expect(hubHttps("remove", deps)).rejects.toThrow("Keep unmanaged hub HTTPS file");
  expect(readFileSync(unit(home), "utf8")).toBe("[Unit]\nDescription=mine\n");
  expect(calls).toEqual([]);
});

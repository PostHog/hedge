import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { hubSecretValues } from "../../slack/lib/hub-secrets.ts";
import { holdsValue } from "../../slack/lib/reply.ts";
import { gmail, slack } from "./apps.ts";
import { bridgeBundle, buildImage, install, mcphubImage } from "./install.ts";
import { dockerHost, environmentOf, fakeHub, fakeMcpHub, fakeRun, mcphubFetch, writeMachineFile, writeMcpHubSettings, type FakeContainer, type RunCall } from "./testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function hubHome(role = "hub") {
  const home = temp.make("hedge-mcphub-install-");
  writeMachineFile(home, role);
  return home;
}

function docker(container?: Record<string, unknown>) {
  return (call: RunCall) => {
    const [tool, noun, verb, name] = call.command;
    if (tool !== "docker") return {};
    if (noun === "image" && verb === "inspect") return { stdout: JSON.stringify([{ Id: `sha256:${name}` }]) };
    if (noun === "container" && verb === "inspect") return container ? { stdout: JSON.stringify([container]) } : { code: 1, stderr: "No such container" };
    return {};
  };
}

const slackSecretsFolder = (home: string) => join(home, ".config/hedge/secrets/slack");
const startCommand = (home: string, image: string) => ["docker", "run", "-d", "--name", "hedge-mcphub", "--label", "org.hedge.service=mcphub", "--restart", "unless-stopped",
  "--user", "1000:1000", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--env-file", join(home, ".local/share/hedge-mcphub/runtime.env"),
  "-p", "127.0.0.1:3317:3000", "-v", `${join(home, ".local/share/hedge-mcphub")}/data:/app/data`, "-v", `${join(home, ".local/share/hedge-mcphub")}/logs:/app/logs`,
  "-v", `${join(home, ".local/share/hedge/codex")}:/opt/hedge-codex:ro`, "--entrypoint", "node", image, "dist/index.js"];
const codexMounted = [{ Destination: "/opt/hedge-codex" }];
const slackServer = { type: "stdio", command: "node", args: ["/app/hedge-app-bridge.mjs"], description: "Added by Hedge" };
const bridgeSlack = (home: string, server: Record<string, unknown> = slackServer) => writeMcpHubSettings(home, { mcpServers: { tickets: {}, slack: server } });
const digestsFolder = (home: string) => join(home, ".local/share/hedge/secret-digests");
const digestsMount = "/hedge-secret-digests";
const digestsMountOf = (container: FakeContainer) => container.Mounts.filter((mount) => mount.Destination === digestsMount);

test("install runs only on Linux", async () => {
  await expect(install(fakeHub(hubHome(), { platform: "darwin" }))).rejects.toThrow("Install MCPHub on the Linux hub.");
});

test("install starts the built image on loopback port 3317 with no secret in argv, then syncs the hedge group once MCPHub answers", async () => {
  const home = hubHome();
  const api = fakeMcpHub({ notReadyFor: 2, home });
  const { calls, run } = fakeRun(docker());
  const slept: number[] = [];
  const hub = fakeHub(home, { run, fetch: mcphubFetch(api), sleep: async (ms) => { slept.push(ms); } });
  await install(hub);
  const image = calls[0]!.command[3]!;
  expect(image).toMatch(/^hedge-mcphub:1\.1\.0-[0-9a-f]{12}$/);
  expect(calls.map((call) => call.command)).toEqual([["docker", "image", "inspect", image], ["docker", "container", "inspect", "hedge-mcphub"], ["docker", "image", "inspect", image], startCommand(home, image)]);
  const secrets = readFileSync(join(home, ".local/share/hedge-mcphub/runtime.env"), "utf8").match(/=([\w-]{43})$/gm)!.map((line) => line.slice(1));
  expect(secrets).toHaveLength(2);
  for (const secret of secrets) expect(JSON.stringify(calls)).not.toContain(secret);
  expect(slept).toEqual([500, 500]);
  expect(api.groups).toEqual([{ id: "group-1", name: "hedge", servers: ["tickets", "calendar"] }]);
  expect(hub.printed).toEqual(["MCPHub installed: http://127.0.0.1:3317/mcphub/"]);
  expect(statSync(join(home, ".local/share/hedge/codex")).isDirectory()).toBe(true);
  expect(existsSync(digestsFolder(home))).toBe(false);
});

test("install keeps a running container of the same image, starts a stopped one, and replaces one of an older image", async () => {
  const label = { "org.hedge.service": "mcphub" };
  const image = (calls: RunCall[]) => calls[0]!.command[3]!;
  const sameImage = (home: string, running: boolean) => {
    const fake: ReturnType<typeof fakeRun> = fakeRun((call) => docker({ Config: { Labels: label, Env: environmentOf(home) }, Image: `sha256:${image(fake.calls)}`, State: { Running: running }, Mounts: codexMounted })(call));
    return fake;
  };
  const keptHome = hubHome();
  const kept = sameImage(keptHome, true);
  await install(fakeHub(keptHome, { run: kept.run }));
  expect(kept.calls.filter((call) => !call.command.includes("inspect"))).toEqual([]);
  const stoppedHome = hubHome();
  const stopped = sameImage(stoppedHome, false);
  await install(fakeHub(stoppedHome, { run: stopped.run }));
  expect(stopped.calls.filter((call) => !call.command.includes("inspect")).map((call) => call.command)).toEqual([["docker", "start", "hedge-mcphub"]]);
  const home = hubHome();
  const old = fakeRun(docker({ Config: { Labels: label }, Image: "sha256:older", State: { Running: true }, Mounts: codexMounted }));
  await install(fakeHub(home, { run: old.run }));
  expect(old.calls.filter((call) => !call.command.includes("inspect")).map((call) => call.command)).toEqual([["docker", "stop", "hedge-mcphub"], ["docker", "rm", "hedge-mcphub"], startCommand(home, image(old.calls))]);
});

test("install replaces a container of the same image that cannot reach the hub's Codex, so the Slack bridge can start it", async () => {
  const home = hubHome();
  const fake: ReturnType<typeof fakeRun> = fakeRun((call) => docker({ Config: { Labels: { "org.hedge.service": "mcphub" }, Env: environmentOf(home) }, Image: `sha256:${fake.calls[0]!.command[3]}`, State: { Running: true }, Mounts: [] })(call));
  await install(fakeHub(home, { run: fake.run }));
  expect(fake.calls.filter((call) => !call.command.includes("inspect")).map((call) => call.command)).toEqual([["docker", "stop", "hedge-mcphub"], ["docker", "rm", "hedge-mcphub"], startCommand(home, fake.calls[0]!.command[3]!)]);
});

test("on a hub with the Slack bridge, no file that the gateway container mounts holds a Slack secret value or any of its encodings", async () => {
  const home = hubHome();
  bridgeSlack(home);
  mkdirSync(slackSecretsFolder(home), { recursive: true, mode: 0o700 });
  const signingPrivateKey = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url");
  writeFileSync(join(slackSecretsFolder(home), "shared"), JSON.stringify({ router: "https://router.example", team: "T1", user: "U1", userToken: `xoxp-${crypto.randomUUID()}`, credential: `cred-${crypto.randomUUID()}`, signingKey: "public-signing-key", signingPrivateKey }));
  writeFileSync(join(slackSecretsFolder(home), "shared.renewal"), JSON.stringify({ credential: `renewed-${crypto.randomUUID()}` }));
  const secrets = hubSecretValues(home);
  expect(secrets).toHaveLength(4);
  const host = dockerHost(home);
  await install(fakeHub(home, { run: fakeRun(host).run }));
  const mounted = host.container()!.Mounts.filter((mount) => mount.Destination.startsWith("/hedge-"));
  const files = mounted.flatMap((mount) => readdirSync(mount.Source!, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(holdsValue(readFileSync(file, "utf8"), secrets)).toBe(false);
});

test("on a hub with the Slack bridge, install mounts the secret digests folder read-only, made private, and replaces a container without it, with it writable, or with the Slack secrets folder an older Hedge mounted", async () => {
  const installedAgain = async (change: (mounts: FakeContainer["Mounts"], home: string) => FakeContainer["Mounts"]) => {
    const home = hubHome();
    bridgeSlack(home);
    const host = dockerHost(home);
    await install(fakeHub(home, { run: fakeRun(host).run }));
    const first = host.container()!;
    first.Mounts = change(first.Mounts, home);
    await install(fakeHub(home, { run: fakeRun(host).run }));
    const after = host.container()!;
    return { home, replaced: after !== first, running: after.State.Running, mounted: after.Mounts.filter((mount) => mount.Destination.startsWith("/hedge-")) };
  };
  const results = [
    await installedAgain((mounts) => mounts.filter((mount) => mount.Destination !== digestsMount)),
    await installedAgain((mounts) => mounts.map((mount) => (mount.Destination === digestsMount ? { ...mount, RW: true } : mount))),
    await installedAgain((mounts, home) => [...mounts, { Source: slackSecretsFolder(home), Destination: "/hedge-secrets/.config/hedge/secrets/slack", RW: false }]),
    await installedAgain((mounts) => mounts),
  ];
  for (const { home, running, mounted } of results) {
    expect(running).toBe(true);
    expect(mounted).toEqual([{ Source: digestsFolder(home), Destination: digestsMount, RW: false }]);
    expect(statSync(digestsFolder(home)).mode & 0o777).toBe(0o700);
    expect(statSync(join(digestsFolder(home), "slack.json")).mode & 0o777).toBe(0o600);
  }
  expect(results.map((result) => result.replaced)).toEqual([true, true, true, false]);
});

test.each([
  ["the current entry", slackServer],
  ["the entry an older Hedge registered", { ...slackServer, args: ["/app/hedge-slack-bridge.mjs"] }],
  ["the entry Hedge registers, serving the Slack app", { ...slackServer, env: { HEDGE_APP: JSON.stringify(slack) } }],
])("with Hedge's Slack bridge on %s, install mounts the secret digests folder read-only", async (_, server) => {
  const home = hubHome();
  bridgeSlack(home, server);
  const host = dockerHost(home);
  await install(fakeHub(home, { run: fakeRun(host).run }));
  expect(digestsMountOf(host.container()!)).toEqual([{ Source: digestsFolder(home), Destination: digestsMount, RW: false }]);
});

test.each([
  ["a Slack bridge folder that a sign-in left without a registered bridge", (home: string) => mkdirSync(join(home, ".local/share/hedge-mcphub/data/slack-codex"), { recursive: true })],
  ["a Slack bridge that is turned off", (home: string) => bridgeSlack(home, { ...slackServer, enabled: false })],
  ["a server named slack that is not Hedge's bridge", (home: string) => bridgeSlack(home, { type: "streamable-http", url: "https://slack.example/mcp" })],
  ["Hedge's bridge under the name slack serving another app", (home: string) => bridgeSlack(home, { ...slackServer, env: { HEDGE_APP: JSON.stringify(gmail) } })],
  ["Hedge's bridge under the name slack with an unreadable app", (home: string) => bridgeSlack(home, { ...slackServer, env: { HEDGE_APP: "{" } })],
])("with %s, install mounts no secret digests", async (_, arrange) => {
  const home = hubHome();
  arrange(home);
  const host = dockerHost(home);
  await install(fakeHub(home, { run: fakeRun(host).run }));
  expect(host.container()!.Mounts.filter((mount) => mount.Destination.startsWith("/hedge-"))).toEqual([]);
  expect(existsSync(digestsFolder(home))).toBe(false);
});

test("install refuses a linked secret digests folder, so the gateway never mounts another folder in its place", async () => {
  const home = hubHome();
  bridgeSlack(home);
  const shared = temp.make("shared-digests-");
  mkdirSync(join(home, ".local/share/hedge"), { recursive: true });
  symlinkSync(shared, digestsFolder(home));
  const { calls, run } = fakeRun(docker());
  await expect(install(fakeHub(home, { run }))).rejects.toThrow(`Keep linked secret digests folder: ${digestsFolder(home)}`);
  expect(calls.some((call) => call.command[1] === "run")).toBe(false);
});

test("installing again on a hub that an older Hedge installed at its HTTPS host moves MCPHub to loopback and keeps every secret", async () => {
  const home = hubHome();
  const docker = fakeRun(dockerHost(home));
  await install(fakeHub(home, { run: docker.run, gateway: { httpsHost: "hub.internal.example.com", relayPort: 60001 } }));
  const settingsPath = join(home, ".local/share/hedge-mcphub/data/mcp_settings.json");
  const environmentPath = join(home, ".local/share/hedge-mcphub/runtime.env");
  const before = { settings: JSON.parse(readFileSync(settingsPath, "utf8")), environment: environmentOf(home) };
  expect(before.settings.systemConfig.install.baseUrl).toBe("https://hub.internal.example.com:60001/mcphub");
  const oldEnvironment = join(home, "old-runtime-env");
  linkSync(environmentPath, oldEnvironment);
  docker.calls.length = 0;
  const hub = fakeHub(home, { run: docker.run });
  await install(hub);
  const after = { settings: JSON.parse(readFileSync(settingsPath, "utf8")), environment: environmentOf(home) };
  expect(after.settings.systemConfig.install.baseUrl).toBe("http://127.0.0.1:3317/mcphub");
  expect(after.settings.bearerKeys).toEqual(before.settings.bearerKeys);
  expect(after.environment).toEqual(before.environment.map((line: string) => (line.startsWith("INSTALL_BASE_URL=") ? "INSTALL_BASE_URL=http://127.0.0.1:3317/mcphub" : line)));
  expect(readFileSync(oldEnvironment, "utf8")).toContain("INSTALL_BASE_URL=https://hub.internal.example.com:60001/mcphub");
  for (const path of [settingsPath, environmentPath]) expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(docker.calls.filter((call) => !call.command.includes("inspect")).map((call) => call.command.slice(0, 2))).toEqual([["docker", "stop"], ["docker", "rm"], ["docker", "run"]]);
  expect(hub.printed).toEqual(["MCPHub installed: http://127.0.0.1:3317/mcphub/"]);
  docker.calls.length = 0;
  await install(fakeHub(home, { run: docker.run }));
  expect(docker.calls.filter((call) => !call.command.includes("inspect"))).toEqual([]);
});

test("install keeps a container named hedge-mcphub that Hedge did not make", async () => {
  const { calls, run } = fakeRun(docker({ Config: { Labels: {} }, Image: "sha256:other", State: { Running: true } }));
  await expect(install(fakeHub(hubHome(), { run }))).rejects.toThrow("Keep unmanaged Docker container hedge-mcphub. Review it before installation.");
  expect(calls.some((call) => ["run", "stop", "rm"].includes(call.command[1]!))).toBe(false);
});

test("the build checks the pinned source archive, applies the approval patch, and layers only the compiled files and the SDK", async () => {
  const archive = new TextEncoder().encode("mcphub source");
  const source = { url: "https://codeload.example.com/mcphub.tar.gz", sha256: createHash("sha256").update(archive).digest("hex") };
  let dockerfile = "";
  let bridge = Buffer.alloc(0);
  const { calls, run } = fakeRun((call) => {
    const [tool, noun, verb] = call.command;
    if (tool === "docker" && noun === "image" && verb === "inspect") return { code: 1 };
    if (tool === "docker" && noun === "run") {
      const output = call.command[call.command.indexOf("-v", call.command.indexOf("-v") + 1) + 1]!.split(":")[0]!;
      for (const file of ["clients/legacyMcpClient.js", "services/mcpService.js"]) mkdirSync(join(output, file, ".."), { recursive: true }), writeFileSync(join(output, file), file);
    }
    if (tool === "docker" && noun === "build") dockerfile = readFileSync(join(call.command[4]!, "Dockerfile"), "utf8"), bridge = readFileSync(join(call.command[4]!, "hedge-app-bridge.mjs"));
    return {};
  });
  const fetched: string[] = [];
  const hub = fakeHub(hubHome(), { run, fetch: async (url) => (fetched.push(String(url)), new Response(archive)) });
  const image = await buildImage(hub, source);
  expect(fetched).toEqual([source.url]);
  const steps = calls.map((call) => call.command.slice(0, 2).join(" "));
  expect(steps).toEqual(["docker image", "tar xzf", "git apply", "docker run", "docker build"]);
  expect(calls[2]!.command[2]).toBe(join(hub.root, "mcphub/1.1.0-elicitation.patch"));
  expect(calls[3]!.command).toContain(mcphubImage);
  expect(calls[4]!.command.slice(0, 4)).toEqual(["docker", "build", "-t", image]);
  expect(dockerfile).toStartWith(`FROM ${mcphubImage}\nCOPY sdk/ /hedge-sdk/\n`);
  expect(dockerfile).toEndWith("COPY hedge-app-bridge.mjs /app/hedge-app-bridge.mjs\nCOPY hedge-app-bridge.mjs /app/hedge-slack-bridge.mjs\nLABEL org.hedge.patch=\"1.1.0-elicitation\"\n");
  expect(bridge.equals(await bridgeBundle(hub.root))).toBe(true);
  expect(dockerfile).not.toMatch(/grafana/i);
  expect(existsSync(calls[4]!.command[4]!)).toBe(false);
});

test("the gateway image tag is the same from different working directories", async () => {
  const home = temp.make("hedge-mcphub-tag-");
  const config = join(home, "bunfig.toml");
  writeFileSync(config, "");
  const readImage = async (cwd: string) => {
    const child = Bun.spawn([process.execPath, `--config=${config}`, "--no-env-file", "--eval", `
      import { buildImage } from ${JSON.stringify(import.meta.resolve("./install.ts"))};
      import { fakeHub } from ${JSON.stringify(import.meta.resolve("./testing.ts"))};
      console.log(await buildImage(fakeHub(${JSON.stringify(home)})));
    `], { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exitCode !== 0) throw new Error(`Image tag probe exited with ${exitCode}: ${stderr}`);
    return stdout.trim();
  };
  const image = await readImage(import.meta.dir);
  const elsewhere = await readImage(home);
  expect(image).toMatch(/^hedge-mcphub:1\.1\.0-[0-9a-f]{12}$/);
  expect(elsewhere).toBe(image);
});

test("changes to the bundled bridge or MCPHub build inputs change the image tag", async () => {
  const root = temp.make("hedge-mcphub-build-inputs-");
  mkdirSync(join(root, "lib"));
  mkdirSync(join(root, "mcphub/sdk"), { recursive: true });
  writeFileSync(join(root, "lib/app-bridge.ts"), 'export { bridge } from "./dependency.ts";');
  const inputs = [
    ["lib/dependency.ts", 'export const bridge = "initial";', 'export const bridge = "updated";'],
    ["mcphub/1.1.0-elicitation.patch", "initial patch", "updated patch"],
    ["mcphub/sdk/package.json", "{}", '{"version":"1.0.0"}'],
    ["mcphub/sdk/pnpm-lock.yaml", "lockfileVersion: '9.0'", "lockfileVersion: '9.1'"],
  ] as const;
  for (const [file, initial] of inputs) writeFileSync(join(root, file), initial);
  const hub = fakeHub(temp.make("hedge-mcphub-tag-"), { root });
  let image = await buildImage(hub);
  expect(image).toMatch(/^hedge-mcphub:1\.1\.0-[0-9a-f]{12}$/);
  for (const [file, , changed] of inputs) {
    writeFileSync(join(root, file), changed);
    const next = await buildImage(hub);
    expect(next).not.toBe(image);
    image = next;
  }
});

test("the build refuses a source archive whose checksum does not match", async () => {
  const { calls, run } = fakeRun((call) => (call.command[1] === "image" ? { code: 1 } : {}));
  const hub = fakeHub(hubHome(), { run, fetch: async () => new Response("tampered") });
  await expect(buildImage(hub, { url: "https://codeload.example.com/mcphub.tar.gz", sha256: "0".repeat(64) })).rejects.toThrow("MCPHub source checksum mismatch");
  expect(calls.map((call) => call.command[0])).toEqual(["docker"]);
});

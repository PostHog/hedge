import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { providerConfigAdapter, type CommandRunner } from "../../src/adapters/provider-config/adapter.ts";
import { t3Adapter } from "../../src/adapters/t3/adapter.ts";
import type { T3Server } from "../../src/adapters/t3/port.ts";
import { startT3Stub } from "../base/lib/t3/testing.ts";
import type { AiPlan, AvailableSource, Finding, Plan } from "../../src/pack/types.ts";
import { apply, check, type Runner } from "../../src/reconciler/apply.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const claudeMarketplaces: Record<string, string[]> = {
  "anthropics/claude-plugins-official": ["github@claude-plugins-official", "context7@claude-plugins-official"],
  "openai/codex-plugin-cc": ["codex@openai-codex"],
  "get-convex/convex-backend-skill": ["convex@convex"],
};

const marketplaceOf = (id: string) => id.slice(id.indexOf("@") + 1);

function providers() {
  const installed = { claude: [] as string[], codex: [] as string[] };
  const marketplaces: string[] = [];
  const changes: string[][] = [];
  const catalog = () => marketplaces.flatMap((source) => claudeMarketplaces[source] ?? []);
  const delisted = (id: string) => !catalog().includes(id) && catalog().some((listed) => marketplaceOf(listed) === marketplaceOf(id));
  const dropDelisted = (home: string) => {
    const path = join(home, ".claude/settings.json");
    if (!existsSync(path)) return;
    const settings = JSON.parse(readFileSync(path, "utf8")) as { enabledPlugins?: Record<string, boolean> };
    const enabled = Object.entries(settings.enabledPlugins ?? {});
    if (!enabled.some(([id]) => delisted(id))) return;
    settings.enabledPlugins = Object.fromEntries(enabled.filter(([id]) => !delisted(id)));
    writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  };
  const run: CommandRunner = async (command, { home } = {}) => {
    const [cli, , verb, ...rest] = command as ["claude" | "codex", string, string, ...string[]];
    if (cli === "claude" && home) dropDelisted(home);
    if (verb === "list" && cli === "claude") return { code: 0, stdout: JSON.stringify(installed.claude.map((id) => ({ id, scope: "user", version: "1", enabled: true }))) };
    if (verb === "list") return { code: 0, stdout: JSON.stringify({ installed: installed.codex.map((pluginId) => ({ pluginId, version: "1.0.0", installed: true, enabled: true })), available: [] }) };
    if (verb === "marketplace" && rest[0] === "list") return { code: 0, stdout: JSON.stringify(marketplaces.map((source) => ({ name: marketplaceOf(claudeMarketplaces[source]![0]!), source }))) };
    if (verb === "marketplace" && rest[0] === "add" && !claudeMarketplaces[rest[1]!]) return { code: 1, stdout: "", stderr: `✘ Failed to add marketplace: ${rest[1]} not found` };
    if (verb === "marketplace" && rest[0] === "add") marketplaces.push(rest[1]!);
    if (verb === "install" && !catalog().includes(rest[0]!)) return { code: 1, stdout: "", stderr: `✘ Plugin "${rest[0]}" not found in any configured marketplace` };
    if (verb === "uninstall" && cli === "claude") installed.claude = installed.claude.filter((id) => id !== rest[0]);
    if (verb === "install" || verb === "add") {
      changes.push(command);
      installed[cli].push(rest[0]!);
    }
    return { code: 0, stdout: "{}" };
  };
  return { installed, marketplaces, changes, adapter: providerConfigAdapter({ run }) };
}

const claudeServer = (server: string, status: string, issue?: string) => `${server}:\n  Scope: Dynamic config (from command line)\n  Status: ${status}\n${issue ? `  Issue: ${issue}\n` : ""}  Type: http\n`;
const codexRow = (auth: string) => `context7  https://mcp.context7.com/mcp  -                     enabled  ${auth}\n`;
const signedIn = { claude: (server: string) => claudeServer(server, "✓ Connected") };
const signedOut = { claude: (server: string) => (server === "plugin:github:github" ? claudeServer(server, "✘ Failed to connect", "HTTP 400: Error POSTing to endpoint: bad request: Authorization header is badly formatted") : claudeServer(server, "! Needs authentication")) };
const unreachable = { claude: (server: string) => claudeServer(server, "✘ Failed to connect") };

type Machine = { claude?: (server: string) => string; codexAuth?: string; codexRows?: string; convex?: boolean; cwd?: string; env?: Record<string, string>; exit?: number; turnedOff?: true };

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const turnedOffPlugins = fixture("claude-plugin-list-turned-off.json");
const pluginList = (turnedOff: boolean) => (turnedOff ? turnedOffPlugins : turnedOffPlugins.replaceAll('"enabled": false', '"enabled": true'));
const noServer = (server: string) => fixture("claude-mcp-get-turned-off.txt").replace("plugin:github:github", server);

function checkRunner(home: string, machine: Machine, plan: Plan): Runner {
  const signIns = new Set(plan.checks.filter((item) => item.pack === "integrations").map((item) => JSON.stringify(item.run)));
  const bin = temp.make("bin-");
  for (const server of ["plugin:github:github", "plugin:context7:context7"]) writeFileSync(join(bin, server.replaceAll(":", "_")), machine.turnedOff ? noServer(server) : (machine.claude ?? signedOut.claude)(server));
  writeFileSync(join(bin, "claude-plugin-list"), pluginList(machine.turnedOff ?? false));
  writeFileSync(join(bin, "codex-mcp-list"), `Name      Url                           Bearer Token Env Var  Status   Auth         \n${machine.codexRows ?? codexRow(machine.codexAuth ?? "Not logged in")}`);
  const mcpGet = machine.turnedOff ? `cat "${bin}/$(printf %s "$3" | tr : _)" >&2\nexit 1` : `cat "${bin}/$(printf %s "$3" | tr : _)"\nexit ${machine.exit ?? 0}`;
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1 $2 $3" = "plugin list --json" ]; then cat "${bin}/claude-plugin-list"; exit ${machine.exit ?? 0}; fi\n[ "$1 $2" = "mcp get" ] || exit 2\n${mcpGet}\n`);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\n[ "$1 $2" = "mcp list" ] || exit 2\ncat "${bin}/codex-mcp-list"\nexit ${machine.exit ?? 0}\n`);
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "codex"), 0o755);
  if (machine.convex) {
    mkdirSync(join(home, ".convex"), { recursive: true });
    writeFileSync(join(home, ".convex/config.json"), "{}");
  }
  const inherited = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name !== "CONTEXT7_API_KEY"));
  return async (command, env = {}) => (signIns.has(JSON.stringify(command)) ? Bun.spawn(command, { cwd: machine.cwd, stdout: "ignore", stderr: "ignore", env: { ...inherited, PATH: `${bin}:${Bun.env.PATH}`, HOME: home, ...machine.env, ...env } }).exited : 1);
}

const resolve = (plan: AiPlan, workflows: Record<string, boolean>) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["integrations"], plan, workflows }, devbox);
const signInsOf = (findings: Array<{ pack: string; id: string }>) => findings.flatMap((finding) => (finding.pack === "integrations" && finding.id.startsWith("check:") ? [finding.id.slice("check:".length)] : [])).toSorted();

async function applyPack(plan: AiPlan, workflows: Record<string, boolean> = {}, before?: (home: string, cli: ReturnType<typeof providers>) => void) {
  const home = temp.make("home-");
  const cli = providers();
  before?.(home, cli);
  const resolved = resolve(plan, workflows);
  await apply(resolved, { home, adapters: [cli.adapter], run: async () => 1 });
  const codex = (existsSync(join(home, ".codex/config.toml")) ? parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) : {}) as { mcp_servers?: Record<string, unknown>; plugins?: Record<string, unknown> };
  const doctor = await check(resolved, { home, adapters: [cli.adapter], run: async () => 1 });
  return { cli, codex, signIns: signInsOf(doctor.findings), engine: doctor.findings.filter((finding) => finding.pack === "engine").map((finding) => finding.say) };
}

async function doctor(plan: AiPlan, workflows: Record<string, boolean>, machine: Machine) {
  return signInsOf(await doctorFindings(plan, workflows, machine));
}

async function doctorFindings(plan: AiPlan, workflows: Record<string, boolean>, machine: Machine) {
  const home = temp.make("home-");
  const resolved = resolve(plan, workflows);
  return (await check(resolved, { home, adapters: [], run: checkRunner(home, machine, resolved) })).findings.filter((finding) => finding.pack === "integrations");
}

const waits = (findings: Array<{ id: string; todo?: true; repair?: string }>) => findings.map(({ id, todo, repair }) => [id, todo ?? repair]).toSorted();

function withoutProviders() {
  const bin = temp.make("bare-bin-");
  for (const tool of ["sh", "grep", "awk", "test"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  return bin;
}

describe("the Integrations pack", () => {
  test("with both plans, installs GitHub and Context7 for each provider, and Claude's Codex plugin from OpenAI's marketplace", async () => {
    const { cli, codex, signIns } = await applyPack("both");

    expect(cli.installed.claude.toSorted()).toEqual(["codex@openai-codex", "context7@claude-plugins-official", "github@claude-plugins-official"]);
    expect(cli.changes.filter((command) => command[0] === "codex")).toEqual([["codex", "plugin", "add", "github@openai-curated-remote", "--json"]]);
    expect(codex.plugins).toEqual({ "github@openai-curated-remote": { enabled: true } });
    expect(cli.marketplaces).toContain("openai/codex-plugin-cc");
    expect(codex.mcp_servers?.context7).toEqual({ url: "https://mcp.context7.com/mcp", env_http_headers: { CONTEXT7_API_KEY: "CONTEXT7_API_KEY" } });
    expect(signIns).toEqual(["context7-claude", "context7-codex", "github-token"]);
  });

  test("installs Convex only once the profile turns it on, Claude's plugin from Convex's own marketplace, and lists its sign-in then", async () => {
    const { cli, signIns, engine } = await applyPack("both", { convex: true });

    expect(cli.installed.claude).toContain("convex@convex");
    expect(cli.marketplaces).toContain("get-convex/convex-backend-skill");
    expect(cli.installed.codex).toContain("convex@openai-curated-remote");
    expect(signIns).toContain("convex-login");
    expect(engine).toEqual([]);
  });

  test("swaps the Convex plugin it installed from Anthropic's marketplace, which Claude Code dropped, for Convex's own", async () => {
    const old = "convex@claude-plugins-official";
    let settings = "";
    const { cli, engine } = await applyPack("claude", { convex: true }, (home, cli) => {
      mkdirSync(join(home, ".config/hedge"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      settings = join(home, ".claude/settings.json");
      writeFileSync(settings, JSON.stringify({ enabledPlugins: { [old]: true } }));
      writeFileSync(join(home, ".config/hedge/provider-fields.json"), JSON.stringify({ ".claude/settings.json": [{ path: ["enabledPlugins", old], value: true, pack: "integrations" }] }));
      writeFileSync(join(home, ".config/hedge/provider-plugins.json"), JSON.stringify({ claude: [{ id: old, enabled: true }] }));
      cli.installed.claude.push(old);
    });

    expect(cli.installed.claude).toContain("convex@convex");
    expect(cli.installed.claude).not.toContain(old);
    const enabled = JSON.parse(readFileSync(settings, "utf8")).enabledPlugins;
    expect(enabled["convex@convex"]).toBe(true);
    expect(enabled).not.toHaveProperty([old]);
    expect(engine).toEqual([]);
  });

  test("with one AI plan, gives the other provider nothing and leaves out the Codex bridge", async () => {
    const claude = await applyPack("claude");
    expect(claude.cli.installed).toEqual({ claude: ["github@claude-plugins-official", "context7@claude-plugins-official"], codex: [] });
    expect(claude.codex.mcp_servers?.context7).toBeUndefined();

    const codex = await applyPack("codex");
    expect(codex.cli.installed).toEqual({ claude: [], codex: ["github@openai-curated-remote"] });
    expect(codex.signIns).toEqual(["context7-codex"]);
  });

  test("doctor passes each sign-in once its provider reports it, and lists only the ones still missing", async () => {
    expect(await doctor("both", { convex: true }, { claude: signedIn.claude, codexAuth: "OAuth        ", convex: true })).toEqual([]);
    expect(await doctor("both", { convex: true }, { codexAuth: "OAuth" })).toEqual(["context7-claude", "convex-login", "github-token"]);
  });

  test("doctor fails a sign-in check whose provider command fails, whether or not it printed a sign-in", async () => {
    const failed = [["check:context7-claude", "apply"], ["check:context7-codex", "apply"], ["check:github-token", "apply"]];
    expect(waits(await doctorFindings("both", {}, { exit: 3 }))).toEqual(failed);
    expect(waits(await doctorFindings("both", {}, { exit: 3, claude: signedIn.claude, codexAuth: "OAuth" }))).toEqual(failed);
  });

  test("doctor fails a sign-in check whose provider prints no signed-out state: an endpoint that does not connect, or no context7 server in Codex", async () => {
    const other = "other     https://mcp.example.com/mcp   -                     enabled  Unsupported\n";
    expect(waits(await doctorFindings("both", {}, { claude: unreachable.claude, codexRows: other }))).toEqual([["check:context7-claude", "apply"], ["check:context7-codex", "apply"], ["check:github-token", "apply"]]);
  });

  test("doctor passes the Claude plugin checks when the person turned those plugins off", async () => {
    expect(waits(await doctorFindings("both", {}, { codexAuth: "OAuth", turnedOff: true }))).toEqual([]);
  });

  test("doctor ignores the Bun settings of the checkout it runs in", async () => {
    const checkout = temp.make("checkout-");
    writeFileSync(join(checkout, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(checkout, "preload.ts"), "process.exit(0);\n");
    expect(waits(await doctorFindings("both", {}, { claude: unreachable.claude, codexAuth: "OAuth", cwd: checkout }))).toEqual([["check:context7-claude", "apply"], ["check:github-token", "apply"]]);
  });

  test("doctor leaves each missing sign-in to the person, and fails a check only when its provider does not run", async () => {
    expect(waits(await doctorFindings("both", { convex: true }, {}))).toEqual([["check:context7-claude", true], ["check:context7-codex", true], ["check:convex-login", true], ["check:github-token", true]]);
    expect(waits(await doctorFindings("both", { convex: true }, { env: { PATH: withoutProviders() } }))).toEqual([["check:context7-claude", "apply"], ["check:context7-codex", "apply"], ["check:convex-login", true], ["check:github-token", "apply"]]);
  });

  describe("the antigravity workflow", () => {
    const stoppedT3: T3Server = { answering: async () => false, session: async () => Promise.reject(new Error("T3 Code is not running")) };
    const t3 = t3Adapter({ run: async () => ({ code: 1, stdout: "" }), server: stoppedT3, user: "octo", uid: 1000, env: {}, wait: async () => {} });
    const signInFindings = (findings: Finding[]) => findings.filter((finding) => finding.id === "check:antigravity-sign-in").map(({ todo, say, repair }) => ({ todo: todo ?? false, say, repair }));
    type Snapshot = { instanceId: string; driver: string; enabled: unknown; installed: unknown; status: string; message?: string; unavailableReason?: string; auth: { status: string } };
    type Shown = { driver?: string; enabled?: unknown; status?: string; message?: string; unavailableReason?: string };
    const antigravity = (installed: unknown, signIn: string, { driver = "antigravity", enabled = true, status = "ready", ...said }: Shown = {}): Snapshot => ({ instanceId: "antigravity", driver, enabled, installed, status, ...said, auth: { status: signIn } });
    const codex: Snapshot = { instanceId: "codex", driver: "codex", enabled: true, installed: true, status: "ready", auth: { status: "authenticated" } };

    const resolveOn = (machine: typeof devbox, workflows: Record<string, boolean>) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["integrations"], plan: "both", workflows }, machine);

    async function instanceAfterApply(machine: typeof devbox, workflows: Record<string, boolean>) {
      const home = temp.make("home-");
      await apply(resolveOn(machine, workflows), { home, adapters: [t3], run: async () => 1 });
      const settings = join(home, ".t3/userdata/settings.json");
      return existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")) as { providerInstances?: Record<string, unknown> }).providerInstances?.antigravity : undefined;
    }

    function linuxProfileIn(home: string) {
      const profileDir = temp.make("profile-");
      writeFileSync(join(profileDir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["integrations"], plan: "both", settings: {}, workflows: { antigravity: true } }));
      mkdirSync(join(home, ".config/hedge"), { recursive: true });
      writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...devbox, profileDir }));
    }

    const envWithoutHedge = (home: string) => ({ ...Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !name.startsWith("HEDGE_"))), HOME: home });

    type T3Answer = Snapshot[] | "refuses" | "drops the reply" | "not running";
    type Seen = { said: string[]; sessions: string[] };

    async function doctorWhileT3Lists(answer: T3Answer, machine = devbox, workflows: Record<string, boolean> = { antigravity: true }, seen: Seen = { said: [], sessions: [] }) {
      const t3Code = answer === "not running" ? undefined : await startT3Stub({
        shell: { projects: [], threads: [] },
        rpc: (tag) => (tag === "server.getConfig" && Array.isArray(answer) ? { providers: answer, settings: {} } : undefined),
        loseAnswer: (tag) => tag === "server.getConfig" && answer === "drops the reply",
      });
      const home = t3Code?.home ?? temp.make("home-");
      linuxProfileIn(home);
      try {
        const run: Runner = async (command) => {
          if (command.slice(-2).join(" ") !== "antigravity status") return 0;
          const status = Bun.spawn(command, { stdout: "ignore", stderr: "pipe", env: envWithoutHedge(home) });
          seen.said.push((await new Response(status.stderr).text()).trim());
          return status.exited;
        };
        const findings = signInFindings((await check(resolveOn(machine, workflows), { home, adapters: [], run })).findings);
        seen.sessions.push(...((await t3Code?.cliCalls()) ?? []).filter((call) => call.startsWith("auth session issue")).map((call) => call.split(" --").filter((part) => part.startsWith("scope ")).join(", ")));
        return findings;
      } finally {
        await t3Code?.stop();
      }
    }

    const signedOut = [codex, antigravity(true, "unauthenticated")];
    const todo = { todo: true, say: expect.stringContaining("Settings → Providers → Antigravity, turn it on, install it, and sign in"), repair: undefined };

    async function said(answer: T3Answer) {
      const seen: Seen = { said: [], sessions: [] };
      return { findings: await doctorWhileT3Lists(answer, devbox, { antigravity: true }, seen), said: seen.said };
    }

    test("is off by default: apply writes no Antigravity instance, and doctor shows no Antigravity finding", async () => {
      expect(await instanceAfterApply(devbox, {})).toBeUndefined();
      expect(await doctorWhileT3Lists(signedOut, devbox, {})).toEqual([]);
    });

    test("on Linux, apply writes T3's antigravity instance with no binary path, so T3 Code installs and updates the runtime itself", async () => {
      expect(await instanceAfterApply(devbox, { antigravity: true })).toEqual({ driver: "antigravity", enabled: true });
    });

    test("leaves a Mac alone, where the T3 Code app offers Antigravity already", async () => {
      expect(await instanceAfterApply(mac, { antigravity: true })).toBeUndefined();
      expect(await doctorWhileT3Lists(signedOut, mac)).toEqual([]);
    });

    test("doctor shows no finding once T3 Code reports the antigravity instance turned on, installed and signed in, with a warning or without", async () => {
      expect(await said([codex, antigravity(true, "authenticated")])).toEqual({ findings: [], said: ["hedge antigravity: signed in"] });
      expect(await said([codex, antigravity(true, "authenticated", { status: "warning" })])).toEqual({ findings: [], said: ["hedge antigravity: signed in"] });
    });

    test("doctor shows the To do, never a Fix, for every other state, and the status command says which one", async () => {
      const cases: Array<[T3Answer, string]> = [
        [[codex, antigravity(false, "authenticated")], "Antigravity is not installed"],
        [signedOut, "T3 Code shows the sign-in as unauthenticated"],
        [[codex, antigravity(true, "unknown")], "T3 Code shows the sign-in as unknown"],
        [[codex, antigravity(false, "unknown", { enabled: false, status: "disabled" })], "T3 Code's antigravity instance is turned off"],
        [[codex, antigravity(true, "authenticated", { enabled: false, status: "disabled", unavailableReason: "the binary path does not exist" })], "T3 Code's antigravity instance is turned off: the binary path does not exist"],
        [[codex, antigravity(true, "authenticated", { status: "error", message: "this runtime version is no longer supported" })], "T3 Code shows Antigravity's status as error: this runtime version is no longer supported"],
        [[codex, antigravity(true, "authenticated", { status: "disabled" })], "T3 Code shows Antigravity's status as disabled"],
        [[codex, antigravity("false", "authenticated", { enabled: "false" })], "T3 Code's antigravity instance is turned off"],
        [[codex, antigravity("false", "authenticated")], "Antigravity is not installed"],
        [[codex, antigravity(false, "unknown", { status: "error", message: "the custom binary at /opt/agy is not executable" })], "Antigravity is not installed: the custom binary at /opt/agy is not executable"],
        [[codex, antigravity(true, "authenticated", { status: "starting" })], "T3 Code shows Antigravity's status as starting"],
        [[codex], "T3 Code lists no antigravity instance on the antigravity driver"],
        [[codex, antigravity(true, "authenticated", { driver: "codex" })], "T3 Code lists no antigravity instance on the antigravity driver"],
        ["not running", "T3 is not running on this machine"],
        ["refuses", "T3 RPC request failed"],
        ["drops the reply", "T3"],
      ];
      for (const [answer, reason] of cases) expect(await said(answer)).toEqual({ findings: [todo], said: [expect.stringContaining(`hedge antigravity: ${reason}`)] });
    });

    test("the To do tells a person who signed in before T3 Code last started how T3 Code checks again", async () => {
      expect(await doctorWhileT3Lists([codex, antigravity(true, "unknown")])).toEqual([{ ...todo, say: expect.stringContaining("start an Antigravity session, and T3 Code checks the sign-in again") }]);
    });

    test("the status command asks T3 Code for a read-only session", async () => {
      const seen: Seen = { said: [], sessions: [] };
      await doctorWhileT3Lists([codex, antigravity(true, "authenticated")], devbox, { antigravity: true }, seen);
      expect(seen.sessions).toEqual(["scope orchestration:read"]);
    });
  });

  test("doctor accepts a Context7 API key in place of Codex's OAuth sign-in", async () => {
    expect(await doctor("codex", {}, { env: { CONTEXT7_API_KEY: "sample" } })).toEqual([]);
    expect(await doctor("codex", {}, { env: { CONTEXT7_API_KEY: "" } })).toEqual(["context7-codex"]);
  });
});

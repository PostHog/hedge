import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { providerConfigAdapter, type CommandRunner } from "../../src/adapters/provider-config/adapter.ts";
import { t3Adapter } from "../../src/adapters/t3/adapter.ts";
import type { T3Server } from "../../src/adapters/t3/port.ts";
import type { AiPlan, AvailableSource, Finding, Plan } from "../../src/pack/types.ts";
import { apply, check, type Runner } from "../../src/reconciler/apply.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

function providers() {
  const installed = { claude: [] as string[], codex: [] as string[] };
  const marketplaces: string[] = [];
  const changes: string[][] = [];
  const run: CommandRunner = async (command) => {
    const [cli, , verb, ...rest] = command as ["claude" | "codex", string, string, ...string[]];
    if (verb === "list" && cli === "claude") return { code: 0, stdout: JSON.stringify(installed.claude.map((id) => ({ id, scope: "user", version: "1", enabled: true }))) };
    if (verb === "list") return { code: 0, stdout: JSON.stringify({ installed: installed.codex.map((pluginId) => ({ pluginId, version: "1.0.0", installed: true, enabled: true })), available: [] }) };
    if (verb === "marketplace" && rest[0] === "list") return { code: 0, stdout: "[]" };
    if (verb === "marketplace" && rest[0] === "add") marketplaces.push(rest[1]!);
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

type Machine = { claude?: (server: string) => string; codexAuth?: string; codexRows?: string; convex?: boolean; env?: Record<string, string>; exit?: number };

function checkRunner(home: string, machine: Machine, plan: Plan): Runner {
  const signIns = new Set(plan.checks.filter((item) => item.pack === "integrations").map((item) => JSON.stringify(item.run)));
  const bin = temp.make("bin-");
  for (const server of ["plugin:github:github", "plugin:context7:context7"]) writeFileSync(join(bin, server.replaceAll(":", "_")), (machine.claude ?? signedOut.claude)(server));
  writeFileSync(join(bin, "codex-mcp-list"), `Name      Url                           Bearer Token Env Var  Status   Auth         \n${machine.codexRows ?? codexRow(machine.codexAuth ?? "Not logged in")}`);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1 $2" = "mcp get" ] || exit 2\ncat "${bin}/$(printf %s "$3" | tr : _)"\nexit ${machine.exit ?? 0}\n`);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\n[ "$1 $2" = "mcp list" ] || exit 2\ncat "${bin}/codex-mcp-list"\nexit ${machine.exit ?? 0}\n`);
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "codex"), 0o755);
  if (machine.convex) {
    mkdirSync(join(home, ".convex"), { recursive: true });
    writeFileSync(join(home, ".convex/config.json"), "{}");
  }
  const inherited = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name !== "CONTEXT7_API_KEY"));
  return async (command, env = {}) => (signIns.has(JSON.stringify(command)) ? Bun.spawn(command, { stdout: "ignore", stderr: "ignore", env: { ...inherited, PATH: `${bin}:${Bun.env.PATH}`, HOME: home, ...machine.env, ...env } }).exited : 1);
}

const resolve = (plan: AiPlan, workflows: Record<string, boolean>) => resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["integrations"], plan, workflows }, devbox);
const signInsOf = (findings: Array<{ pack: string; id: string }>) => findings.flatMap((finding) => (finding.pack === "integrations" && finding.id.startsWith("check:") ? [finding.id.slice("check:".length)] : [])).toSorted();

async function applyPack(plan: AiPlan, workflows: Record<string, boolean> = {}) {
  const home = temp.make("home-");
  const cli = providers();
  const resolved = resolve(plan, workflows);
  await apply(resolved, { home, adapters: [cli.adapter], run: async () => 1 });
  const codex = (existsSync(join(home, ".codex/config.toml")) ? parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) : {}) as { mcp_servers?: Record<string, unknown>; plugins?: Record<string, unknown> };
  const doctor = await check(resolved, { home, adapters: [cli.adapter], run: async () => 1 });
  return { cli, codex, signIns: signInsOf(doctor.findings) };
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

  test("installs Convex only once the profile turns it on, and lists its sign-in then", async () => {
    const { cli, signIns } = await applyPack("both", { convex: true });

    expect(cli.installed.claude).toContain("convex@claude-plugins-official");
    expect(cli.installed.codex).toContain("convex@openai-curated-remote");
    expect(signIns).toContain("convex-login");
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

  test("doctor leaves each missing sign-in to the person, and fails a check only when its provider does not run", async () => {
    expect(waits(await doctorFindings("both", { convex: true }, {}))).toEqual([["check:context7-claude", true], ["check:context7-codex", true], ["check:convex-login", true], ["check:github-token", true]]);
    expect(waits(await doctorFindings("both", { convex: true }, { env: { PATH: withoutProviders() } }))).toEqual([["check:context7-claude", "apply"], ["check:context7-codex", "apply"], ["check:convex-login", true], ["check:github-token", "apply"]]);
  });

  describe("the antigravity workflow", () => {
    const stoppedT3: T3Server = { answering: async () => false, session: async () => Promise.reject(new Error("T3 Code is not running")) };
    const t3 = t3Adapter({ run: async () => ({ code: 1, stdout: "" }), server: stoppedT3, user: "octo", uid: 1000, env: {}, wait: async () => {} });
    const signInToken = (home: string, name: string) => join(home, ".t3/userdata/providers/antigravity", new Bun.CryptoHasher("sha256").update("antigravity").digest("hex"), "antigravity-acp", name);
    const signInTodo = (findings: Finding[]) => findings.filter((finding) => finding.id === "check:antigravity-sign-in");
    const signInCheck = (plan: Plan, home: string): Runner => {
      const signIn = JSON.stringify(plan.checks.find((item) => item.id === "antigravity-sign-in")?.run);
      return async (command) => (JSON.stringify(command) === signIn ? Bun.spawn(command, { stdout: "ignore", stderr: "ignore", env: { ...Bun.env, HOME: home } }).exited : 0);
    };

    async function applyOn(machine: typeof devbox, workflows: Record<string, boolean>) {
      const home = temp.make("home-");
      const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["integrations"], plan: "both", workflows }, machine);
      await apply(plan, { home, adapters: [t3], run: async () => 1 });
      const settings = join(home, ".t3/userdata/settings.json");
      const instances = existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")) as { providerInstances?: Record<string, unknown> }).providerInstances : undefined;
      const doctor = async () => signInTodo((await check(plan, { home, adapters: [], run: signInCheck(plan, home) })).findings);
      return { home, antigravity: instances?.antigravity, doctor };
    }

    test("is off by default: apply writes no Antigravity instance, and doctor asks for no sign-in", async () => {
      const machine = await applyOn(devbox, {});
      expect(machine.antigravity).toBeUndefined();
      expect(await machine.doctor()).toEqual([]);
    });

    test("on Linux, apply writes T3's antigravity instance with no binary path, so T3 Code installs and updates the runtime itself", async () => {
      expect((await applyOn(devbox, { antigravity: true })).antigravity).toEqual({ driver: "antigravity", enabled: true });
    });

    test("leaves a Mac alone, where the T3 Code app offers Antigravity already", async () => {
      const machine = await applyOn(mac, { antigravity: true });
      expect(machine.antigravity).toBeUndefined();
      expect(await machine.doctor()).toEqual([]);
    });

    for (const token of ["antigravity-oauth-token", "acp_token.json"]) {
      test(`doctor shows the install and sign-in To do until T3's antigravity instance holds a Google sign-in in ${token}`, async () => {
        const machine = await applyOn(devbox, { antigravity: true });
        const [waiting] = await machine.doctor();
        expect(waiting?.todo).toBe(true);
        expect(waiting?.say).toContain("Settings → Providers → Antigravity");

        mkdirSync(join(signInToken(machine.home, token), ".."), { recursive: true });
        writeFileSync(signInToken(machine.home, token), "");
        expect(await machine.doctor()).toHaveLength(1);

        writeFileSync(signInToken(machine.home, token), "signed in");
        expect(await machine.doctor()).toEqual([]);
      });
    }
  });

  test("doctor accepts a Context7 API key in place of Codex's OAuth sign-in", async () => {
    expect(await doctor("codex", {}, { env: { CONTEXT7_API_KEY: "sample" } })).toEqual([]);
    expect(await doctor("codex", {}, { env: { CONTEXT7_API_KEY: "" } })).toEqual(["context7-codex"]);
  });
});
